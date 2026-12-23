// The live drills on the scripted server: sound records first, made by the drills' own code, then one
// thing broken in them at a time. Nothing here reaches a provider.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  adapterChecks,
  adapterNotes,
  type RefusalShot,
  refusalChecks,
} from '../lib/adapter-checks.ts';
import { cancelChecks, landingOf } from '../lib/cancel-checks.ts';
import { type Check, gateOf, verdictOf } from '../lib/checks.ts';
import {
  CARD_PRICES,
  type CancelUnit,
  type ChatUnit,
  type SearchUnit,
  type SetupRecord,
  type TruncationUnit,
  type UnitRecord,
} from '../lib/live.ts';
import { dryRunText, liveProblem, runLive, UNITS, type Unit } from '../lib/live-run.ts';
import { MODEL, SCRIPTED_KEY } from '../lib/model-server.ts';
import { runRefusals } from '../lib/refusal.ts';
import { scripted } from './scripted.ts';

const out = mkdtempSync(join(tmpdir(), 'dasher-gates-test-'));
let server: Awaited<ReturnType<typeof scripted>>;
let setup: SetupRecord;
let search: SearchUnit;
let truncation: TruncationUnit;
let chat: ChatUnit;
let cancels: CancelUnit[];
let refusals: RefusalShot[];

const ADAPTER: Unit[] = [
  { key: 'search#1', calls: 2, nanos: 1, run: (s) => s.search('search#1') },
  { key: 'truncation#1', calls: 1, nanos: 1, run: (s) => s.truncation('truncation#1', 16) },
  { key: 'chat#1', calls: 3, nanos: 1, run: (s) => s.chat('chat#1', ['Hello', 'And', 'So']) },
];
const CANCEL: Unit[] = UNITS.cancel.filter((u) => u.key.endsWith('#1'));
const live = (drill: 'adapter' | 'cancel', units: readonly Unit[], more: object = {}) =>
  runLive({
    drill,
    units,
    outDir: out,
    runId: 'one',
    commit: 'c1',
    say: () => {},
    settleMs: 50,
    ...server.endpoint,
    ...more,
  });
const read = <T>(file: string): T[] =>
  readFileSync(join(out, file), 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as T);

const clone = <T>(x: T): T => structuredClone(x);
/** A copy with one thing changed in it. */
function broken<T>(x: T, change: (copy: { -readonly [K in keyof T]: T[K] }) => void): T {
  const copy = clone(x);
  change(copy as never);
  return copy;
}
// biome-ignore lint/suspicious/noExplicitAny: the tests write into read-only records
const loose = (x: unknown) => x as any;
const names = (checks: readonly Check[], verdict = 'fail') =>
  checks.filter((c) => verdictOf(c) === verdict).map((c) => c.name);

beforeAll(async () => {
  server = await scripted();
  await live('adapter', ADAPTER);
  await live('cancel', CANCEL);
  const lines = read<SetupRecord | UnitRecord>('one/adapter.jsonl');
  [setup, search, truncation, chat] = lines as [SetupRecord, SearchUnit, TruncationUnit, ChatUnit];
  cancels = read<SetupRecord | CancelUnit>('one/cancel.jsonl').filter((l) => l.kind === 'cancel');
  refusals = await runRefusals();
}, 240_000);
afterAll(async () => {
  await server.server.close();
  rmSync(out, { recursive: true, force: true });
});

describe('the adapter drill', () => {
  const adapter = (...units: UnitRecord[]) => adapterChecks([setup], units);

  it('passes on sound records, but for the ten calls the cost clause needs', () => {
    const checks = adapter(search, truncation, chat);
    expect(names(checks)).toEqual([]);
    expect(names(checks, 'not_measured')).toEqual(['recorded_cost_equals_the_hand_calculation']);
    const twice = adapter(search, truncation, chat, search, chat);
    expect(gateOf(twice)).toBe('pass');
    expect(adapterNotes([chat]).join('\n')).toContain(
      'call 2 (message 2): cache write 0, cache read 1800',
    );
  });

  const cost = ['recorded_cost_equals_the_hand_calculation'];
  const reasoning = 'reasoning_tokens_are_recorded_where_a_call_thought';
  const cases: [string, () => UnitRecord, string[]][] = [
    [
      'a cost one nano-dollar off',
      () =>
        broken(search, (s) => {
          loose(s).steps[0].attempts[0].costNanos += 1;
        }),
      cost,
    ],
    [
      'a step row one nano-dollar off',
      () =>
        broken(search, (s) => {
          loose(s).steps[0].costNanos += 1;
        }),
      cost,
    ],
    [
      'a cost from another source',
      () =>
        broken(search, (s) => {
          loose(s).steps[0].attempts[0].costSource = 'provider';
        }),
      cost,
    ],
    [
      'a reply no step holds',
      () =>
        broken(chat, (s) => {
          loose(s).steps.pop();
        }),
      cost,
    ],
    [
      'a usage the wire did not state',
      () =>
        broken(chat, (s) => {
          loose(s).calls[0].usage = null;
        }),
      cost,
    ],
    [
      'a thought with no tokens recorded',
      () =>
        broken(search, (s) => {
          loose(s).steps[1].attempts[0].reasoningTokens = 0;
        }),
      [reasoning],
    ],
    [
      'a thought recorded with another count',
      () =>
        broken(search, (s) => {
          loose(s).steps[1].attempts[0].reasoningTokens += 1;
        }),
      [reasoning],
    ],
    [
      'a step row without its thought',
      () =>
        broken(search, (s) => {
          loose(s).steps[1].reasoningTokens = null;
        }),
      [reasoning],
    ],
    [
      'a search with no judge reply',
      () =>
        broken(search, (s) => {
          loose(s).steps[1].attempts[0].replied = false;
        }),
      ['searches_made_both_model_steps'],
    ],
    [
      'a search that lost a step',
      () =>
        broken(search, (s) => {
          loose(s).search.modelSteps = [{ step: 'judge', ended: 'failed' }];
        }),
      ['searches_made_both_model_steps'],
    ],
    [
      'a search that failed',
      () =>
        broken(search, (s) => {
          loose(s).search.status = 'failed';
        }),
      ['searches_made_both_model_steps'],
    ],
    [
      'no cached token on any later turn',
      () =>
        broken(chat, (s) => {
          for (const c of loose(s).calls.slice(1)) c.usage.cacheRead = 0;
          for (const [i, p] of loose(s).steps.entries())
            if (i > 0) {
              p.costNanos -= 18_000;
              p.attempts[0].costNanos -= 18_000;
            }
        }),
      ['a_later_chat_turn_reads_the_cache'],
    ],
    [
      'a truncation asked again',
      () =>
        broken(truncation, (s) => {
          loose(s).calls.push({ ...clone(s.calls[0]), ended: 'cut', stopReason: null });
        }),
      ['truncation_is_typed_and_not_retried'],
    ],
    [
      'a truncation attempted again',
      () =>
        broken(truncation, (s) => {
          loose(s).steps[0].attempts.push({
            ...s.steps[0]?.attempts[0],
            ended: 'network',
            responseId: null,
          });
        }),
      ['truncation_is_typed_and_not_retried'],
    ],
    [
      'a truncation typed otherwise',
      () =>
        broken(truncation, (s) => {
          s.outcome = 'invalid';
        }),
      ['truncation_is_typed_and_not_retried'],
    ],
    [
      'a truncation not in the record',
      () =>
        broken(truncation, (s) => {
          loose(s).steps[0].attempts[0].ended = 'end_turn';
        }),
      ['truncation_is_typed_and_not_retried'],
    ],
    [
      'a truncation the wire did not make',
      () =>
        broken(truncation, (s) => {
          loose(s).calls[0].stopReason = 'end_turn';
        }),
      ['truncation_is_typed_and_not_retried'],
    ],
    [
      'a truncation held against the breaker',
      () =>
        broken(truncation, (s) => {
          loose(s).breakerFailures.planner = 1;
        }),
      ['truncation_is_typed_and_not_retried'],
    ],
    [
      'a sampling parameter',
      () =>
        broken(chat, (s) => {
          loose(s).calls[1].body.temperature = 0;
        }),
      ['no_request_breaks_the_rules'],
    ],
    [
      'a prefill',
      () =>
        broken(chat, (s) => {
          loose(s).calls[1].body.messages.push({ role: 'assistant', content: 'It' });
        }),
      ['no_request_breaks_the_rules'],
    ],
    [
      'a thinking budget',
      () =>
        broken(search, (s) => {
          loose(s).calls[0].body.thinking = { type: 'enabled', budget_tokens: 1_024 };
        }),
      ['no_request_breaks_the_rules'],
    ],
  ];
  it.each(cases)('fails on %s, and on nothing else', (_what, unit, expected) => {
    expect(names(adapter(unit()))).toEqual(expected);
  });

  it('fails on what only one of its questions can see', () => {
    const check = (name: string, unit: UnitRecord) =>
      adapter(unit)
        .find((c) => c.name === name)
        ?.violations.join() ?? '';
    const thought = (recorded: number, wire: number) =>
      check(
        reasoning,
        broken(search, (s) => {
          loose(s).calls[1].usage.thinking = wire;
          loose(s).steps[1].reasoningTokens = recorded;
          loose(s).steps[1].attempts[0].reasoningTokens = recorded;
        }),
      );
    // A thinking block came, and record and wire agree on no token.
    expect(thought(0, 0)).toContain('recorded 0');
    // The whole record agrees with itself, and not with the wire.
    expect(thought(6, 5)).toContain('recorded 6, the wire said 5');
    const unstated = broken(chat, (s) => {
      loose(s).calls[0].usage = null;
    });
    expect(check(cost[0] ?? '', unstated)).toContain('its usage was not stated');
    const noPlanner = broken(search, (s) => {
      loose(s).steps[0].attempts[0].replied = false;
    });
    expect(check('searches_made_both_model_steps', noPlanner)).toContain('interpret');
    const cut = 'truncation_is_typed_and_not_retried';
    const unsent = broken(truncation, (s) => {
      s.calls = [];
    });
    expect(check(cut, unsent)).toContain('never said max_tokens');
    const unrecorded = broken(truncation, (s) => {
      s.steps = [];
    });
    expect(check(cut, unrecorded)).toContain('no attempt of the record');
  });

  it('does not count a failure before the truncated reply as a retry of it', () => {
    const late = broken(truncation, (s) => {
      loose(s).calls.unshift({ ...clone(s.calls[0]), ended: 'failed', stopReason: null });
      loose(s).steps[0].attempts.unshift({
        ...s.steps[0]?.attempts[0],
        ended: 'overloaded',
        responseId: null,
      });
    });
    expect(names(adapter(late))).toEqual([]);
  });

  it('fails when an endpoint was saved at another price, or at none', () => {
    const at = (prices: unknown) =>
      names(
        adapterChecks(
          [
            broken(setup, (s) => {
              loose(s).prices[1].prices = prices;
            }),
          ],
          [],
        ),
      );
    const card = ['the_saved_prices_are_the_drills_card'];
    expect(at(null)).toEqual(card);
    expect(at({ ...CARD_PRICES, currency: 'EUR' })).toEqual(card);
    expect(
      at({ ...CARD_PRICES, standard: { ...CARD_PRICES.standard, cacheReadNanosPerMTok: 1 } }),
    ).toEqual(card);
    const long = (aboveInputTokens: number) => ({
      ...CARD_PRICES,
      longPrompt: { aboveInputTokens, card: CARD_PRICES.standard },
    });
    expect(at(long(50_000))).toEqual(card);
    expect(at(long(100_000))).toEqual([]);
  });

  it('calls every clause with nothing to look at not measured', () => {
    expect(names(adapterChecks([], []), 'not_measured')).toHaveLength(7);
    // One message is no repeated prefix.
    const once = broken(chat, (s) => {
      s.messages = s.messages.slice(0, 1);
    });
    expect(names(adapter(once), 'not_measured')).toContain('a_later_chat_turn_reads_the_cache');
  });
});

describe('the cancel drill', () => {
  const at = (key: string) => {
    const unit = cancels.find((c) => c.key === `${key}#1`);
    if (unit === undefined) throw new Error(key);
    return unit;
  };
  const cell = 'no_model_call_after_a_cancel_';

  it('passes on sound records, a trial in every cell', () => {
    expect(cancels.map((c) => landingOf(c))).toEqual(
      cancels.map((c) => ({ counted: true, when: c.plan.when })),
    );
    expect(gateOf(cancelChecks(cancels))).toBe('pass');
  });

  const JUDGE = 'cancel-judge-mid_stream';
  const cases: [
    string,
    string,
    (u: { -readonly [K in keyof CancelUnit]: CancelUnit[K] }) => void,
    string[],
  ][] = [
    [
      'a request after the cancel',
      JUDGE,
      (u) => {
        loose(u).calls.push(clone(u.calls[0]));
      },
      [`${cell}judge_mid_stream`],
    ],
    [
      'a step after the cancel',
      JUDGE,
      (u) => {
        loose(u).steps.unshift({ ...clone(u.steps[0]), startedAt: '2999-01-01T00:00:00.000Z' });
      },
      [`${cell}judge_mid_stream`],
    ],
    [
      'a search that ended completed',
      JUDGE,
      (u) => {
        loose(u).search.status = 'completed';
      },
      ['the_run_ends_cancelled'],
    ],
    [
      'a cut the coverage does not name',
      JUDGE,
      (u) => {
        loose(u).search.modelSteps = [];
      },
      ['the_cut_step_is_named'],
    ],
    [
      'a cut named for another step',
      JUDGE,
      (u) => {
        loose(u).search.modelSteps = [{ step: 'interpret', ended: 'cut' }];
      },
      ['the_cut_step_is_named'],
    ],
    [
      'a cut named as a failure',
      JUDGE,
      (u) => {
        loose(u).search.modelSteps = [{ step: 'judge', ended: 'failed' }];
      },
      ['the_cut_step_is_named'],
    ],
    [
      'no shop read, and so nothing to return',
      JUDGE,
      (u) => {
        loose(u).search.rows = [];
        u.shopsRead = [];
      },
      ['a_cancel_in_the_judge_returns_what_was_read'],
    ],
    [
      'no evidence returned',
      JUDGE,
      (u) => {
        loose(u).search.rows = [];
      },
      ['a_cancel_in_the_judge_returns_what_was_read'],
    ],
    [
      'a shop read and not shown',
      JUDGE,
      (u) => {
        loose(u).search.rows.pop();
      },
      ['a_cancel_in_the_judge_returns_what_was_read'],
    ],
    [
      'a chat run that ended completed',
      'cancel-chat-mid_stream',
      (u) => {
        loose(u).runStatus = 'completed';
      },
      ['the_run_ends_cancelled'],
    ],
    [
      'a chat that stored an answer',
      'cancel-chat-mid_stream',
      (u) => {
        loose(u).reply = 'You watch nothing.';
      },
      ['the_chat_says_it_was_stopped'],
    ],
  ];
  it.each(cases)('fails on %s, and on nothing else', (_what, key, change, expected) => {
    const units = cancels.map((c) => (c === at(key) ? broken(c, change) : c));
    expect(names(cancelChecks(units))).toEqual(expected);
  });

  it('does not count a cancel that missed its step, whatever else it shows', () => {
    const missed = [
      broken(at(JUDGE), (u) => {
        loose(u).steps.at(-1).attempts.at(-1).ended = 'end_turn';
      }),
      broken(at(JUDGE), (u) => {
        loose(u).cancel = null;
      }),
    ];
    for (const unit of missed) {
      expect(landingOf(unit).counted).toBe(false);
      const units = cancels.map((c) => (c === at(JUDGE) ? unit : c));
      expect(names(cancelChecks(units), 'not_measured')).toEqual([`${cell}judge_mid_stream`]);
      expect(gateOf(cancelChecks(units))).toBe('not_measured');
    }
  });

  it('puts a trial where it landed, not where it was planned', () => {
    const early = broken(at('cancel-judge-before_headers'), (u) => {
      loose(u).cancel.headersHadCome = true;
    });
    expect(landingOf(early)).toEqual({ counted: true, when: 'mid_stream' });
  });
});

describe('the refusal drill', () => {
  it('passes on the product, and is scripted', () => {
    expect(gateOf(refusalChecks(refusals))).toBe('pass');
  });
  const typed = 'a_refusal_is_typed_and_not_retried';
  const on = 'the_search_goes_on_without_the_step';
  const cases: [string, (u: RefusalShot) => void, string[]][] = [
    [
      'a refused request sent again',
      (r) => {
        loose(r).unit.calls.push(clone(r.unit.calls[0]));
      },
      [typed],
    ],
    [
      'a second step',
      (r) => {
        loose(r).unit.steps.push(clone(r.unit.steps[0]));
      },
      [typed],
    ],
    [
      'a second attempt',
      (r) => {
        loose(r).unit.steps[0].attempts.push(clone(r.unit.steps[0]?.attempts[0]));
      },
      [typed],
    ],
    [
      'another finish reason',
      (r) => {
        loose(r).unit.steps[0].finishReasons = ['end_turn'];
      },
      [typed],
    ],
    [
      'another outcome',
      (r) => {
        loose(r).unit.steps[0].attempts[0].ended = 'end_turn';
      },
      [typed],
    ],
    [
      'a breaker that counted it',
      (r) => {
        loose(r).unit.breakerFailures.planner = 1;
      },
      [typed],
    ],
    [
      'a search that failed',
      (r) => {
        loose(r).unit.search.status = 'failed';
      },
      [on],
    ],
    [
      'a search with no price',
      (r) => {
        loose(r).unit.search.rows = [];
      },
      [on],
    ],
    [
      'a loss that is not recorded',
      (r) => {
        loose(r).unit.search.modelSteps = [];
      },
      [on],
    ],
  ];
  it.each(cases)('fails on %s', (_what, change, expected) => {
    const [first, ...rest] = refusals as [RefusalShot, ...RefusalShot[]];
    expect(first.step).toBe('interpret');
    expect(names(refusalChecks([broken(first, change), ...rest]))).toEqual(expected);
  });
});

describe('a live run', () => {
  it('leaves the key in no file, and its lock behind it', () => {
    const files = readdirSync(join(out, 'one'));
    expect(files.sort()).toEqual([
      'adapter-report.txt',
      'adapter.jsonl',
      'cancel-report.txt',
      'cancel.jsonl',
      'manifest.json',
      'spend.jsonl',
    ]);
    for (const f of files)
      expect(readFileSync(join(out, 'one', f), 'utf8')).not.toContain(SCRIPTED_KEY);
  });

  it('runs nothing twice, and nothing on another commit', async () => {
    const asked = server.server.requests.length;
    const again = await live('adapter', ADAPTER);
    expect(again.text).toContain('every_planned_unit_is_recorded: pass (n = 3 of 3 units)');
    expect(server.server.requests.length).toBe(asked);
    await expect(live('adapter', ADAPTER, { commit: 'c2' })).rejects.toThrow('another commit');
  });

  it('goes on after a stop and a half-written line, and is not measured until it is whole', async () => {
    let left = 1;
    const stop = () => left-- <= 0;
    const run = { runId: 'two', stop };
    const cut = ADAPTER.slice(0, 2).reverse();
    const first = await live('adapter', cut, run);
    expect(first.text).toContain('every_planned_unit_is_recorded: not measured (n = 1 of 2 units)');
    expect(first.verdict).toBe('not_measured');
    writeFileSync(join(out, 'two/adapter.jsonl'), '{"kind":"sea', { flag: 'a' });
    const second = await live('adapter', cut, { runId: 'two' });
    expect(second.text).toContain('every_planned_unit_is_recorded: pass (n = 2 of 2 units)');
    const kinds = read<{ kind: string }>('two/adapter.jsonl').map((l) => l.kind);
    expect(kinds).toEqual(['setup', 'truncation', 'setup', 'search']);
  }, 120_000);

  it('stops at the cap, over invocations, and records no unit that the cap cut', async () => {
    const spent = () =>
      read<{ t: string; id: number; nanos: number }>('three/spend.jsonl').reduce(
        (m, l) => m.set(l.id, l.nanos),
        new Map<number, number>(),
      );
    const said: string[] = [];
    // The probes settle low; the search's first request then needs more than is left.
    const run = { runId: 'three', capNanos: 1_700_000, say: (l: string) => said.push(l) };
    const only = ADAPTER.slice(0, 1);
    await live('adapter', only, { ...run, capNanos: 5_000_000 });
    const before = [...spent().values()].reduce((a, b) => a + b, 0);
    const more = [{ ...(only[0] as Unit), key: 'search#2' }];
    // Enough for the probes, whose requests are small, and not for a search's.
    await live('adapter', more, { ...run, capNanos: before + 1_500_000 });
    expect(said.at(-1)).toContain('the cap refused a request of search#2');
    const keys = read<{ key: string }>('three/adapter.jsonl').map((l) => l.key);
    expect(keys).toEqual(['setup', 'search#1', 'setup']);
    expect([...spent().values()].reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(
      before + 1_500_000,
    );
  }, 120_000);

  it('records a unit that broke, fails for it, and does not run it again', async () => {
    const bad: Unit = {
      key: 'bad#1',
      calls: 0,
      nanos: 1,
      run: async () => {
        throw new Error(`it broke on ${SCRIPTED_KEY}`);
      },
    };
    const r = await live('adapter', [bad], { runId: 'four' });
    expect(r.verdict).toBe('fail');
    expect(r.text).toContain('bad#1: Error: it broke on');
    expect(r.text).not.toContain(SCRIPTED_KEY);
    const asked = server.server.requests.length;
    await live('adapter', [bad], { runId: 'four' });
    expect(server.server.requests.length).toBe(asked);
  });
});

describe('what may start a live drill', () => {
  const fine = { run: 'gates-1', model: MODEL, key: 'k', commit: 'abc', ci: undefined };
  it.each([
    ['CI', { ci: 'true' }, 'never part of CI'],
    ['no run id', { run: undefined }, '--run'],
    ['a run id that is a path', { run: '../x' }, 'a run id is'],
    ['no model', { model: undefined }, 'typed out'],
    ['another model', { model: 'claude-opus-5-6' }, 'price card'],
    ['a changed tree', { commit: 'abc-dirty' }, 'uncommitted'],
    ['no commit', { commit: null }, 'which commit'],
    ['no key', { key: null }, 'CLAUDE_API_KEY'],
  ])('is not one with %s', (_what, change, words) => {
    expect(liveProblem({ ...fine, ...change })).toContain(words);
    expect(liveProblem(fine)).toBeNull();
  });

  it('plans what was ruled, under the cap', () => {
    const count = (drill: 'adapter' | 'cancel', start: string) =>
      UNITS[drill].filter((u) => u.key.startsWith(start)).length;
    expect([count('adapter', 'search'), count('adapter', 'truncation')]).toEqual([6, 3]);
    expect(count('cancel', 'cancel-interpret')).toBe(6);
    expect(count('cancel', 'cancel-judge')).toBe(10);
    expect(count('cancel', 'cancel-chat')).toBe(2);
    const text = dryRunText('cancel', out, null);
    expect(text).toContain('18 of 18 units left; projected 52 model calls');
    expect(dryRunText('adapter', out, 'one')).toMatch(/search#2: 2 calls(?!.*search#1:)/s);
  });
});
