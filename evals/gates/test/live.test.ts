// The live drills on the scripted server: sound records first, made by the drills' own code, then one
// thing broken in them at a time. Nothing here reaches a provider.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sendBackWords } from '../../../apps/server/src/chat/repair.ts';
import { createSqliteRunStore } from '../../../apps/server/src/runs/index.ts';
import { ADAPTER_GRACE_MS } from '../../../packages/agent/src/index.ts';
import {
  DEFAULT_PROFILE_ID,
  ensureDefaultProfile,
  migrate,
  openDatabase,
} from '../../../packages/db/src/index.ts';
import {
  adapterChecks,
  adapterNotes,
  neverSent,
  type RefusalShot,
  refusalChecks,
} from '../lib/adapter-checks.ts';
import {
  ACTED_WITHIN_MS,
  cancelChecks,
  cancelNotes,
  fateOf,
  leastOf,
} from '../lib/cancel-checks.ts';
import { type Check, checkLines, gateOf, verdictOf } from '../lib/checks.ts';
import { steadyTime } from '../lib/clock.ts';
import {
  CARD_PRICES,
  type CancelUnit,
  type ChatUnit,
  type SearchUnit,
  type SetupRecord,
  type TruncationUnit,
  type UnitRecord,
} from '../lib/live.ts';
import { dryRunText, liveProblem, liveReport, runLive, UNITS, type Unit } from '../lib/live-run.ts';
import { MODEL, SCRIPTED_KEY } from '../lib/model-server.ts';
import { runRefusals } from '../lib/refusal.ts';
import { addressOf, asksOf, createTap, networkOf } from '../lib/tap.ts';
import { readStoredRun, type Written, writtenLine, writtenOf } from '../lib/written.ts';
import { lastAsked, scripted, soundModel } from './scripted.ts';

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
const PLANNED = CANCEL.flatMap((u) => (u.cancels === undefined ? [] : [u.cancels]));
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

/**
 * For a cancel that must come after its step is over. The drill can only wait a time before it
 * cancels, not for the step (lib/live.ts `cancel`), so the model answers at once and the wait is 2 s
 * for a step of milliseconds. With the sound model's 300 ms a step, 400 ms were too few on a starved
 * machine, and so was 1 s. A machine that stands still for the whole 2 s can still fail these tests.
 */
const LATE_MS = 2_000;
const promptModel = (): ReturnType<typeof soundModel> => {
  const sound = soundModel();
  return (body) => ({ ...sound(body), headersAfterMs: 0, restAfterMs: 0 });
};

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
      ['later_chat_turns_read_the_cache'],
    ],
    [
      'a prefix that is cached on every other turn',
      () =>
        broken(chat, (s) => {
          loose(s).calls[1].usage.cacheRead = 0;
          loose(s).steps[1].costNanos -= 18_000;
          loose(s).steps[1].attempts[0].costNanos -= 18_000;
        }),
      ['later_chat_turns_read_the_cache'],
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

  it("knows the forbidden words without the product's own list", () => {
    const body = { messages: [{ role: 'user' }], thinking: { type: 'adaptive' } };
    expect(neverSent(body)).toEqual([]);
    for (const more of [
      { temperature: 0 },
      { top_p: 1 },
      { top_k: 5 },
      { messages: [{ role: 'user' }, { role: 'assistant' }] },
      { thinking: { type: 'enabled' } },
      { thinking: { type: 'adaptive', budget_tokens: 9 } },
    ]) {
      expect(neverSent({ ...body, ...more })).toHaveLength(1);
    }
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
    expect(names(adapter(once), 'not_measured')).toContain('later_chat_turns_read_the_cache');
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
    expect(cancels.map((c) => fateOf(c))).toEqual(
      cancels.map((c) => ({ fate: 'counted', when: c.plan.when })),
    );
    expect(gateOf(cancelChecks(cancels, PLANNED))).toBe('pass');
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
    expect(names(cancelChecks(units, PLANNED))).toEqual(expected);
  });

  /**
   * Every case of the rule, its result worked out by hand from the ruling before the checks were
   * written: what the cancel did, what ended the step, how many requests came after, and whether
   * the run ended within the bound.
   */
  type Cancelled = 'before_headers' | 'mid_stream' | 'after_the_step' | 'not_acted_on';
  type By = 'the cancel' | 'itself' | 'a failure' | 'a deadline';
  const own = 'failed_by_itself';
  const HIT = { 'the cancel': 'counted', itself: 'FAIL', 'a failure': own, 'a deadline': own };
  const IN_TIME: Record<Cancelled, Record<By, string>> = {
    before_headers: HIT,
    mid_stream: HIT,
    after_the_step: {
      'the cancel': 'missed',
      itself: 'missed',
      'a failure': 'missed',
      'a deadline': 'missed',
    },
    // An abort is the act, so the first is the record of a cancel that landed.
    not_acted_on: {
      'the cancel': 'counted',
      itself: 'FAIL',
      'a failure': 'FAIL',
      'a deadline': 'FAIL',
    },
  };
  const BYS = ['the cancel', 'itself', 'a failure', 'a deadline'] as const;
  const every = (['interpret', 'judge', 'chat'] as const).flatMap((step) =>
    (Object.keys(IN_TIME) as Cancelled[]).flatMap((how) =>
      BYS.flatMap((by) =>
        [0, 1, 2].flatMap((later) =>
          [ACTED_WITHIN_MS, ACTED_WITHIN_MS + 1].map((ms) => ({
            step,
            how,
            by,
            later,
            ms,
            expected: later > 0 || ms > ACTED_WITHIN_MS ? 'FAIL' : IN_TIME[how][by],
          })),
        ),
      ),
    ),
  );
  /** What the trial comes to, its cell's violations first. */
  const resultOf = (unit: CancelUnit): string => {
    const is = fateOf(unit);
    const when = is.fate === 'counted' ? is.when : unit.plan.when;
    const cellOf = cancelChecks([unit], [unit.plan]).find(
      (x) => x.name === `${cell}${unit.plan.step}_${when}`,
    );
    if (cellOf === undefined) throw new Error('no cell');
    // Only a counted trial makes a cell pass.
    if (verdictOf(cellOf) === 'pass') expect(is.fate).toBe('counted');
    return cellOf.violations.length > 0 ? 'FAIL' : is.fate;
  };
  /** The last request of the cancelled step. */
  const wireOf = (u: unknown) =>
    loose(u).calls.findLast((c: { asks: string }) => c.asks === loose(u).plan.step);
  /** The cancelled step and its request, over 1 ms before the cancel was sent. */
  const endedBefore = (w: ReturnType<typeof loose>) => {
    w.steps.at(-1).endedAt = new Date(Date.parse(w.cancel.at) - 1).toISOString();
    wireOf(w).endedUs = w.cancel.clockUs - 1_000;
  };

  it.each(every)('$step, $how, ended by $by after $ms ms, $later later: $expected', (c) => {
    const { step, how, by, later, ms, expected } = c;
    const from = at(`cancel-${step}-${how === 'before_headers' ? how : 'mid_stream'}`);
    const unit = broken(from, (u) => {
      const w = loose(u);
      const mine = w.steps.at(-1);
      w.cancel.endedAfterMs = ms;
      if (by !== 'the cancel') {
        const ended = { itself: 'end_turn', 'a failure': 'overloaded', 'a deadline': 'timeout' }[
          by
        ];
        Object.assign(mine.attempts.at(-1), { ended, replied: by === 'itself' });
        wireOf(w).ended = { itself: 'whole', 'a failure': 'failed', 'a deadline': 'cut' }[by];
      }
      if (how === 'after_the_step') {
        endedBefore(w);
        w.cancel.stepReply = wireOf(w).ended;
      }
      if (how === 'not_acted_on' && by !== 'the cancel') {
        // What the product writes of a step no cancel cut: a deadline says "cut" as a cancel does.
        const lost = { itself: [], 'a failure': ['failed'], 'a deadline': ['cut'] }[by];
        if (w.search === null) w.runStatus = by === 'itself' ? 'completed' : 'failed';
        else {
          w.search.status = 'completed';
          w.search.modelSteps = lost.map((ended) => ({ step, ended }));
        }
      }
      for (let i = 0; i < later; i += 1) w.calls.push(clone(w.calls[0]));
    });
    expect(resultOf(unit)).toBe(expected);
  });

  const STEPS = ['interpret', 'judge', 'chat'] as const;
  const changed = (step: (typeof STEPS)[number], change: (w: ReturnType<typeof loose>) => void) =>
    resultOf(broken(at(`cancel-${step}-mid_stream`), (u) => change(loose(u))));

  it.each(STEPS)('%s: counts a trial only when its request was cut on the wire', (step) => {
    const wire = (ended: string) => changed(step, (w) => Object.assign(wireOf(w), { ended }));
    expect(['cut', 'open', 'whole', 'failed'].map(wire)).toEqual([
      'counted',
      'FAIL',
      'FAIL',
      'FAIL',
    ]);
    // The whole reply was here first: the cancel came too late to cut anything.
    const over = (ms: number) =>
      changed(step, (w) => {
        wireOf(w).ended = 'whole';
        Object.assign(w.cancel, { stepReply: 'whole', endedAfterMs: ms });
      });
    expect([ACTED_WITHIN_MS, ACTED_WITHIN_MS + 1].map(over)).toEqual(['missed', 'FAIL']);
  });

  it('looks at the request the cancel met: not an earlier one, nor a later one', () => {
    const fate = (change: (w: ReturnType<typeof loose>) => void) =>
      fateOf(broken(at(JUDGE), (u) => change(loose(u)))).fate;
    // A first attempt was answered 529, and its retry was cut.
    const retried = fate((w) => {
      const endedUs = w.cancel.clockUs - 1_000;
      w.calls.splice(-1, 0, { ...clone(wireOf(w)), ended: 'failed', endedUs });
      w.cancel.callsBefore += 1;
    });
    const later = fate((w) => w.calls.push({ ...clone(wireOf(w)), ended: 'open' }));
    // Only the search's status tells a deadline's "cut" from a cancel's.
    const deadline = fate((w) => {
      Object.assign(w.steps.at(-1).attempts.at(-1), { ended: 'timeout', replied: false });
      w.search.status = 'completed';
    });
    expect([retried, later, deadline]).toEqual(['counted', 'counted', 'ignored']);
  });

  it('gives a cancel less time than the harness gives an adapter that does not stop', () => {
    // The number itself: every other case here is written with the name.
    expect(ACTED_WITHIN_MS).toBe(500);
    expect(ACTED_WITHIN_MS).toBeLessThan(ADAPTER_GRACE_MS);
  });

  /** The trial with its request cut so many ms after the cancel; null for a cut with no time. */
  const cutAfter = (w: ReturnType<typeof loose>, ms: number | null) => {
    Object.assign(wireOf(w), cutTimes(w, ms));
  };
  const cutTimes = (w: ReturnType<typeof loose>, ms: number | null) => ({
    cutAt: ms === null ? null : new Date(Date.parse(w.cancel.at) + ms).toISOString(),
    endedUs: ms === null ? null : w.cancel.clockUs + ms * 1_000,
  });
  /** As the trials recorded while a cut had the time of day only. */
  const byTheWall = (u: CancelUnit): CancelUnit =>
    broken(u, (w) => {
      delete loose(w).cancel.clockUs;
      for (const c of loose(w).calls) {
        delete c.endedUs;
        delete c.cutBy;
      }
    });
  /** As the trials recorded before the time of a cut was kept. */
  const untimed = (u: CancelUnit): CancelUnit =>
    broken(byTheWall(u), (w) => {
      for (const c of loose(w).calls) delete c.cutAt;
    });

  it.each(STEPS)('%s: counts a trial only when its request was cut within the bound', (step) => {
    const cut = (ms: number | null) => changed(step, (w) => cutAfter(w, ms));
    expect([0, 400, 500, 501, 600, 1_500, null].map(cut)).toEqual([
      'counted',
      'counted',
      'counted',
      'FAIL',
      'FAIL',
      'FAIL',
      'FAIL',
    ]);
    const late = broken(at(`cancel-${step}-mid_stream`), (u) => cutAfter(loose(u), 1_500));
    expect(fateOf(late)).toEqual({
      fate: 'ignored',
      why: 'the record says aborted, and its request was cut 1500 ms after the cancel, not within 500',
    });
  });

  it('does not count a request that had broken off before the cancel was sent', () => {
    const early = (change: (w: ReturnType<typeof loose>) => void) =>
      changed('judge', (w) => {
        cutAfter(w, -1);
        change(w);
      });
    expect(early(() => {})).toBe('failed_by_itself');
    expect(early((w) => Object.assign(w.search, { status: 'completed' }))).toBe('FAIL');
    // Cancelled, and nothing of the product's says that the step was cut.
    expect(early((w) => Object.assign(w.search, { modelSteps: [] }))).toBe('FAIL');
    const unit = broken(at(JUDGE), (u) => cutAfter(loose(u), -1));
    expect(cancelNotes([unit], [unit.plan]).join('\n')).toContain(
      'not counted: cancel-judge-mid_stream#1: its request had broken off before the cancel was sent',
    );
  });

  it('prints when the requests were cut, and of an older record that this was not kept', () => {
    const timed = cancels.map((c, i) => broken(c, (u) => cutAfter(loose(u), 3 + i)));
    const notes = (units: CancelUnit[]) => cancelNotes(units, PLANNED).join('\n');
    const cuts = "from the cancel to the cut of the step's request";
    expect(notes(timed)).toContain(`${cuts}: 3 to 8 ms where it counted; the bound is 500 ms`);
    expect(notes(timed)).not.toContain('not recorded');

    const old = cancels.map(untimed);
    const checks = cancelChecks(old, PLANNED);
    // No verdict of an old record changes, and no line of it says that the cut came in time.
    const verdicts = (of: Check[]) => of.map((c) => [c.name, c.n, verdictOf(c)]);
    expect(verdicts(checks)).toEqual(verdicts(cancelChecks(cancels, PLANNED)));
    for (const line of checkLines(checks).filter((l) => l.includes(cell))) {
      expect(line).toContain('[when its request was cut was not recorded in 1 of 1 counted]');
    }
    expect(checkLines(cancelChecks(cancels, PLANNED)).join()).not.toContain('not recorded');
    expect(notes(old)).toContain(
      `${cuts}: not recorded in 6 of 6 counted trials, so nothing here says that it came within 500 ms`,
    );
    expect(notes(old)).not.toContain('the bound is 500 ms where');

    // One of each: the time that is there is printed, and the one that is not is said to be missing.
    const mixed = notes([...timed.slice(0, 5), ...old.slice(5)]);
    expect(mixed).toContain(`${cuts}: 3 to 7 ms`);
    expect(mixed).toContain(`${cuts}: not recorded in 1 of 6 counted trials`);
  });

  it('keeps the time of a cut, and of nothing else', () => {
    for (const u of cancels) {
      const { cutAt } = wireOf(u);
      expect(Date.parse(cutAt)).toBeGreaterThanOrEqual(Date.parse(u.cancel?.at ?? ''));
      for (const c of u.calls) expect(c.cutAt === null, c.asks).toBe(c.ended !== 'cut');
    }
    for (const c of [...setup.calls, ...search.calls])
      expect([c.ended, c.cutAt]).toEqual(['whole', null]);
  });

  it('keeps when every request ended by a clock that is not set back, and who cut it', () => {
    for (const u of cancels) {
      expect(wireOf(u).endedUs).toBeGreaterThanOrEqual(u.cancel?.clockUs ?? Number.NaN);
      for (const c of u.calls) {
        expect(Number.isSafeInteger(c.endedUs), c.asks).toBe(true);
        expect(c.cutBy, c.asks).toBe(c.ended === 'cut' ? 'this_side' : null);
      }
    }
    for (const c of [...setup.calls, ...search.calls]) {
      expect([Number.isSafeInteger(c.endedUs), c.cutBy]).toEqual([true, null]);
    }
  });

  /** One more request of the step, sent before the one the trial has. */
  const earlier = (w: ReturnType<typeof loose>, more: object) => {
    w.calls.splice(w.calls.indexOf(wireOf(w)), 0, { ...clone(wireOf(w)), ...more });
    w.cancel.callsBefore += 1;
  };

  it.each(STEPS)('%s: wants every request in flight at the cancel cut in time', (step) => {
    const two = (more: (w: ReturnType<typeof loose>) => object) =>
      changed(step, (w) => earlier(w, more(w)));
    const cut = (ms: number | null) => two((w) => cutTimes(w, ms));
    expect([0, 500, 501, 1_500, null].map(cut)).toEqual([
      'counted',
      'counted',
      'FAIL',
      'FAIL',
      'FAIL',
    ]);
    const open = { ended: 'open', endedUs: null, cutAt: null, cutBy: null };
    expect(two(() => open)).toBe('FAIL');
    expect(two(() => ({ ended: 'whole' }))).toBe('FAIL');
    // One that ended at the very cancel is held to it: which came first is not known.
    expect(two((w) => ({ ended: 'whole', endedUs: w.cancel.clockUs }))).toBe('FAIL');
    // One that had ended before the cancel met nothing, however it ended.
    for (const ended of ['whole', 'failed', 'cut']) {
      expect(two((w) => ({ ended, endedUs: w.cancel.clockUs - 1 }))).toBe('counted');
    }
    // Another step's is not looked at, and an older record never said which were in flight.
    expect(two(() => ({ ...open, asks: 'other' }))).toBe('counted');
    const old = broken(at(`cancel-${step}-mid_stream`), (u) => earlier(loose(u), open));
    expect([byTheWall(old), untimed(old)].map(resultOf)).toEqual(['counted', 'counted']);

    const said = (more: (w: ReturnType<typeof loose>) => object) =>
      fateOf(broken(at(`cancel-${step}-mid_stream`), (u) => earlier(loose(u), more(loose(u)))));
    expect(said((w) => cutTimes(w, 1_500))).toEqual({
      fate: 'ignored',
      why: 'the record says aborted, and request 1 of the 2 in flight was cut 1500 ms after the cancel, not within 500',
    });
    expect(said(() => open)).toMatchObject({
      why: 'the record says aborted, and on the wire request 1 of the 2 in flight was open, not cut',
    });
  });

  it.each(STEPS)('%s: fails a trial it does not count for a request that went on', (step) => {
    const open = { ended: 'open', endedUs: null, cutAt: null, cutBy: null };
    type Change = (w: ReturnType<typeof loose>) => void;
    const ways: Change[] = [
      // The attempt had failed by itself; the whole reply had come.
      (w) => {
        Object.assign(w.steps.at(-1).attempts.at(-1), { ended: 'overloaded', replied: false });
        Object.assign(wireOf(w), { ended: 'failed', endedUs: w.cancel.clockUs - 1_000 });
      },
      (w) => {
        endedBefore(w);
        Object.assign(wireOf(w), { ended: 'whole' });
        w.cancel.stepReply = 'whole';
      },
    ];
    const results = (more: (w: ReturnType<typeof loose>) => object | null) =>
      ways.map((way) =>
        changed(step, (w) => {
          way(w);
          const other = more(w);
          if (other !== null) earlier(w, other);
        }),
      );
    const quiet = ['failed_by_itself', 'missed'];
    expect(results(() => null)).toEqual(quiet);
    expect(results((w) => ({ ended: 'cut', ...cutTimes(w, 500) }))).toEqual(quiet);
    expect(results((w) => ({ ended: 'cut', ...cutTimes(w, 501) }))).toEqual(['FAIL', 'FAIL']);
    expect(results(() => open)).toEqual(['FAIL', 'FAIL']);

    // An older record never said which were in flight, and a refused cancel is no order to stop.
    const from = at(`cancel-${step}-mid_stream`);
    const plain = ways.map((way) => broken(from, (u) => way(loose(u))));
    for (const older of [byTheWall, untimed]) {
      expect(plain.map((u) => fateOf(older(u)).fate)).toEqual(quiet);
    }
    const refused = broken(plain[1] as CancelUnit, (u) => {
      earlier(loose(u), open);
      loose(u).cancel.answered = { ok: false };
    });
    expect(fateOf(refused).fate).toBe('missed');
  });

  it.each(STEPS)('%s: judges by the clock that is not set back, not by the time of day', (step) => {
    const from = at(`cancel-${step}-mid_stream`);
    /** The machine's clock moved between the cancel and the cut: it writes the time of day of a cut. */
    const moved = (ms: number, cutMs: number) =>
      broken(from, (u) => {
        const w = loose(u);
        const by = (iso: string) => new Date(Date.parse(iso) + ms).toISOString();
        cutAfter(w, cutMs);
        wireOf(w).cutAt = by(wireOf(w).cutAt);
      });
    for (const ms of [0, -2_000, 2_000]) {
      expect(fateOf(moved(ms, 3)), `${ms}`).toEqual({ fate: 'counted', when: 'mid_stream' });
      expect(resultOf(moved(ms, 1_500)), `${ms}`).toBe('FAIL');
      const unit = moved(ms, 3);
      expect(cancelNotes([unit], [unit.plan]).join('\n')).toContain('request: 3 to 3 ms where');
    }
    // Part of a millisecond past the bound is past it.
    const past = broken(from, (u) => {
      wireOf(u).endedUs = loose(u).cancel.clockUs + 500_001;
    });
    expect(fateOf(past)).toMatchObject({
      why: 'the record says aborted, and its request was cut 501 ms after the cancel, not within 500',
    });
  });

  it('judges a record that has the time of day only as it was judged', () => {
    const cut = (ms: number | null) =>
      fateOf(
        broken(byTheWall(at(JUDGE)), (u) => {
          const { cutAt } = cutTimes(loose(at(JUDGE)), ms);
          wireOf(u).cutAt = cutAt;
        }),
      );
    expect([0, 500].map(cut)).toEqual(
      [0, 500].map(() => ({ fate: 'counted', when: 'mid_stream' })),
    );
    expect(cut(501)).toMatchObject({
      fate: 'ignored',
      why: 'the record says aborted, and its request was cut 501 ms after the cancel, not within 500',
    });
    expect(cut(null)).toMatchObject({
      why: 'the record says aborted, and its request was cut at no recorded time, not within 500',
    });
    expect(cut(-1).fate).toBe('failed_by_itself');
    const words = (units: CancelUnit[]) => cancelNotes(units, PLANNED).join('\n');
    const either =
      '"cut" on the wire says that this side read the reply no further, or that the connection broke: not that the provider heard of it, stopped generating or stopped billing';
    expect(words(cancels.map(byTheWall))).toContain(either);
    expect(words(cancels.map(untimed))).toContain(either);
    expect(words(cancels)).not.toContain('or that the connection broke');
    // Nor does a trial whose cancel was never sent make the record an older one.
    const unsent = cancels.map((c, i) => (i > 0 ? c : broken(c, (u) => (loose(u).cancel = null))));
    expect(words(unsent)).not.toContain('or that the connection broke');
    // A record with the clock and no time by it is no older one: nothing is taken for granted.
    const lost = broken(at(JUDGE), (u) => {
      delete wireOf(u).endedUs;
    });
    expect(fateOf(lost).fate).toBe('ignored');
  });

  it('says that the product had a clock of the drill, of the records made with one', () => {
    const line =
      "the drill gave the product a clock that is not set back within a trial: nothing here shows what the product does when the machine's clock is set back";
    const words = (units: CancelUnit[]) => cancelNotes(units, PLANNED).join('\n');
    expect(words(cancels)).toContain(line);
    for (const older of [byTheWall, untimed]) {
      expect(words(cancels.map(older))).not.toContain('a clock that is not set back');
    }
    const unsent = cancels.map((c) => broken(c, (u) => (loose(u).cancel = null)));
    expect(words(unsent)).not.toContain('a clock that is not set back');
  });

  it.each(STEPS)('%s: fails an aborted step of which the wire holds no request', (step) => {
    const none = broken(at(`cancel-${step}-mid_stream`), (u) => {
      const w = loose(u);
      w.calls = w.calls.filter((c: { asks: string }) => c.asks !== step);
      w.cancel.callsBefore = w.calls.length;
    });
    expect(fateOf(none)).toEqual({
      fate: 'ignored',
      why: 'the record says aborted, and on the wire its request was undefined, not cut',
    });
  });

  it.each(STEPS)('%s: does not count a cut that was not made by this side', (step) => {
    const by = (
      cutBy: string | undefined,
      more: (w: ReturnType<typeof loose>) => void = () => {},
    ) =>
      broken(at(`cancel-${step}-mid_stream`), (u) => {
        cutAfter(loose(u), 50);
        Object.assign(wireOf(u), { cutBy });
        more(loose(u));
      });
    expect(fateOf(by('this_side')).fate).toBe('counted');
    expect(fateOf(by('other_side'))).toEqual({
      fate: 'failed_by_itself',
      why: 'its request ended 50 ms after the cancel because the connection broke or the server ended it, not by this side',
    });
    for (const unsure of ['unknown', undefined]) {
      expect(fateOf(by(unsure))).toEqual({
        fate: 'failed_by_itself',
        why: 'its request was cut 50 ms after the cancel, and the record cannot tell whether by this side or by the other',
      });
    }
    // Late, it had gone on past the bound, whoever ended it then.
    expect(resultOf(by('other_side', (w) => cutAfter(w, 501)))).toBe('FAIL');
    // The product's own record says that the cancel did not take hold.
    const deaf = by('other_side', (w) => {
      if (w.search === null) w.runStatus = 'completed';
      else w.search.status = 'completed';
    });
    expect(resultOf(deaf)).toBe('FAIL');
    // Beside one that this side cut in time, and beside one that went on.
    const two = (ms: number) =>
      by('this_side', (w) => earlier(w, { ...cutTimes(w, ms), cutBy: 'other_side' }));
    expect([two(50), two(501)].map(resultOf)).toEqual(['failed_by_itself', 'FAIL']);
    const said = cancelNotes([by('other_side')], [by('other_side').plan]).join('\n');
    expect(said).toContain('0 of 1 planned trials landed in the step');
    expect(said).toContain(`not counted: cancel-${step}-mid_stream#1: its request ended 50 ms`);
  });

  it('prints the least and the most of the times to the cut, in whatever order they came', () => {
    const cuts = [7, 120, 4, 30, 9, 11];
    const units = cancels.map((c, i) => broken(c, (u) => cutAfter(loose(u), cuts[i] ?? 0)));
    expect(cancelNotes(units, PLANNED).join('\n')).toContain('request: 4 to 120 ms where');
    // Of a trial with two requests, the later cut.
    const two = broken(at(JUDGE), (u) => {
      cutAfter(loose(u), 5);
      earlier(loose(u), cutTimes(loose(u), 90));
    });
    expect(cancelNotes([two], [two.plan]).join('\n')).toContain('request: 90 to 90 ms where');
  });

  it('says of a request that ends before its last event when it did, and no time of one that failed', async () => {
    const body = JSON.stringify({ model: MODEL, max_tokens: 16, messages: [] });
    const ledger = { reserve: () => 1, settle: () => {} } as unknown as Parameters<
      typeof createTap
    >[0]['ledger'];
    const ask = async (fetch: () => Promise<Response>) => {
      const tap = createTap({ ledger, clean: (text) => text, fetch });
      const url = 'http://127.0.0.1:1/v1/messages';
      await tap
        .fetch(url, { method: 'POST', body })
        .then((r) => r.text())
        .catch(() => {});
      const [call] = tap.calls;
      return [call?.ended, typeof call?.cutAt === 'string'];
    };
    // The stream ends, and message_stop never came; a connection that never was; an error status.
    expect(await ask(async () => new Response('event: ping\ndata: {}\n\n'))).toEqual(['cut', true]);
    expect(await ask(() => Promise.reject(new Error('refused')))).toEqual(['failed', false]);
    expect(await ask(async () => new Response('{}', { status: 529 }))).toEqual(['failed', false]);
  });

  const tapOn = (fetch?: Parameters<typeof createTap>[0]['fetch']) => {
    const ledger = { reserve: () => 1, settle: () => {} };
    return createTap({
      ledger: ledger as unknown as Parameters<typeof createTap>[0]['ledger'],
      clean: (text) => text,
      ...(fetch === undefined ? {} : { fetch }),
    });
  };
  const post = (signal: AbortSignal) => ({
    method: 'POST',
    body: JSON.stringify({ model: MODEL, max_tokens: 16, messages: [] }),
    signal,
  });

  it('takes a refused connection for a cut only when its own signal had stopped it', async () => {
    const refused = async (abort: boolean, error?: Error) => {
      const own = new AbortController();
      const tap = tapOn(() => {
        if (abort) own.abort();
        return Promise.reject(error ?? own.signal.reason);
      });
      await tap.fetch('http://127.0.0.1:1/v1/messages', post(own.signal)).catch(() => {});
      const [call] = tap.calls;
      return [call?.ended, call?.cutBy, typeof call?.cutAt === 'string'];
    };
    expect(await refused(false, new Error('refused'))).toEqual(['failed', null, false]);
    expect(await refused(true)).toEqual(['cut', 'this_side', true]);
    // Stopped, and what it threw is not the stop's: which came first is not known.
    expect(await refused(true, new Error('refused'))).toEqual(['cut', 'unknown', true]);
  });

  it('keeps when a request that failed ended, so that it is not taken for one in flight', async () => {
    const failed = async (fetch: () => Promise<Response>) => {
      const tap = tapOn(fetch);
      const url = 'http://127.0.0.1:1/v1/messages';
      await tap.fetch(url, post(new AbortController().signal)).catch(() => {});
      const [call] = tap.calls;
      return [call?.ended, Number.isSafeInteger(call?.endedUs)];
    };
    expect(await failed(() => Promise.reject(new Error('refused')))).toEqual(['failed', true]);
    expect(await failed(async () => new Response('{}', { status: 529 }))).toEqual(['failed', true]);
  });

  it('cannot tell who ended a reply that stops without an error after its own signal', async () => {
    const ends = async (abort: boolean) => {
      const own = new AbortController();
      let far: ReadableStreamDefaultController<Uint8Array> | undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          far = controller;
          controller.enqueue(new TextEncoder().encode('event: ping\ndata: {}\n\n'));
        },
      });
      const tap = tapOn(async () => new Response(body));
      const url = 'http://127.0.0.1:1/v1/messages';
      const reader = (await tap.fetch(url, post(own.signal))).body?.getReader();
      await reader?.read();
      if (abort) own.abort();
      far?.close();
      expect((await reader?.read())?.done).toBe(true);
      return [tap.calls[0]?.ended, tap.calls[0]?.cutBy];
    };
    expect(await ends(true)).toEqual(['cut', 'unknown']);
    expect(await ends(false)).toEqual(['cut', 'other_side']);
  });

  it('knows which side ended a request, over real connections', async () => {
    let dropped: 'destroy' | 'end' | null = null;
    const far = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: ping\ndata: {}\n\n');
      if (dropped !== null) setTimeout(() => res[dropped ?? 'end'](), 20);
    });
    await new Promise<void>((resolve) => far.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(far.address() as AddressInfo).port}/v1/messages`;
    const ends = async (how: 'abort' | 'cancel' | 'destroy' | 'end') => {
      dropped = how === 'destroy' || how === 'end' ? how : null;
      const own = new AbortController();
      const tap = tapOn();
      const reader = (await tap.fetch(url, post(own.signal))).body?.getReader();
      await reader?.read();
      if (how === 'abort') own.abort();
      if (how === 'cancel') await reader?.cancel();
      await reader?.read().catch(() => {});
      return [tap.calls[0]?.ended, tap.calls[0]?.cutBy];
    };
    try {
      expect(await ends('abort')).toEqual(['cut', 'this_side']);
      expect(await ends('cancel')).toEqual(['cut', 'this_side']);
      expect(await ends('destroy')).toEqual(['cut', 'other_side']);
      expect(await ends('end')).toEqual(['cut', 'other_side']);
    } finally {
      far.closeAllConnections();
      await new Promise((resolve) => far.close(resolve));
    }
  });

  /** A model whose judge or chat reply does not end inside a trial. */
  const endless = () => {
    const sound = soundModel();
    return scripted((body) => ({
      ...sound(body),
      ...(/judge|chat/.test(asksOf(body)) ? { restAfterMs: 8_000 } : {}),
    }));
  };
  const MID = CANCEL.filter((u) => /(judge|chat)-mid/.test(u.key));

  it('fails when an earlier request of the step goes on, and the last one is cut at once', async () => {
    const slow = await endless();
    try {
      const run = { ...slow.endpoint, runId: 'two-in-flight', settleMs: 2_500 };
      const r = await live('cancel', MID, { ...run, cutLateMs: 1_500, twice: true });
      expect(r.verdict, r.text).toBe('fail');
      const made = read<CancelUnit>('two-in-flight/cancel.jsonl').filter(
        (l) => l.kind === 'cancel',
      );
      expect(made).toHaveLength(2);
      for (const u of made) {
        // By its last request alone the trial is a sound one.
        expect(fateOf(byTheWall(u)).fate).toBe('counted');
        expect(r.text).toMatch(
          new RegExp(
            `NOT ACTED ON: ${u.key}: the record says aborted, and request 1 of the 2 in flight was cut \\d{4} ms after`,
          ),
        );
      }
    } finally {
      await slow.server.close();
    }
  }, 120_000);

  it('judges what the line of a trial holds, not what its request does after that', async () => {
    const sound = soundModel();
    // The chat's trial lasts longer than the judge's request still goes on.
    const slow = await scripted((body) => ({
      ...sound(body),
      ...(/judge|chat/.test(asksOf(body)) ? { restAfterMs: 8_000 } : {}),
      ...(asksOf(body) === 'chat' ? { headersAfterMs: 800 } : {}),
    }));
    try {
      // The first trial's request is cut in time, and after its line was written.
      const run = { ...slow.endpoint, runId: 'after-the-line', settleMs: 50, cutLateMs: 400 };
      const r = await live('cancel', MID, run);
      const lines = read<SetupRecord | UnitRecord>('after-the-line/cancel.jsonl');
      const again = liveReport('cancel', MID, lines, addressOf(slow.endpoint.baseUrl));
      expect(r.text.startsWith(again.text), r.text).toBe(true);
      expect(r.verdict).toBe('fail');
      expect(r.text).toContain('on the wire its request was open, not cut');
    } finally {
      await slow.server.close();
    }
  }, 120_000);

  it('gives the product a time of day that is not set back', () => {
    const real = globalThis.Date;
    const now = steadyTime();
    const first = now();
    expect(Math.abs(first - real.now())).toBeLessThan(1_000);
    try {
      globalThis.Date = { now: () => real.now() - 60_000 } as DateConstructor;
      const second = now();
      expect(second).toBeGreaterThanOrEqual(first);
      expect(second - first).toBeLessThan(30_000);
      expect(Number.isSafeInteger(second)).toBe(true);
    } finally {
      globalThis.Date = real;
    }
  });

  it('does not count an ignored cancel whose connection the server then drops', async () => {
    const sound = soundModel();
    const drops = await scripted((body) => {
      if (!/judge|chat/.test(asksOf(body))) return sound(body);
      // Its first bytes come at 100 ms, and the cancel with them.
      setTimeout(() => void drops.server.set('up'), 300);
      return { ...sound(body), headersAfterMs: 100, restAfterMs: 8_000 };
    });
    try {
      // The call answers at once, and its request is not told inside the trial.
      const r = await live('cancel', MID, {
        ...drops.endpoint,
        runId: 'dropped',
        settleMs: 700,
        cutLateMs: 9_000,
      });
      expect(r.verdict, r.text).toBe('not_measured');
      const made = read<CancelUnit>('dropped/cancel.jsonl').filter((l) => l.kind === 'cancel');
      expect(made.map((u) => fateOf(byTheWall(u)).fate)).toEqual(['counted', 'counted']);
      for (const u of made) {
        expect(r.text).toMatch(
          new RegExp(`not counted: ${u.key}: its request ended \\d+ ms after the cancel because`),
        );
      }
    } finally {
      await drops.server.close();
    }
  }, 120_000);

  it('gives the same verdict when the clock is set back in a trial, before its cancel or after', async () => {
    const slow = await endless();
    const real = globalThis.Date;
    let moved = 0;
    let early = false;
    // The whole process's clock, so that what a function was kept from moves with it.
    globalThis.Date = class extends real {
      constructor(...args: [] | [number | string | Date]) {
        super(args.length === 0 ? real.now() - moved : args[0]);
      }
      static override now() {
        return real.now() - moved;
      }
    } as DateConstructor;
    /** Set back 2 s as a request of the trial is stopped, or as it leaves. */
    const setBack = () => {
      moved = 2_000;
    };
    const fetch = (input: string | URL | Request, init?: RequestInit) => {
      const asks = typeof init?.body === 'string' ? asksOf(JSON.parse(init.body)) : 'other';
      // Heard before the transport hears it, so the cut is stamped by the clock that was moved.
      if (/judge|chat/.test(asks)) {
        if (early) setBack();
        init?.signal?.addEventListener('abort', setBack, { once: true });
      }
      return globalThis.fetch(input, init);
    };
    try {
      for (const [runId, more, verdict] of [
        ['set-back', {}, 'pass'],
        ['set-back-early', {}, 'pass'],
        ['set-back-late', { cutLateMs: 1_500 }, 'fail'],
      ] as const) {
        early = runId === 'set-back-early';
        for (const unit of MID) {
          const id = `${runId}-${unit.cancels?.step}`;
          const run = { ...slow.endpoint, runId: id, settleMs: 2_000, fetch, ...more };
          const r = await live('cancel', [unit], run);
          expect(moved).toBe(2_000);
          moved = 0;
          const [made] = read<CancelUnit>(`${id}/cancel.jsonl`).filter((l) => l.kind === 'cancel');
          const u = made as CancelUnit;
          // Its cut is written as earlier than its cancel, by the time of day.
          expect(Date.parse(wireOf(u).cutAt)).toBeLessThan(Date.parse(u.cancel?.at ?? ''));
          expect(resultOf(u), r.text).toBe(verdict === 'pass' ? 'counted' : 'FAIL');
        }
      }
    } finally {
      globalThis.Date = real;
      await slow.server.close();
    }
  }, 120_000);

  it('fails when a call answers at once and its request goes on past the bound', async () => {
    // The review of PR 117, M1: the run ends within a few ms, and the request is cut 1,500 ms after
    // the cancel, before the records are read again.
    const sound = soundModel();
    const slow = await scripted((body) => ({
      ...sound(body),
      ...(/judge|chat/.test(asksOf(body)) ? { restAfterMs: 8_000 } : {}),
    }));
    const units = CANCEL.filter((u) => /(judge|chat)-mid/.test(u.key));
    try {
      const run = { ...slow.endpoint, runId: 'late-cut', settleMs: 3_000, cutLateMs: 1_500 };
      const r = await live('cancel', units, run);
      expect(r.verdict, r.text).toBe('fail');
      const made = read<CancelUnit>('late-cut/cancel.jsonl').filter((l) => l.kind === 'cancel');
      expect(made).toHaveLength(2);
      for (const u of made) {
        // What the older rule looked at is as in a sound trial.
        expect(u.steps.at(-1)?.attempts.at(-1)?.ended).toBe('aborted');
        expect(wireOf(u).ended).toBe('cut');
        expect(fateOf(untimed(u)).fate).toBe('counted');
        expect(r.text).toMatch(
          new RegExp(
            `NOT ACTED ON: ${u.key}: the record says aborted, and its request was cut \\d{4} ms after`,
          ),
        );
      }
    } finally {
      await slow.server.close();
    }
  }, 120_000);

  it('holds the time of a trial that does not count to the same line of the report', () => {
    const slow = broken(at(JUDGE), (u) => {
      loose(u).cancel.endedAfterMs = 900;
    });
    const units = [at('cancel-chat-mid_stream'), slow];
    const said = cancelNotes(
      units,
      units.map((u) => u.plan),
    ).join('\n');
    expect(said).toContain('900 ms at most over every trial; the bound is 500 ms');
    expect(said).not.toContain('to 900 ms where it counted');
  });

  it('prints no time below zero when every cancel came after the end of its run', () => {
    const over = (ms: number) =>
      broken(at(JUDGE), (u) => {
        Object.assign(loose(u).cancel, {
          endedAfterMs: ms,
          stepReply: 'whole',
          answered: { ok: false },
        });
        wireOf(u).ended = 'whole';
        loose(u).search.status = 'completed';
      });
    const notes = (...ms: number[]) => {
      const units = ms.map(over);
      return cancelNotes(
        units,
        units.map((u) => u.plan),
      ).join('\n');
    };
    expect(notes(-13, -1_695)).toContain(
      'no time to hold to the bound of 500 ms: every cancel came after the end of its run',
    );
    expect(notes(-13, -1_695)).not.toMatch(/-\d+ ms/);
    expect(notes(-13, 0)).toContain('    0 ms at most over every trial; the bound is 500 ms');
  });

  it('wants the search itself to say that the step was cut, where the attempt failed by itself', () => {
    const failed = (ended: string) =>
      changed('judge', (w) => {
        Object.assign(w.steps.at(-1).attempts.at(-1), { ended: 'overloaded', replied: false });
        w.search.modelSteps = [{ step: 'judge', ended }];
      });
    expect(['cut', 'failed'].map(failed)).toEqual(['failed_by_itself', 'FAIL']);
  });

  it.each(STEPS)('%s: never counts a cancel that was refused', (step) => {
    for (const answered of [{ ok: false }, { error: { code: 'not_found' } }, null]) {
      expect(changed(step, (w) => Object.assign(w.cancel, { answered }))).toBe('FAIL');
    }
  });

  it.each(STEPS)('%s: looks at the result of a trial it does not count', (step) => {
    type Change = (w: ReturnType<typeof loose>) => void;
    const missed = (ok: boolean, change: Change) =>
      changed(step, (w) => {
        endedBefore(w);
        w.cancel.answered = { ok };
        // As the product leaves a run that had ended before it was asked to stop.
        if (!ok && w.search !== null) w.search.status = 'completed';
        if (!ok && w.search === null) w.reply = 'You watch nothing.';
        change(w);
      });
    const none: Change = () => {};
    expect([missed(true, none), missed(false, none)]).toEqual(['missed', 'missed']);
    // Refused, so nothing had to stop: how long the run then took is no matter.
    const slow: Change = (w) => Object.assign(w.cancel, { endedAfterMs: 9_000 });
    expect([missed(true, slow), missed(false, slow)]).toEqual(['FAIL', 'missed']);
    // The same of an attempt that failed by itself.
    const failed = (change: Change) =>
      changed(step, (w) => {
        Object.assign(w.steps.at(-1).attempts.at(-1), { ended: 'overloaded', replied: false });
        change(w);
      });
    const spoilt: Change = (w) =>
      step === 'chat' ? Object.assign(w, { reply: 'You watch nothing.' }) : w.search.rows.pop();
    expect([failed(none), failed(spoilt)]).toEqual([
      'failed_by_itself',
      step === 'interpret' ? 'failed_by_itself' : 'FAIL',
    ]);
    const wrong: [boolean, Change][] =
      step === 'chat'
        ? [
            [true, (w) => Object.assign(w, { reply: 'You watch nothing.' })],
            [false, (w) => Object.assign(w, { reply: null })],
            [false, (w) => Object.assign(w, { reply: at('cancel-chat-mid_stream').reply })],
          ]
        : [
            [true, (w) => Object.assign(w.search, { status: 'completed' })],
            [true, (w) => Object.assign(w.search, { status: 'failed' })],
            [false, (w) => Object.assign(w.search, { status: 'failed' })],
            ...(step === 'judge' ? [[true, (w) => w.search.rows.pop()] as [boolean, Change]] : []),
          ];
    expect(wrong.map(([ok, change]) => missed(ok, change))).toEqual(wrong.map(() => 'FAIL'));
  });

  it('is not measured with too few counted trials in a cell, and prints counted against planned', () => {
    expect([1, 2, 3, 5].map(leastOf)).toEqual([1, 2, 2, 4]);
    const none = broken(at(JUDGE), (u) => {
      u.cancel = null;
    });
    const plans = (n: number) => Array.from({ length: n }, () => none.plan);
    const cellOf = (counted: number, planned: number) => {
      const units = [
        ...Array.from({ length: counted }, () => at(JUDGE)),
        ...Array.from({ length: planned - counted }, () => none),
      ];
      const c = cancelChecks(units, plans(planned)).find(
        (x) => x.name === `${cell}judge_mid_stream`,
      );
      return c === undefined ? '' : checkLines([c]).join();
    };
    expect(cellOf(4, 5)).toContain(
      'pass (n = 4 of 5 planned trials landed in the step, at least 4',
    );
    expect(cellOf(3, 5)).toContain('not measured (n = 3 of 5');
    // A trial that was never run is planned all the same.
    expect(names(cancelChecks(cancels, [...PLANNED, ...plans(2)]), 'not_measured')).toEqual([
      `${cell}judge_mid_stream`,
    ]);
    expect(cancelNotes([none], plans(1)).join()).toContain('0 of 1 planned trials landed');
  });

  it('judges the step that was running, not a later one, and a reply already here as ended', () => {
    const chatty = broken(at('cancel-chat-mid_stream'), (u) => {
      const next = clone(loose(u).steps.at(-1));
      next.startedAt = '2999-01-01T00:00:00.000Z';
      Object.assign(next.attempts.at(-1), { ended: 'end_turn', replied: true });
      loose(u).steps.push(next);
    });
    expect(fateOf(chatty)).toEqual({ fate: 'counted', when: 'mid_stream' });
    expect(names(cancelChecks([chatty], [chatty.plan]))).toEqual([`${cell}chat_mid_stream`]);
    const said = cancelNotes([chatty], [chatty.plan]).join('\n');
    expect(said).toContain(`${chatty.cancel?.endedAfterMs} ms at most over every trial`);
    expect(said).toContain('not that the provider');
    // The record's clock says that the step ended after the cancel; the wire had its last event.
    const whole = broken(at(JUDGE), (u) => {
      Object.assign(loose(u).steps.at(-1).attempts.at(-1), { ended: 'end_turn', replied: true });
      loose(u).cancel.stepReply = 'whole';
    });
    expect(fateOf(whole).fate).toBe('missed');
  });

  it('fails on a cancelled step the record does not hold', () => {
    const lost = broken(at(JUDGE), (u) => {
      u.steps = [];
    });
    expect(fateOf(lost).fate).toBe('ignored');
  });

  it('fails when the product answers ok to a cancel and goes on, for some trials or for all', async () => {
    // The reviewer's C3 and C4, through the real search service and its route.
    const two = UNITS.cancel.filter((u) => /interpret-.*#[12]$|#1$/.test(u.key));
    const some = await live('cancel', two, {
      runId: 'deaf-some',
      deafTo: (trial: string) => /interpret-.*#2$/.test(trial),
    });
    expect(some.verdict, some.text).toBe('fail');
    const all = await live('cancel', CANCEL, { runId: 'deaf-all', deafTo: () => true });
    expect(all.verdict, all.text).toBe('fail');
    // Not one of them is called a miss.
    expect(all.text).not.toContain('missed:');
    expect(some.text).toContain('NOT ACTED ON: cancel-interpret-mid_stream#2');
  }, 120_000);

  it('fails when only the search deadline ended a step whose cancel was ignored', async () => {
    // The second review's C15: the coverage says "cut", and it was the deadline that cut it.
    const sound = soundModel();
    const silent = await scripted((body) =>
      asksOf(body) === 'judge' ? { text: '', headersAfterMs: 5_000 } : sound(body),
    );
    const judge = CANCEL.filter((u) => u.key === 'cancel-judge-before_headers#1');
    const run = { ...silent.endpoint, searchDeadlineMs: 2_500, deafTo: () => true };
    try {
      const r = await live('cancel', judge, { runId: 'deadline', ...run });
      const [unit] = read<CancelUnit>('deadline/cancel.jsonl').filter((l) => l.kind === 'cancel');
      expect(unit?.search?.modelSteps).toEqual([{ step: 'judge', ended: 'cut' }]);
      expect(r.verdict, r.text).toBe('fail');
      expect(r.text).toContain('NOT ACTED ON: cancel-judge-before_headers#1');
    } finally {
      await silent.server.close();
    }
  }, 120_000);

  it('fails when the adapter is never told of a cancel, in the judge and the chat', async () => {
    // The second review's C13: the harness gives the call up, and its request stays open.
    const sound = soundModel();
    const slow = await scripted((body) => ({
      ...sound(body),
      ...(asksOf(body) === 'other'
        ? {}
        : { restAfterMs: asksOf(body) === 'interpret' ? 0 : 5_000 }),
    }));
    const units = CANCEL.filter((u) => /judge|chat/.test(u.key));
    try {
      const run = { runId: 'untold', ...slow.endpoint, untold: () => true };
      const r = await live('cancel', units, run);
      expect(r.verdict, r.text).toBe('fail');
      expect(r.text.match(/NOT ACTED ON: /g), r.text).toHaveLength(units.length);
      for (const u of read<CancelUnit>('untold/cancel.jsonl')) {
        if (u.kind === 'cancel') expect(u.steps.at(-1)?.attempts.at(-1)?.ended).toBe('aborted');
      }
    } finally {
      await slow.server.close();
    }
  }, 120_000);

  it('misses a step that ended first, and does not blame a cancel for a failure of its own', async () => {
    const plan = { step: 'interpret', when: 'before_headers' } as const;
    const trial = (key: string, waitMs: number): Unit => ({
      key,
      calls: 1,
      nanos: 1,
      cancels: plan,
      run: (s) => s.cancel(key, plan, waitMs),
    });
    const quick = await scripted(promptModel());
    try {
      const run = { runId: 'late', ...quick.endpoint };
      const late = await live('cancel', [trial('late#1', LATE_MS)], run);
      expect(late.text).toContain('missed: late#1: the step had ended before the cancel was sent');
      expect(late.verdict).toBe('not_measured');
    } finally {
      await quick.server.close();
    }
    // Answered 529 at once, and cancelled in the wait before the retry.
    const sound = soundModel();
    const busy = await scripted((body) =>
      asksOf(body) === 'interpret' ? { text: '', status: 529 } : sound(body),
    );
    try {
      const own = await live('cancel', [trial('own#1', 300)], { runId: 'own', ...busy.endpoint });
      expect(own.text).toContain('not counted: own#1: the attempt had failed by itself');
      expect(own.verdict).toBe('not_measured');
      const deaf = { runId: 'own-deaf', ...busy.endpoint, deafTo: () => true };
      const ignored = await live('cancel', [trial('own#1', 300)], deaf);
      expect(ignored.verdict, ignored.text).toBe('fail');
    } finally {
      await busy.server.close();
    }
  }, 120_000);

  it('puts a trial where it landed, not where it was planned', () => {
    const early = broken(at('cancel-judge-before_headers'), (u) => {
      loose(u).cancel.headersHadCome = true;
    });
    expect(fateOf(early)).toEqual({ fate: 'counted', when: 'mid_stream' });
  });
});

describe('what the model wrote in a chat', () => {
  /** What a scripted model answers to each message, and what the product makes of it. */
  const SAID = [
    ['plain', 'You watch nothing yet.', { words: 'own', ending: null, leftOut: null }],
    ['digit', 'It is the ZX100.', { words: 'replaced', ending: 'figures', leftOut: 'number' }],
    [
      'word',
      'I looked at two shops.',
      { words: 'replaced', ending: 'figures', leftOut: 'number_word' },
    ],
    [
      'unseen',
      '\u200b\u200b',
      { words: 'replaced', ending: 'no_answer', leftOut: 'nothing_visible' },
    ],
  ] as const;
  /** What the two of them that break a rule are sent back with: no search was made here to name. */
  const none = new Set<number>();
  const known = {
    ...{ listing: none, search: none, watch: none, proposal: none, asked: none, counted: none },
  };
  const SENT_BACK = [
    sendBackWords({
      faults: ['number'],
      numberWords: [],
      text: SAID[1][1],
      known,
      asked: [],
      unnamed: [],
    }),
    sendBackWords({
      faults: ['number_word'],
      numberWords: ['two'],
      text: SAID[2][1],
      known,
      asked: [],
      unnamed: [],
    }),
  ];
  /**
   * Answers each message with its text. A reply the product sends back, in the words of the rule that
   * refused it, is written again as `rewrite` has it: the same text, unless a test says otherwise.
   */
  const model = (
    said: readonly (readonly [string, string])[],
    rewrite = (text: string) => text,
  ) => {
    let last: string | undefined;
    return scripted((body) => {
      if (asksOf(body) !== 'chat') return { text: 'ready' };
      const words = lastAsked(body);
      if (SENT_BACK.includes(words) && last !== undefined) return { text: rewrite(last) };
      last = said.find(([asked]) => asked === words)?.[1];
      return { text: last ?? 'Nobody scripted this.' };
    });
  };
  const talk = (messages: readonly string[]): Unit => ({
    key: 'chat#1',
    calls: 1,
    nanos: 1,
    run: (s) => s.chat('chat#1', messages),
  });

  it('is recorded whole for each message, with the ending and the rule', async () => {
    const said = await model(SAID.map(([asked, text]) => [asked, text]));
    try {
      const run = { runId: 'said', ...said.endpoint };
      const r = await live('adapter', [talk(SAID.map(([asked]) => asked))], run);
      const unit = read<ChatUnit>('said/adapter.jsonl').find((l) => l.kind === 'chat');
      expect(unit?.messages.map((m) => m.written)).toEqual(
        SAID.map(([, text, made]) => ({
          runId: expect.any(Number),
          text,
          noText: null,
          ended: 'end_turn',
          ...made,
        })),
      );
      // The two that broke a rule were written twice, and refused twice.
      expect(unit?.steps).toHaveLength(6);
      for (const line of [
        'message 1: the model’s own words',
        'message 2: replaced (figures), rule number',
        'message 3: replaced (figures), rule number_word',
        'message 4: replaced (no_answer), rule nothing_visible',
        'a record only: no check reads it',
      ]) {
        expect(r.text).toContain(line);
      }
    } finally {
      await said.server.close();
    }
  }, 60_000);

  // The record cannot yet tell a reply that was mended from one that passed at once: it reads the last
  // call only, so the first writing and the rule that refused it are not in it. To be told apart in
  // the drill's own unit.
  it('is the second writing of a reply that was sent back and mended', async () => {
    const said = await model([['digit', 'It is the ZX100.']], () => 'It is the one you named.');
    try {
      await live('adapter', [talk(['digit'])], { runId: 'mended', ...said.endpoint });
      const unit = read<ChatUnit>('mended/adapter.jsonl').find((l) => l.kind === 'chat');
      expect(unit?.steps).toHaveLength(2);
      expect(unit?.messages.map((m) => m.written)).toEqual([
        {
          runId: expect.any(Number),
          text: 'It is the one you named.',
          noText: null,
          ended: 'end_turn',
          words: 'own',
          ending: null,
          leftOut: null,
        },
      ]);
    } finally {
      await said.server.close();
    }
  }, 60_000);

  it('is what the model wrote where code took the number of searches out, and says so', async () => {
    const text = 'I looked at two shops.';
    const total = 'I have run two searches in this chat.';
    const said = await model([['word', text]], () => total);
    try {
      const r = await live('adapter', [talk(['word'])], { runId: 'total', ...said.endpoint });
      const unit = read<ChatUnit>('total/adapter.jsonl').find((l) => l.kind === 'chat');
      expect(unit?.messages[0]?.written).toEqual({
        runId: expect.any(Number),
        text: total,
        noText: null,
        ended: 'end_turn',
        words: 'own',
        ending: null,
        leftOut: null,
        changed: 'search_total',
      });
      expect(r.text).toContain('message 1: the model’s own words, less its search_total; its last');
    } finally {
      await said.server.close();
    }
  }, 60_000);

  it('is the last call of its own run: not what stood beside a tool call, nor another run’s', async () => {
    const said = await scripted((body) => {
      if (asksOf(body) !== 'chat') return { text: 'ready' };
      if (lastAsked(body) === 'Thanks') return { text: 'You are welcome.' };
      return JSON.stringify(body).includes('tool_result')
        ? { text: 'You watch nothing yet.' }
        : { text: 'Let me look.', toolCall: { name: 'list_watches', input: {} } };
    });
    try {
      await live('adapter', [talk(['What am I watching?', 'Thanks'])], {
        runId: 'tool',
        ...said.endpoint,
      });
      const unit = read<ChatUnit>('tool/adapter.jsonl').find((l) => l.kind === 'chat');
      expect(unit?.steps).toHaveLength(3);
      // The second run is the shorter one, so its step's index is below the first run's last.
      expect(unit?.messages.map((m) => m.written?.text)).toEqual([
        'You watch nothing yet.',
        'You are welcome.',
      ]);
    } finally {
      await said.server.close();
    }
  }, 60_000);

  it('says when a run cannot be read, and changes no verdict by it', async () => {
    const readRun = () => {
      throw new Error('the database is gone');
    };
    const units = ADAPTER.filter((u) => u.key === 'chat#1');
    const whole = await live('adapter', units, { runId: 'readable' });
    const blind = await live('adapter', units, { runId: 'blind', readRun });
    const checksOf = (text: string) => text.split('\nNotes\n')[0]?.split('\n').slice(1);
    expect(checksOf(blind.text)).toEqual(checksOf(whole.text));
    expect(blind.verdict).toBe(whole.verdict);
    const unit = read<ChatUnit>('blind/adapter.jsonl').find((l) => l.kind === 'chat');
    // The message itself still says whose words it holds.
    expect(unit?.messages[0]?.written).toMatchObject({
      text: null,
      noText: 'unreadable',
      words: 'own',
    });
    expect(blind.text).toContain('message 1: the model’s own words; its run could not be read');
  }, 60_000);

  type Ending = Written['ending'];
  const stored = (ending: Ending, runId: number | null = 7) =>
    ({ author: 'assistant', runId, ending }) as Parameters<typeof writtenOf>[0];
  const reply = (text: string, kind = 'end_turn', ...more: object[]) => ({
    attempts: [{ reply: { content: [{ type: 'text', text }, ...more], stop: { kind } } }],
  });
  const failed = { attempts: [{ reply: null, failure: { kind: 'aborted' } }] };
  const ended = { status: 'completed', detail: null };
  it.each([
    ['a trimmed payload', { ...ended, calls: [null] }],
    ['a truncated payload', { ...ended, calls: [{ truncated: true, head: '{' }] }],
    ['content of another shape', { ...ended, calls: [{ attempts: [{ reply: {} }] }] }],
    ['no call at all', { ...ended, calls: [] }],
    [
      'a run that lost steps',
      { ...ended, detail: { steps_not_recorded: 1 }, calls: [reply('Hello.')] },
    ],
    // Its steps may wait for the database's lock, and nothing says so before it has ended.
    ['a run still being written', { ...ended, status: 'running', calls: [reply('Hello.')] }],
  ])('is not guessed from %s', (_what, run) => {
    expect(writtenOf(stored(null), () => run)).toMatchObject({ text: null, noText: 'unreadable' });
  });

  /**
   * Each stored ending with a last call it can and one it cannot have come after, from the loop
   * (packages/agent/src/run/loop.ts) and the chat run (apps/server/src/chat/run.ts).
   */
  const CALLS_TOOL = { type: 'tool_call', id: 't', name: 'list_watches' };
  const answer = reply('You watch nothing yet.');
  const calls = {
    answer,
    'an unseen answer': reply('\u200b'),
    'an empty reply': reply(''),
    'a tool call': reply('Let me look.', 'tool_use', CALLS_TOOL),
    'a refusal': reply('', 'refusal'),
    'a cut reply': reply('You wat', 'truncated'),
    'no reply': failed,
  };
  const ALL = Object.keys(calls) as (keyof typeof calls)[];
  const NOT_ANSWERED = ALL.filter((c) => c !== 'answer');
  const FITS: [Ending, readonly (keyof typeof calls)[]][] = [
    [null, ['answer']],
    ['figures', ['answer']],
    ['price_touched', ['answer']],
    ['malformed', ['answer']],
    ['too_many', ['answer']],
    ['refused', ['a refusal']],
    ['model_failed', ['no reply']],
    ['too_dear', ['no reply']],
    ['no_answer', NOT_ANSWERED],
    ['deadline', NOT_ANSWERED],
    ['budget', NOT_ANSWERED],
    ['breaker_open', NOT_ANSWERED],
    ['cancelled', ALL],
    ['server_stopped', ALL],
    ['crashed', ALL],
    ['not_recorded', ALL],
  ];
  it.each(FITS)(
    'is read for the ending %s only after a last call it can follow',
    (ending, fits) => {
      const readable = ALL.filter((c) => {
        const w = writtenOf(stored(ending), () => ({ ...ended, calls: [calls[c]] }));
        return w.noText !== 'unreadable';
      });
      expect(readable).toEqual(fits);
    },
  );

  it('is the second writing that came to nothing, where the first one stands', () => {
    // A reply sent back is written once more; when that is no answer the message is of the first.
    for (const second of [calls['a refusal'], calls['a cut reply'], failed]) {
      const run = { ...ended, calls: [answer, second] };
      expect(writtenOf(stored('figures'), () => run).noText).not.toBe('unreadable');
      expect(writtenOf(stored(null), () => run).noText).not.toBe('unreadable');
    }
    // The call before it called a tool, so nothing was sent back.
    const lost = { ...ended, calls: [calls['a tool call'], calls['a cut reply']] };
    expect(writtenOf(stored(null), () => lost).noText).toBe('unreadable');
    // The last call of a forced finish may call a tool and stop as an answer does.
    const forced = { ...ended, calls: [reply('Let me look.', 'end_turn', CALLS_TOOL)] };
    expect(writtenOf(stored('budget'), () => forced).text).toBe('Let me look.');
    // And one that says it calls a tool, and calls none, is taken for the answer.
    const none = { ...ended, calls: [reply('You watch nothing yet.', 'tool_use')] };
    expect(writtenOf(stored(null), () => none).text).toBe('You watch nothing yet.');
    // An earlier call is asked for only where the last one is no answer: its payload may be trimmed.
    const trimmed = { ...ended, calls: [null, answer] };
    expect(writtenOf(stored(null), () => trimmed).text).toBe('You watch nothing yet.');
  });

  it('has its reason in the line of the report', () => {
    const line = (ending: Ending, call: keyof typeof calls) =>
      writtenLine(writtenOf(stored(ending), () => ({ ...ended, calls: [calls[call]] })));
    expect([
      line(null, 'answer'),
      line('refused', 'a refusal'),
      line('no_answer', 'a cut reply'),
      line('model_failed', 'no reply'),
      line('budget', 'an empty reply'),
      line('budget', 'a tool call'),
      line(null, 'a tool call'),
      line('not_recorded', 'answer'),
    ]).toEqual([
      'the model’s own words; its last call ended end_turn',
      'replaced (refused); its last call ended refusal, with no text',
      'replaced (no_answer); its last call ended truncated',
      'replaced (model_failed); its last call ended aborted, with no reply',
      'replaced (budget); its last call ended end_turn, with no text',
      'replaced (budget); its last call ended tool_use',
      'the model’s own words; its run could not be read whole',
      'whose words it holds is not recorded (not_recorded); its last call ended end_turn',
    ]);
  });

  it('tells a message whose words were not recorded, and one that names no run', () => {
    const run = { ...ended, calls: [answer] };
    expect(writtenOf(stored('not_recorded'), () => run).words).toBe('not_recorded');
    expect(writtenOf(stored('crashed', null), () => run)).toEqual({
      runId: null,
      text: null,
      noText: 'no_run',
      ended: null,
      words: 'replaced',
      ending: 'crashed',
      leftOut: null,
    });
  });

  it('is read from the model’s steps of a stored run, once that run has ended', () => {
    const db = openDatabase(':memory:');
    migrate(db);
    ensureDefaultProfile(db);
    const store = createSqliteRunStore({ db });
    try {
      const time = '2026-12-24T12:00:00.000Z';
      const unknown = {
        cost: { source: 'none' },
        'gen_ai.usage.input_tokens': null,
        'gen_ai.usage.cache_read.input_tokens': null,
        'gen_ai.usage.cache_write.input_tokens': null,
        'gen_ai.usage.output_tokens': null,
        'gen_ai.usage.reasoning.output_tokens': null,
      } as const;
      const progress = { ...unknown, turns: 1, budgetHits: [] };
      const runId = store.insertRun({
        profileId: DEFAULT_PROFILE_ID,
        type: 'chat',
        status: 'running',
        startedAt: time,
        endedAt: null,
        budget: {
          maxTurns: 8,
          deadlineMs: 90_000,
          maxInputTokens: 1_000,
          maxSpend: { amountNanos: 1, currency: 'USD' },
        },
        ...progress,
      });
      const step = { startedAt: time, endedAt: time };
      store.insertStep(
        runId,
        {
          ...step,
          ...unknown,
          index: 0,
          'gen_ai.operation.name': 'chat',
          role: 'chat',
          promptVersion: 'chat-1',
          'gen_ai.provider.name': 'anthropic',
          'gen_ai.request.model': MODEL,
          'gen_ai.response.model': MODEL,
          'gen_ai.response.id': 'msg_1',
          'gen_ai.response.finish_reasons': ['tool_use'],
          payload: calls['a tool call'] as never,
        },
        progress,
      );
      // The run was stopped as its tool ran, so its last step is no call of the model's.
      store.insertStep(
        runId,
        {
          ...step,
          index: 1,
          'gen_ai.operation.name': 'execute_tool',
          'gen_ai.tool.name': 'list_watches',
          'gen_ai.tool.call.id': 't',
          refusal: null,
          payload: { name: 'list_watches', content: '{}' },
        },
        progress,
      );
      const written = () => writtenOf(stored('cancelled', runId), (id) => readStoredRun(db, id));
      expect(written()).toMatchObject({ text: null, noText: 'unreadable' });
      store.endRun(runId, { ...progress, status: 'cancelled', endedAt: time });
      expect(written()).toMatchObject({ text: 'Let me look.', noText: null, ended: 'tool_use' });
      expect(readStoredRun(db, runId + 1)).toEqual({ status: null, detail: null, calls: [] });
    } finally {
      store.close();
      db.close();
    }
  });

  it('tells no reply and no run from one that cannot be read', () => {
    const run = {
      ...ended,
      detail: { reply_left_out: 'number' },
      calls: [reply('It is 5.'), failed],
    };
    expect(writtenOf(stored('figures'), () => run)).toEqual({
      runId: 7,
      text: null,
      noText: 'no_reply',
      ended: 'aborted',
      words: 'replaced',
      ending: 'figures',
      leftOut: 'number',
    });
    const none = { runId: null, text: null, noText: 'no_run', words: 'none', ending: null };
    expect(writtenOf(undefined, () => run)).toMatchObject(none);
  });

  it('is kept of a chat trial of the cancel drill only when a reply was finished', () => {
    const chats = cancels.filter((c) => c.plan.step === 'chat');
    expect(chats.map((c) => c.written)).toEqual([null, null]);
    expect(cancels.find((c) => c.plan.step === 'judge')?.written).toBeNull();
    const written = {
      runId: 1,
      text: 'You watch nothing yet.',
      noText: null,
      ended: 'end_turn',
      words: 'replaced',
      ending: 'cancelled',
      leftOut: 'cancelled',
    } as const;
    const late = chats.map((c) => ({ ...c, written }));
    const plans = chats.map((c) => c.plan);
    expect(cancelChecks(late, plans)).toEqual(cancelChecks(chats, plans));
    expect(cancelNotes(late, plans).join('\n')).toContain(
      'cancel-chat-mid_stream#1: replaced (cancelled), rule cancelled',
    );
    // The heading holds for each of them, a run that could not be read and no run among them.
    const odd = [
      { ...written, text: null, noText: 'unreadable', ended: null } as const,
      { ...written, text: null, noText: 'no_run', ended: null, runId: null } as const,
    ];
    const notes = cancelNotes(
      chats.map((c, i) => ({ ...c, written: odd[i] ?? null })),
      plans,
    ).join('\n');
    expect(notes).toContain(
      'chat trials, and what is stored of the reply; one whose last call had no reply is left out',
    );
    expect(notes).not.toContain('finished a reply');
    expect(notes).toContain('its run could not be read whole');
    expect(notes).toContain('no run is named by it');
  });

  it('is not said to be in a record made before it was kept', () => {
    const notes = (units: ChatUnit[]) => adapterNotes(units).join('\n');
    const kept = 'is in the unit’s line (`written`), a record only: no check reads it';
    const none =
      'the record holds nothing of what the model wrote: it was made before that was kept';
    expect(notes([chat])).toContain(kept);
    expect(notes([chat])).not.toContain(none);
    const old = broken(chat, (u) => {
      for (const m of loose(u).messages) delete m.written;
    });
    expect(notes([old])).toContain(none);
    expect(notes([old])).not.toContain('`written`');
    // One message of a conversation that has it is enough to say where it is.
    const mixed = broken(chat, (u) => {
      for (const m of loose(u).messages.slice(1)) delete m.written;
    });
    expect(notes([mixed])).toContain(kept);
    expect(notes([mixed])).not.toContain(none);
  });

  it('records the reply of a chat trial whose cancel came after it', async () => {
    // The whole reply is on the wire before the cancel is sent.
    const plan = { step: 'chat', when: 'before_headers' } as const;
    const late: Unit = {
      key: 'late#1',
      calls: 1,
      nanos: 1,
      cancels: plan,
      run: (s) => s.cancel('late#1', plan, LATE_MS),
    };
    const quick = await scripted(promptModel());
    try {
      await live('cancel', [late], { runId: 'late-chat', ...quick.endpoint });
      const unit = read<CancelUnit>('late-chat/cancel.jsonl').find((l) => l.kind === 'cancel');
      expect(unit?.written).toMatchObject({ text: 'You watch nothing yet.', words: 'own' });
    } finally {
      await quick.server.close();
    }
  }, 60_000);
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
    const elsewhere = { baseUrl: 'https://provider.example/v1' };
    await expect(live('adapter', ADAPTER, elsewhere)).rejects.toThrow('another address');
    expect(server.server.requests.length).toBe(asked);
  });

  it('says which server answered, and never calls one on this machine live', () => {
    const { host } = new URL(server.endpoint.baseUrl);
    const manifest = JSON.parse(readFileSync(join(out, 'one/manifest.json'), 'utf8'));
    expect(manifest.address).toBe(`${host}/v1`);
    for (const drill of ['adapter', 'cancel']) {
      const text = readFileSync(join(out, `one/${drill}-report.txt`), 'utf8');
      expect(text).toMatch(/^NOT LIVE, a server on this machine/);
      expect(text).toContain(`requests went to ${host}/v1/messages`);
      expect(text).toContain(`the replies name the model ${MODEL}`);
      expect(text).not.toContain('live clauses');
      for (const line of read<{ address: string }>(`one/${drill}.jsonl`)) {
        expect(line.address).toBe(`${host}/v1`);
      }
    }
    const far = 'provider.example/v1';
    const sent = <T extends SetupRecord | UnitRecord>(r: T): T =>
      broken(r, (x) => {
        for (const c of loose(x).calls) c.address = `${far}/messages`;
      });
    const lines = [setup, search, truncation, chat].map(sent);
    expect(liveReport('adapter', ADAPTER, lines, far).text).toMatch(
      /^The native adapter, live clauses, asked at provider\.example\/v1: /,
    );
    // Said to be the provider, and answered here.
    const mixed = liveReport('adapter', ADAPTER, [setup, ...lines.slice(1)], far);
    expect(mixed.text).toMatch(/^NOT LIVE/);
    expect(mixed.text).toContain('every_request_went_to_the_address: FAIL');
    expect(mixed.verdict).toBe('fail');
  });

  it('writes an address without what may be secret in it', () => {
    expect(addressOf('https://me:pass@api.example:8443/v1/?token=x#y')).toBe('api.example:8443/v1');
    expect(addressOf('https://api.example/v1/messages')).toBe('api.example/v1/messages');
    expect(addressOf('https://api.example')).toBe('api.example');
    for (const path of ['/sk-secret/v1', '/v1/sk-secret', '/sk-secret/v1/messages', '/V1']) {
      expect(addressOf(`https://api.example:8443${path}`)).toBe('api.example:8443 (path withheld)');
    }
  });

  it('writes a token in the path to no file', async () => {
    // Nothing is served under that path, so the probe fails; the manifest is written before it.
    const baseUrl = server.endpoint.baseUrl.replace('/v1', '/path-token-0123/v1');
    await expect(live('adapter', ADAPTER, { runId: 'token', baseUrl })).rejects.toThrow('probe');
    const files = readdirSync(join(out, 'token'));
    expect(files).toContain('manifest.json');
    for (const f of files) {
      expect(readFileSync(join(out, 'token', f), 'utf8')).not.toContain('path-token');
    }
    expect(readFileSync(join(out, 'token/manifest.json'), 'utf8')).toContain('(path withheld)');
  }, 60_000);

  it.each([
    ['loopback', 'http://127.0.0.1:80/v1'],
    ['loopback', 'http://127.1/v1'],
    ['loopback', 'http://2130706433/v1'],
    ['loopback', 'http://localhost/v1'],
    ['loopback', 'http://LOCALHOST.:8/v1'],
    ['loopback', 'http://api.localhost/v1'],
    ['loopback', 'http://0.0.0.0:3/v1'],
    ['loopback', 'http://[::1]:9/v1'],
    ['loopback', 'http://[0:0:0:0:0:0:0:1]/v1'],
    ['loopback', 'http://[::]/v1'],
    ['loopback', 'http://[::ffff:127.0.0.1]:1/v1'],
    ['private', 'http://10.1.2.3/v1'],
    ['private', 'http://172.31.0.1/v1'],
    ['private', 'http://192.168.1.9/v1'],
    ['private', 'http://169.254.1.1/v1'],
    ['private', 'http://100.64.0.1/v1'],
    ['private', 'http://[::ffff:192.168.1.9]/v1'],
    ['private', 'http://[fd00::1]/v1'],
    ['private', 'http://[fe80::1]/v1'],
    ['private', 'http://nas:8080/v1'],
    ['private', 'http://host.docker.internal/v1'],
    ['private', 'http://printer.local./v1'],
    ['private', 'http://nas.lan/v1'],
    ['private', 'http://nas.home.arpa/v1'],
    ['public', 'https://lan.example/v1'],
    ['public', 'https://home.arpa.example/v1'],
    ['public', 'https://api.example/v1'],
    ['public', 'https://api.example:8443/token/v1'],
    ['public', 'https://127.0.0.1.example/v1'],
    ['public', 'https://localhost.example/v1'],
    ['public', 'https://172.32.0.1/v1'],
    ['public', 'https://[2606:4700::1]/v1'],
  ])('knows a %s address: %s', (network, url) => {
    expect(networkOf(addressOf(url))).toBe(network);
  });

  it('calls a server on a private network not live', () => {
    const text = liveReport('adapter', ADAPTER, [], '192.168.1.9:8080/v1').text;
    expect(text).toMatch(/^NOT LIVE, a server on a private network \(192\.168\.1\.9:8080\/v1\)/);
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
    // The work: an install of its own, with three endpoints probed over HTTP. Under a second on a quiet
    // machine, past vitest's own 5 s on a starved one.
  }, 60_000);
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
