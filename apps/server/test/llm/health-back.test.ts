// P2-H4: "is back" is said once a model call has worked, a person's or the job's own probe, never
// because a run found nothing against the endpoint (S§5.7). First the whole path (the harness's
// call, the adapters, the breaker and the job over a scripted server), then sequences of slots
// through the job, its probe and the breaker. The probe itself: health-probe.test.ts.
import { Run } from '@agentic-dasher/agent';
import { NETWORK_PROBE_TIMEOUT_MS } from '@agentic-dasher/core';
import { schema } from '@agentic-dasher/db';
import type { ProbeFetch } from '@agentic-dasher/llm';
import { LLM_ENDPOINT_ROLES } from '@agentic-dasher/shared';
import { asc, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { LLM_HEALTH_REQUEST_MS, llmHealthJob } from '../../src/llm/index.ts';
import { createScheduler } from '../../src/scheduler/index.ts';
import { createSecretBox } from '../../src/secrets/index.ts';
import {
  claude,
  endpoints,
  json,
  localEndpoint,
  OTHER_KEY,
  type Reply,
  type Rig,
  rig,
  rowOf,
  type Seen,
  signal,
  unreachable,
} from './harness.ts';
import {
  ALPHABET,
  context,
  drawn,
  falseBacks,
  type Played,
  playedByRule,
  SHORTER,
  type Slot,
  SlotPlayer,
  saidBy,
  sequences,
  show,
  slots,
  type Word,
} from './health-sequences.ts';

let r: Rig;
afterEach(() => r?.dispose());

const MINUTE = 60_000;
const E = schema.notificationEvent;
/** The model calls the endpoints were sent, a person's and the job's. */
const posts = () => r.fetch.seen.filter((s) => s.method === 'POST').length;
const notices = () =>
  r.db.orm.select().from(E).where(eq(E.kind, 'system')).orderBy(asc(E.id)).all();
const job = (requestMs?: number) =>
  llmHealthJob({
    db: r.db,
    secrets: r.secrets,
    now: r.clock.now,
    fetch: r.fetch,
    ...(requestMs === undefined ? {} : { requestMs }),
  });

/** One model call as a search makes it: the harness's Run, the adapter, the persisted breaker. */
async function modelCall(role: 'planner' | 'judge', service = r.service): Promise<string> {
  const endpoint = service.forRole(role);
  if (endpoint === null) throw new Error('no endpoint');
  const run = new Run({
    type: 'chat',
    budget: {
      maxTurns: 1,
      deadlineMs: 60_000,
      maxInputTokens: 1_000_000,
      maxSpend: { amountNanos: 1_000_000_000, currency: 'USD' },
    },
    clock: {
      now: r.clock.now,
      sleep: (ms, stop) =>
        new Promise((resolve) => {
          const timer = setTimeout(resolve, ms);
          const end = () => {
            clearTimeout(timer);
            resolve();
          };
          if (stop?.aborted) end();
          else stop?.addEventListener('abort', end, { once: true });
        }),
    },
    // One attempt: the breaker hears of a call once, however often it was tried.
    retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1 },
  });
  const result = await run.call({
    endpoint,
    promptVersion: 'judge-1',
    system: [{ text: 'Judge.' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Count to ten.' }] }],
    effort: 'low',
    maxOutputTokens: 16,
  });
  return result.kind;
}

const error = (status: number, type?: string) => () =>
  json({ error: { message: 'x', ...(type === undefined ? {} : { type }) } }, status);
/** Model calls are answered by `reply`, the free request by the working server. */
const onlyCalls =
  (reply: () => Reply) =>
  (q: Seen): Reply =>
    q.method === 'POST' ? reply() : endpoints()(q);

const BROKEN: readonly (readonly [string, (q: Seen) => Reply])[] = [
  ['503 to every request', error(503)],
  ['403 to every request', error(403)],
  ['a model that is gone: the free request 200, calls 404', onlyCalls(error(404))],
  [
    'an empty account: the free request 200, calls 429 insufficient_quota',
    onlyCalls(error(429, 'insufficient_quota')),
  ],
];

describe('an endpoint that never works', () => {
  for (const wire of ['chat_completions', 'anthropic_messages'] as const) {
    for (const [what, route] of BROKEN) {
      it(`is down once and back at the first slot it works at (${wire}, ${what})`, async () => {
        r = rig();
        // The adapters read a deadline on the machine's clock.
        r.clock.t = Date.now();
        const role = wire === 'chat_completions' ? 'planner' : 'judge';
        const input = role === 'planner' ? localEndpoint() : claude();
        const { endpoint } = await r.service.create(input, signal());
        const health = job();
        const start = r.clock.now();
        const words: (string | null)[] = [];
        const probes: number[] = [];
        r.route = route;
        // Four calls before slots 1 and 5, as four searches make them; one more after the repair.
        for (let slot = 1; slot <= 10; slot += 1) {
          if (slot === 9) r.route = endpoints();
          r.clock.t = start + slot * 15 * MINUTE - 2 * MINUTE;
          const calls = slot === 1 || slot === 5 ? 4 : slot === 10 ? 1 : 0;
          for (let i = 0; i < calls; i += 1) {
            expect(await modelCall(role)).toMatch(
              slot === 10 ? /^reply$/ : /^(failed|breaker_open)$/,
            );
          }
          r.clock.t = start + slot * 15 * MINUTE;
          const before = notices().length;
          const sent = posts();
          const detail = await health.handler(context());
          expect(detail).toMatchObject({ down: slot >= 9 ? [] : [endpoint.id] });
          probes.push(posts() - sent);
          const said = notices().slice(before);
          expect(said.length).toBeLessThanOrEqual(1);
          words.push(said[0]?.text ?? null);
        }
        const name = role === 'planner' ? 'Local model' : 'Claude Haiku';
        const quiet = Array.from({ length: 7 }, () => null);
        expect(words).toEqual([
          `The ${role} model "${name}" is down: its last calls failed. Model-assisted steps use rules only while it does not answer.`,
          ...quiet,
          `The ${role} model "${name}" is back.`,
          null,
        ]);
        // None while the breaker is open (slots 1 and 5), and none once it is back.
        expect(probes).toEqual([0, 1, 1, 1, 0, 1, 1, 1, 1, 0]);
      });
    }
  }
});

describe('sequences of slots through the job and the breaker', () => {
  let player: SlotPlayer;
  beforeAll(async () => {
    player = await SlotPlayer.open();
  });
  afterAll(() => player.dispose());

  /**
   * `words` is the notice at each slot, `probes` the slots (from 1) a probe is sent at; `restart` is
   * the slot (from 1) before which the process starts again.
   */
  const CASES: readonly (readonly [
    what: string,
    q: string,
    words: string,
    probes: string,
    restart?: number,
  ])[] = [
    // One outage of each kind: one "down", "back" at the first slot it works at.
    ['works throughout: never a probe', 'W- Ws W- W- Ws W-', '. . . . . .', ''],
    ['refused, no search', 'R- R- W- W-', '. down back .', '3'],
    ['refused, searches first', 'Ru R- R- W- W-', 'down . . back .', '4'],
    ['refused, calls failed too', 'R- R- Ru R- W- W-', '. down . . back .', '5'],
    ['refused, one failed call', 'R- Rf R- W-', '. down . back', '4'],
    ['refused, a server with a shut model list', 'D- R- R- D-', '. . down back', '4'],
    ['refused, a server with a broken model list', 'E- R- R- E- Es', '. . down back .', '4'],
    ['503, one search first', 'So S- S- S- S- W- W-', 'down . . . . back .', '2 3 4 5 6'],
    [
      '503, searches before slots 1 and 5',
      'So S- S- S- So S- W- W- Ws',
      'down . . . . . back . .',
      '2 3 4 6 7',
    ],
    ['503, a person’s call works first', 'So S- Es', 'down . back', '2'],
    ['resets every call, lists its models', 'Mu M- M- Mu M- M-', 'down . . . . .', '2 3 5 6'],
    ['the same, then it works', 'Mu M- M- W- W-', 'down . . back .', '2 3 4'],
    ['a slow model: every call times out', 'Mt M- M- Mt M- M-', 'down . . . . .', '2 3 5 6'],
    [
      'an empty account, one blip of the free request',
      'Mo M- S- M- M- Mo',
      'down . . . . .',
      '2 3 4 5',
    ],
    ['a model that is gone', 'Mo M- Mo M- Ws', 'down . . . back', '2 4'],
    ['a refused model record', 'Go W- W- Ws', 'down back . .', '2'],
    ['a key answered 401, no search', 'K- K- W-', 'down . back', '3'],
    ['a key answered 401, calls answered', 'K- K- Ko K- W- Ws', 'down . . . back .', '5'],
    ['401, then only the model list', 'K- M- M-', 'down . .', '2 3'],
    ['401, then 403', 'K- G- G-', 'down . .', '2 3'],
    // Which slots get no probe.
    ['the breaker open at every slot', 'So So So W- W-', 'down . . back .', '4'],
    ['the breaker open while it works', 'Ru Wu W- W-', 'down . back .', '3'],
    ['429 for an hour after a refused outage', 'R- R- L- L- L- L- W-', '. down . . . . back', '7'],
    ['calls failed at a run that could not reach it', 'K- Rh Es', 'down . back', ''],
    // Several outages: the second "back" of a day is said once it has stood for an hour.
    [
      'internet off, a real outage later',
      'X- Wu W- W- W- R- R- W- W- W- W- W-',
      '. down back . . . down . . . . back',
      '3 8',
    ],
    ['a server that restarts between two slots', 'W- Wu W- W- W-', '. down back . .', '3'],
    ['a server that starts in stages', 'Ru R- S- S- W- W-', 'down . . . back .', '3 4 5'],
    [
      'a second outage after a recovery',
      'So Ws Wu W- W- W- W- W- W-',
      'down back down . . . . back .',
      '4',
    ],
    [
      'an outage while a "back" waits',
      'So Ws Wu W- Wu W- W- W-',
      'down back down . . . . .',
      '4 6',
    ],
    [
      'a slot that cannot reach it when a "back" is due',
      'So Ws Wu W- W- W- W- R- W-',
      'down back down . . . . . back',
      '4',
    ],
    [
      'no connection, a call worked, then calls answered',
      'Wu Ws Mo M- M- M-',
      'down back down . . .',
      '4 5 6',
    ],
    ['a call that worked, then one that failed', 'So Sx S-', 'down . .', '2 3'],
    ['a call worked before the outage was found', 'Rh Rq E-', '. down back', '3'],
    // A call that worked is a sign until the next run that finds something: not for the runs after it.
    ['a call worked, then the key is refused, then only the list', 'So Kq S-', 'down . .', '3'],
    ['the same, then it works', 'So Kq W-', 'down . back', '3'],
    ['the same, refused many times', 'So Kq K- K- K- K- M- M-', 'down . . . . . . .', '7 8'],
    ['a call worked, then one run cannot reach it', 'So Rq S-', 'down . .', '3'],
    ['a call worked, then no run can', 'So Rq R- R- S-', 'down . . . .', '5'],
    ['a call worked, calls failed behind a 401, one works', 'So Kq Kh Es', 'down . . back', ''],
    // A restart in the middle: what it was held to be, what was told and the call that worked are kept.
    ['refused, a restart', 'R- R- R- W- W-', '. down . back .', '4', 3],
    ['refused, a restart at the first good slot', 'R- R- W- W-', '. down back .', '3', 3],
    ['503, a restart', 'So S- S- W- Ws', 'down . . back .', '2 3 4', 3],
    ['503, a restart, a person’s call works', 'So S- Es', 'down . back', '2', 3],
    [
      'a restart while a "back" waits',
      'So Ws Wu W- W- W- W- W-',
      'down back down . . . . back',
      '4',
      6,
    ],
    ['resets every call, a restart', 'Mu M- M- Mu M- M-', 'down . . . . .', '2 3 5 6', 3],
    ['a slow model, a restart', 'Mt M- M- Mt M- M-', 'down . . . . .', '2 3 5 6', 3],
    ['401, then only the model list, a restart', 'K- M- M-', 'down . .', '2 3', 2],
    ['the breaker open, a restart', 'So So W- W-', 'down . back .', '3', 2],
    ['works throughout, a restart', 'W- Ws W- W-', '. . . .', '', 3],
    // Never told.
    ['503 with no search', 'S- S- S- S- W- W-', '. . . . . .', ''],
    ['429 for an hour', 'L- L- L- L- W-', '. . . . .', ''],
    // The known limits S§5.7 states: said here so that a change of one is seen.
    [
      'limit: a false "back", a call worked just before it failed again',
      'So Sq S-',
      'down back .',
      '',
    ],
    ['limit: the same, the run between skipped', 'So Xq S-', 'down . back', ''],
    ['limit: a false "back", the probe answered alone', 'K- P- P- Po', 'down back . down', '2'],
    ['limit: too slow for the probe, a person’s call works', 'So Z- Zs Z-', 'down . back .', '2'],
    [
      'too slow, and no run saw calls fail: a person’s call works',
      'K- Z- Zs Zs',
      'down . back .',
      '2',
    ],
    ['limit: calls that failed long before the slot', 'Sh S- Sh S-', '. . . .', ''],
    [
      'limit: down while it works, calls failed just before the slot',
      'Du D- D-',
      'down back .',
      '2',
    ],
  ];
  for (const [what, q, words, probes, restart] of CASES) {
    it(`${what}: ${q}`, async () => {
      const expected: Played = {
        words: words.split(' ').map((w) => (w === '.' ? null : (w as Word))),
        probes: probes === '' ? [] : probes.split(' ').map(Number),
      };
      const at = restart === undefined ? null : restart - 1;
      expect(await player.play(slots(q), at)).toEqual(expected);
      expect(playedByRule(slots(q), at)).toEqual(expected);
    });
  }

  for (const restartAt of [null, 1, 3]) {
    const when = restartAt === null ? 'no restart' : `a restart before slot ${restartAt + 1}`;
    it(`agree with the rule on pairs of slots and 6,000 longer sequences, ${when}`, async () => {
      expect([ALPHABET.length, SHORTER.length]).toEqual([120, 72]);
      const differs: string[] = [];
      const unnamed: string[] = [];
      const limits = { call: 0, probe: 0 };
      const compare = async (q: readonly Slot[]) => {
        const played = await player.play(q, restartAt);
        const [said, ruled] = [played, playedByRule(q, restartAt)].map((p) => JSON.stringify(p));
        if (said !== ruled) differs.push(show(q));
        for (const { limit } of falseBacks(q, played)) {
          if (limit === null) unnamed.push(show(q));
          else limits[limit] += 1;
        }
      };
      // In a pair the restart before slot 4 does not come.
      if (restartAt !== 3) for (const q of sequences(2, SHORTER)) await compare(q);
      const longer = [...drawn(6000, 6, 115 + (restartAt ?? 0))];
      expect(new Set(longer.map(show)).size).toBe(6000);
      for (const q of longer) await compare(q);
      expect(differs).toEqual([]);
      // Every "back" of an endpoint whose calls fail is one of the two that S§5.7 states.
      expect(unnamed).toEqual([]);
      expect(Math.min(limits.call, limits.probe)).toBeGreaterThan(0);
    }, 240_000);
  }
});

describe('outages through the scheduler and its network gate', () => {
  const at = (hhmm: string) => Date.parse(`2026-12-22T${hhmm}:00.000Z`);
  const between = (from: string, to: string) => Date.now() >= at(from) && Date.now() < at(to);
  const until = (hhmm: string) => vi.advanceTimersByTimeAsync(at(hhmm) - Date.now());
  const told = () =>
    notices().map((n) => `${n.createdAt.slice(11, 16)} ${saidBy(n.key).split(' ')[0]}`);

  async function live(input: object, dns: () => boolean, run: () => Promise<void>) {
    r = rig();
    await r.service.create(input, signal());
    vi.useFakeTimers({ now: at('12:05'), toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { db, secrets, fetch } = r;
    const scheduler = createScheduler({ db, probe: async () => dns() });
    scheduler.register(llmHealthJob({ db, secrets, now: Date.now, fetch }));
    try {
      scheduler.start();
      await run();
    } finally {
      const stopping = scheduler.stop();
      await vi.advanceTimersByTimeAsync(10_000);
      await stopping;
      vi.useRealTimers();
    }
  }
  const failingCall = async (hhmm: string, role: 'planner' | 'judge') => {
    await until(hhmm);
    r.clock.t = Date.now();
    expect(await modelCall(role)).toBe('failed');
  };

  it('ten minutes without internet, then a real outage: each is told, and each end, the second after an hour', async () => {
    const offline = () => between('12:10', '12:20');
    await live(
      claude(),
      () => !offline(),
      async () => {
        r.route = (q) => (offline() || between('13:40', '14:20') ? unreachable() : endpoints()(q));
        for (const t of ['12:17', '12:18', '12:19']) await failingCall(t, 'judge');
        await until('15:50');
      },
    );
    expect(told()).toEqual(['12:20 down', '12:30 up', '14:00 down', '15:30 up']);
  });

  it('a local server that restarts in two minutes', async () => {
    await live(
      localEndpoint(),
      () => true,
      async () => {
        r.route = (q) => (between('12:12', '12:15') ? unreachable() : endpoints()(q));
        for (const t of ['12:12', '12:13', '12:14']) await failingCall(t, 'planner');
        await until('13:20');
      },
    );
    expect(told()).toEqual(['12:15 down', '12:30 up']);
  });

  it('the clock set back five hours in an outage: probed at the next slot but one, and told back', async () => {
    let works = false;
    const probes = () =>
      r.db.orm
        .select()
        .from(schema.run)
        .all()
        .map((x) => x.startedAt.slice(11, 16));
    await live(
      claude(),
      () => true,
      async () => {
        r.route = (q) => (works ? endpoints()(q) : onlyCalls(error(503))(q));
        for (const t of ['12:12', '12:13', '12:14']) await failingCall(t, 'judge');
        await until('12:50');
        expect([told(), probes()]).toEqual([['12:15 down'], ['12:30', '12:45']]);
        vi.setSystemTime(at('07:50'));
        await until('08:20');
        // At 08:00 the breaker's old window is cut to 300 s from then.
        expect(probes()).toEqual(['12:30', '12:45', '08:15']);
        works = true;
        await until('08:50');
      },
    );
    expect(told()).toEqual(['12:15 down', '08:30 up']);
    expect(probes()).toHaveLength(4);
  });
});

describe('what the free request is answered at a slot after "down"', () => {
  const html: Reply = {
    headers: { 'content-type': 'text/html' },
    chunks: ['<html>starting</html>'],
  };
  /** Whether a probe follows: the server was reached, and said neither 401 nor 429. */
  const ANSWERS: readonly (readonly [string, () => Reply, boolean])[] = [
    ['400', error(400), true],
    ['402', error(402), true],
    ['403', error(403), true],
    ['404', error(404), true],
    ['408', error(408), true],
    ['499', error(499), true],
    ['500', error(500), true],
    ['503', error(503), true],
    ['301', () => ({ status: 301, headers: { location: 'http://127.0.0.1/' } }), true],
    ['200 with a page of HTML', () => html, true],
    ['401', error(401), false],
    ['429', error(429), false],
    ['429 insufficient_quota', error(429, 'insufficient_quota'), false],
    ['no answer', unreachable, false],
  ];
  for (const wire of ['chat_completions', 'anthropic_messages'] as const) {
    it(`never says "back" by itself: a model call does (${wire})`, async () => {
      r = rig();
      const role = wire === 'chat_completions' ? 'planner' : 'judge';
      await r.service.create(role === 'planner' ? localEndpoint() : claude(), signal());
      const health = job();
      for (const [what, answer, asks] of ANSWERS) {
        for (const works of [false, true]) {
          // A day later: the "back" of the outage before holds no other.
          r.clock.advance(25 * 60 * MINUTE);
          r.route = unreachable;
          await health.handler(context());
          await health.handler(context());
          const before = notices().length;
          expect(notices().at(-1)?.text, what).toMatch(/is down/);
          r.route = (q) => (q.method === 'GET' ? answer() : works ? endpoints()(q) : error(503)());
          const sent = posts();
          await health.handler(context());
          expect(posts() - sent, what).toBe(asks ? 1 : 0);
          expect(notices().slice(before), what).toHaveLength(asks && works ? 1 : 0);
          r.route = endpoints();
          await health.handler(context());
          expect(notices().at(-1)?.text, what).toMatch(/is back\.$/);
          expect(notices(), what).toHaveLength(before + 1);
        }
      }
    });
  }
});

it('a model list cut short is an answer: the endpoint is not taken as unreachable', async () => {
  r = rig();
  await r.service.create(localEndpoint(), signal());
  const { db, secrets, clock } = r;
  const fetch: ProbeFetch = async () => {
    const body = new ReadableStream<Uint8Array>({
      pull: (c) => c.error(new TypeError('terminated')),
    });
    return new Response(body, { headers: { 'content-type': 'application/json' } });
  };
  const health = llmHealthJob({ db, secrets, now: clock.now, fetch });
  for (let i = 0; i < 3; i += 1) await health.handler(context());
  expect(notices()).toEqual([]);
  expect(r.db.orm.select().from(schema.run).all()).toEqual([]);
});

describe('endpoints on one server', () => {
  it('share the notices of an outage, and what one has shown is no sign for another', async () => {
    r = rig();
    const breakers = [];
    for (const role of ['judge', 'planner', 'chat'] as const) {
      const over = { role, name: role, ...(role === 'chat' ? { model: 'gone' } : {}) };
      await r.service.create(localEndpoint(over), signal());
      breakers.push(r.service.forRole(role)?.breaker);
    }
    for (let i = 0; i < 3; i += 1) {
      for (const breaker of breakers) await breaker?.recordFailure('server_error');
    }
    r.route = (q) =>
      q.method === 'POST' && q.body.model === 'gone' ? error(404)() : endpoints()(q);
    const health = job();
    const slot = async () => {
      const before = notices().length;
      const sent = posts();
      await health.handler(context());
      r.clock.advance(15 * MINUTE);
      const said = notices()
        .slice(before)
        .map((n) => n.text);
      return [...said, `probes ${posts() - sent}`];
    };
    expect(await slot()).toEqual([
      'The judge model "judge", the planner model "planner" and the chat model "chat" are down: their last calls failed. Model-assisted steps use rules only while they do not answer.',
      'probes 0',
    ]);
    // Two are back beside one that is not: told once that has stood for an hour.
    expect(await slot()).toEqual(['probes 3']);
    for (let i = 0; i < 3; i += 1) expect(await slot()).toEqual(['probes 1']);
    expect(await slot()).toEqual([
      'The judge model "judge" and the planner model "planner" are back. Still down: the chat model "chat" (its last calls failed).',
      'probes 1',
    ]);
    await breakers[2]?.recordSuccess();
    // The day's second "back": it waits an hour too.
    for (let i = 0; i < 4; i += 1) expect(await slot()).toEqual(['probes 0']);
    expect(await slot()).toEqual(['The chat model "chat" is back.', 'probes 0']);
    expect(await slot()).toEqual(['probes 0']);
  });
});

describe('a key', () => {
  it('that does not decrypt behind an open breaker: the notice says the calls failed', async () => {
    r = rig();
    await r.service.create(localEndpoint(), signal());
    const breaker = r.service.forRole('planner')?.breaker;
    for (let i = 0; i < 3; i += 1) await breaker?.recordFailure('auth');
    const { db, clock, fetch } = r;
    const other = createSecretBox(Buffer.alloc(32, 3));
    await llmHealthJob({ db, secrets: other, now: clock.now, fetch }).handler(context());
    expect(notices().map((n) => n.text)).toEqual([expect.stringMatching(/its last calls failed/)]);
  });

  it('that cannot be read gets no probe; read again, one that works ends the outage', async () => {
    r = rig();
    await r.service.create(claude(), signal());
    const { db, clock, fetch } = r;
    const other = createSecretBox(Buffer.alloc(32, 3));
    const before = r.fetch.seen.length;
    const unread = llmHealthJob({ db, secrets: other, now: clock.now, fetch });
    for (let i = 0; i < 3; i += 1) await unread.handler(context());
    expect(notices().map((n) => n.text)).toEqual([expect.stringMatching(/cannot be decrypted/)]);
    expect(r.fetch.seen).toHaveLength(before);
    await job().handler(context());
    expect(r.fetch.seen.slice(before).map((s) => s.method)).toEqual(['GET', 'POST']);
    expect(notices()).toHaveLength(2);
    expect(notices()[1]?.text).toMatch(/is back\.$/);
  });

  it('entered anew after calls had failed is back at the next slot: the call on its save worked', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const health = job();
    r.route = endpoints({ key: OTHER_KEY });
    const breaker = r.service.forRole('planner')?.breaker;
    for (let i = 0; i < 3; i += 1) await breaker?.recordFailure('auth');
    await health.handler(context());
    r.clock.advance(15 * MINUTE);
    await health.handler(context());
    expect(notices()).toHaveLength(1);
    expect((await r.service.update(endpoint.id, { key: OTHER_KEY }, signal())).applied).toBe(true);
    const sent = posts();
    await health.handler(context());
    expect(posts() - sent).toBe(0);
    expect(notices()).toHaveLength(2);
    expect(notices()[1]?.text).toMatch(/is back\.$/);
  });
});

describe('a run with several endpoints', () => {
  /** An endpoint for every role, each of which hangs once it is on. */
  async function everyRoleHangs(): Promise<void> {
    r = rig();
    for (const role of LLM_ENDPOINT_ROLES) {
      await r.service.create(localEndpoint({ role, name: role }), signal());
    }
    r.route = () => ({ hang: true });
  }

  it('asks them all at once, and names them in one notice in a fixed order', async () => {
    await everyRoleHangs();
    const health = job(200);
    await health.handler(context());
    const before = r.fetch.seen.length;
    const running = health.handler(context());
    // Every request is out before the first has ended.
    await vi.waitFor(() =>
      expect(r.fetch.seen.slice(before)).toHaveLength(LLM_ENDPOINT_ROLES.length),
    );
    expect(notices()).toHaveLength(0);
    expect(await running).toMatchObject({ notices: 1 });
    expect(r.fetch.seen.slice(before).map((s) => `${s.method} ${s.path}`)).toEqual(
      LLM_ENDPOINT_ROLES.map(() => 'GET /v1/models'),
    );
    const [notice, ...others] = notices();
    expect(others).toEqual([]);
    const named = [...(notice?.text ?? '').matchAll(/the (\w+) model/gi)].map((m) => m[1]);
    expect(named).toEqual([...LLM_ENDPOINT_ROLES]);
    expect(notice?.text).toMatch(/ are down: they cannot be reached\. /);
  });

  for (const dns of ['at once', 'at its last probe'] as const) {
    it(`fits the run’s deadline with every one hanging and DNS answering ${dns}`, async () => {
      await everyRoleHangs();
      vi.useFakeTimers({
        now: Date.parse('2026-12-22T12:01:00.000Z'),
        toFake: ['setTimeout', 'clearTimeout', 'Date'],
      });
      let probes = 0;
      const scheduler = createScheduler({
        db: r.db,
        // Of each run's six probes, five never answer and the last does just inside its own limit.
        probe: () => {
          probes += 1;
          if (dns === 'at once') return Promise.resolve(true);
          return new Promise((resolve) => {
            if (probes % 6 === 0) setTimeout(() => resolve(true), NETWORK_PROBE_TIMEOUT_MS - 1);
          });
        },
      });
      const health = llmHealthJob({
        db: r.db,
        secrets: r.secrets,
        now: Date.now,
        fetch: (_input, init) =>
          new Promise((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      });
      scheduler.register(health);
      try {
        scheduler.start();
        // The run at the start misses each once; the slot's run, at 12:15, tells them down.
        await vi.advanceTimersByTimeAsync(17 * MINUTE);
        const runs = r.db.orm.select().from(schema.jobRun).orderBy(asc(schema.jobRun.id)).all();
        // The gate's delays (68 s) and its six probes, then one request's limit for them all.
        const took =
          dns === 'at once' ? LLM_HEALTH_REQUEST_MS : 68_000 + 29_999 + LLM_HEALTH_REQUEST_MS;
        expect(
          runs.map((x) => [x.status, Date.parse(x.endedAt ?? '') - Date.parse(x.startedAt)]),
        ).toEqual([
          ['completed', took],
          ['completed', took],
        ]);
        expect(took).toBeLessThan(health.deadlineMs);
        expect(notices().map((n) => saidBy(n.key))).toEqual([
          `down ${LLM_ENDPOINT_ROLES.map((_, i) => i + 1).join()}`,
        ]);
      } finally {
        const stopping = scheduler.stop();
        await vi.advanceTimersByTimeAsync(10_000);
        await stopping;
        vi.useRealTimers();
      }
    });
  }

  for (const how of ['switched off', 'deleted', 'moved to another model'] as const) {
    it(`records nothing for one ${how} while it was asked`, async () => {
      r = rig();
      const { endpoint } = await r.service.create(localEndpoint(), signal());
      await r.service.create(localEndpoint({ role: 'judge', name: 'Other' }), signal());
      let asked = 0;
      r.route = () => {
        asked += 1;
        if (asked === 1) {
          if (how === 'switched off') r.service.disable(endpoint.id);
          else if (how === 'deleted') r.service.remove(endpoint.id);
          else {
            const T = schema.llmEndpoint;
            r.db.orm.update(T).set({ modelId: 'other' }).where(eq(T.id, endpoint.id)).run();
          }
        }
        return error(401)();
      };
      const detail = await job().handler(context());
      expect(notices().map((n) => n.text)).toEqual([expect.stringMatching(/^The judge model/)]);
      expect(detail).toMatchObject({ notices: 1 });
      expect((detail as { down: number[] }).down).not.toContain(endpoint.id);
    });
  }

  it('reads each breaker as the run begins, however long another endpoint takes', async () => {
    r = rig();
    await r.service.create(localEndpoint(), signal());
    await r.service.create(localEndpoint({ role: 'judge', name: 'Slow' }), signal());
    const breaker = r.service.forRole('planner')?.breaker;
    for (let i = 0; i < 3; i += 1) await breaker?.recordFailure('server_error');
    r.route = (q) => {
      r.clock.advance(5 * MINUTE);
      return endpoints()(q);
    };
    await job().handler(context());
    expect(notices().map((n) => n.text)).toEqual([
      expect.stringMatching(/^The planner model .* its last calls failed/),
    ]);
  });

  it('that is cut keeps the verdicts it had reached, and gives none of the one still out', async () => {
    await everyRoleHangs();
    const health = job(100);
    // Each is missed once: one more such run, and it is told down.
    await health.handler(context());
    // All but one have refused the key by the time the last is cut.
    let asked = 0;
    r.route = () => {
      asked += 1;
      return asked < LLM_ENDPOINT_ROLES.length ? error(401)() : { hang: true };
    };
    const told = LLM_ENDPOINT_ROLES.slice(0, -1);
    const stop = new AbortController();
    const running = health.handler(context({ signal: stop.signal }));
    setTimeout(() => stop.abort(), 30);
    expect(await running).toMatchObject({ checked: told.length, notices: 1 });
    const text = notices()[0]?.text ?? '';
    expect([...text.matchAll(/the (\w+) model/gi)].map((m) => m[1])).toEqual(told);
    expect(text).toMatch(/ are down: they refused the stored key\. /);
  });

  /** Never answers and ignores its signal: no headers, or a body that never comes. */
  const DEAF = {
    headers: () => new Promise<Response>(() => {}),
    body: async () => {
      const never = () => new Promise<void>(() => {});
      return new Response(new ReadableStream({ pull: never, cancel: never }), {
        headers: { 'content-type': 'application/json' },
      });
    },
  };
  for (const wire of ['chat_completions', 'anthropic_messages'] as const) {
    for (const request of ['GET', 'POST'] as const) {
      for (const at of ['headers', 'body'] as const) {
        const what = `${request === 'GET' ? 'the free request' : 'the probe'}, ${wire}, ${at}`;
        it(`that is cut ends at once, though a transport ignores its signal: ${what}`, async () => {
          r = rig();
          const [deaf, other] =
            wire === 'chat_completions' ? [localEndpoint(), claude()] : [claude(), localEndpoint()];
          await r.service.create(deaf, signal());
          const { db, secrets, clock } = r;
          // A probe is sent only after a "down".
          r.route = error(401);
          if (request === 'POST') await job().handler(context());
          const before = notices().length;
          r.route = endpoints();
          const { endpoint } = await r.service.create(other, signal());
          const host = new URL(rowOf(db, endpoint.id)?.baseUrl ?? '').host;
          let held = 0;
          const fetch: ProbeFetch = async (input, init) => {
            if (new URL(String(input)).host === host) return new Response('{}', { status: 401 });
            if ((init?.method ?? 'GET') !== request) return r.fetch(input, init);
            held += 1;
            return DEAF[at]();
          };
          const stop = new AbortController();
          let ended = false;
          const running = llmHealthJob({ db, secrets, now: clock.now, fetch })
            .handler(context({ signal: stop.signal }))
            .finally(() => {
              ended = true;
            });
          await vi.waitFor(() => expect(held).toBe(1));
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect([ended, notices().length]).toEqual([false, before]);
          stop.abort();
          await new Promise((resolve) => setImmediate(resolve));
          // One turn of the event loop later it is over, with the word of the one that had answered.
          expect(ended).toBe(true);
          expect(await running).toMatchObject({ checked: 1, notices: 1, down: [endpoint.id] });
          expect(
            notices()
              .slice(before)
              .map((n) => saidBy(n.key)),
          ).toEqual(['down 2']);
          const probes = db.orm.select().from(schema.run).all();
          expect(probes.map((x) => x.status)).toEqual(request === 'POST' ? ['cancelled'] : []);
        });
      }
    }
  }
});

describe('a clock set back while the breaker is open', () => {
  for (const hours of [1, 24]) {
    it(`by ${hours} h: the window counts as 300 s, and "back" comes at the next slot but one`, async () => {
      r = rig();
      const { endpoint } = await r.service.create(localEndpoint(), signal());
      const health = job();
      const breaker = r.service.forRole('planner')?.breaker;
      for (let i = 0; i < 3; i += 1) await breaker?.recordFailure('server_error');
      await health.handler(context());
      expect(notices()).toHaveLength(1);
      r.clock.advance(15 * MINUTE - hours * 60 * MINUTE);
      const sent = posts();
      await health.handler(context());
      expect([notices().length, posts() - sent]).toEqual([1, 0]);
      const until = Date.parse(rowOf(r.db, endpoint.id)?.breakerOpenUntil ?? '');
      expect(until - r.clock.now()).toBe(300_000);
      r.clock.advance(15 * MINUTE);
      await health.handler(context());
      expect(posts() - sent).toBe(1);
      expect(notices()).toHaveLength(2);
      expect(notices()[1]?.text).toMatch(/is back\.$/);
    });
  }

  it('is read without taking the trial call: a person’s call after the window is let through', async () => {
    r = rig();
    await r.service.create(localEndpoint(), signal());
    const breaker = r.service.forRole('planner')?.breaker;
    for (let i = 0; i < 3; i += 1) await breaker?.recordFailure('server_error');
    r.clock.advance(15 * MINUTE);
    r.route = error(503);
    await job().handler(context());
    expect(await breaker?.isOpen()).toBe(false);
    expect(await breaker?.isOpen()).toBe(true);
  });
});

it('an endpoint switched off while it is down is asked nothing, and is back once it is on', async () => {
  r = rig();
  const { endpoint } = await r.service.create(localEndpoint(), signal());
  const health = job();
  const breaker = r.service.forRole('planner')?.breaker;
  for (let i = 0; i < 3; i += 1) await breaker?.recordFailure('server_error');
  const slot = async () => {
    const before = r.fetch.seen.length;
    await health.handler(context());
    r.clock.advance(15 * MINUTE);
    return [notices().length, ...r.fetch.seen.slice(before).map((s) => s.method)];
  };
  expect(await slot()).toEqual([1]);
  r.service.disable(endpoint.id);
  expect(await slot()).toEqual([1]);
  r.service.enable(endpoint.id, {});
  expect(await slot()).toEqual([2, 'GET', 'POST']);
  expect(notices().at(-1)?.text).toMatch(/is back\.$/);
  expect(await slot()).toEqual([2, 'GET']);
});

it('an endpoint switched off during its outage and on again: a call that worked before is no sign', async () => {
  r = rig();
  const { endpoint } = await r.service.create(localEndpoint(), signal());
  const health = job();
  const breaker = r.service.forRole('planner')?.breaker;
  for (let i = 0; i < 3; i += 1) await breaker?.recordFailure('server_error');
  const slot = async () => {
    await health.handler(context());
    r.clock.advance(15 * MINUTE);
  };
  await slot();
  await breaker?.recordSuccess();
  // Its record and last probe stay: only the switch is turned, so nothing resets what is held.
  const T = schema.llmEndpoint;
  const turn = (disabledAt: string | null) =>
    r.db.orm.update(T).set({ disabledAt }).where(eq(T.id, endpoint.id)).run();
  turn(new Date(r.clock.now()).toISOString());
  await slot();
  turn(null);
  r.route = onlyCalls(error(503));
  const sent = posts();
  await slot();
  expect(posts() - sent).toBe(1);
  expect(notices().map((n) => saidBy(n.key))).toEqual([`down ${endpoint.id}`]);
});
