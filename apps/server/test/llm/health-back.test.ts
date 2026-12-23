// P2-H4: "is back" is said on evidence that the endpoint works again, never because a run found
// nothing against it (S§5.7). First the whole path (the harness's call, the adapters, the breaker
// and the job over a scripted server), then sequences of slots through the job and the breaker.
import { Run } from '@agentic-dasher/agent';
import { NETWORK_PROBE_TIMEOUT_MS } from '@agentic-dasher/core';
import { schema } from '@agentic-dasher/db';
import type { ProbeFetch } from '@agentic-dasher/llm';
import { LLM_ENDPOINT_ROLES } from '@agentic-dasher/shared';
import { asc, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createLlmService,
  LLM_HEALTH_REQUEST_MS,
  llmHealthJob,
  noConnectionFailures,
} from '../../src/llm/index.ts';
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
  type Seen,
  signal,
  unreachable,
} from './harness.ts';
import {
  ALPHABET,
  context,
  type Slot,
  SlotPlayer,
  sequences,
  show,
  slots,
  type Word,
  wordsByRule,
} from './health-sequences.ts';

let r: Rig;
afterEach(() => r?.dispose());

const MINUTE = 60_000;
const E = schema.notificationEvent;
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
      it(`is down once and back once it works (${wire}, ${what})`, async () => {
        r = rig();
        // The adapters read a deadline on the machine's clock.
        r.clock.t = Date.now();
        const role = wire === 'chat_completions' ? 'planner' : 'judge';
        const input = role === 'planner' ? localEndpoint() : claude();
        const { endpoint } = await r.service.create(input, signal());
        const health = job();
        const start = r.clock.now();
        const words: (string | null)[] = [];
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
          const detail = await health.handler(context());
          expect(detail).toMatchObject({ down: slot === 10 ? [] : [endpoint.id] });
          const said = notices().slice(before);
          expect(said.length).toBeLessThanOrEqual(1);
          words.push(said[0]?.text ?? null);
        }
        const name = role === 'planner' ? 'Local model' : 'Claude Haiku';
        const quiet = Array.from({ length: 8 }, () => null);
        expect(words).toEqual([
          `The ${role} model "${name}" is down: its last calls failed. Model-assisted steps use rules only until it is back.`,
          ...quiet,
          `The ${role} model "${name}" is back.`,
        ]);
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

  /** `restart` is the slot (from 1) before which the process starts again. */
  const CASES: readonly (readonly [what: string, q: string, words: string, restart?: number])[] = [
    // Calls that made no connection: two good runs answer them.
    [
      'internet off, a real outage later',
      'X- Wu W- W- W- R- R- W- W-',
      '. down . back . . down . back',
    ],
    ['a server that restarts between two slots', 'W- Wu W- W- W-', '. down . back .'],
    [
      'the same, the app restarted: how they failed is forgotten',
      'Wu W- W- Ws',
      'down . . back',
      2,
    ],
    ['the same, restarted after the first good run', 'Wu W- W- Ws', 'down . . back', 3],
    ['refused, calls failed too', 'R- R- Ru R- W- W-', '. down . . . back'],
    ['the breaker open at the first good run', 'Ru Wu W- W-', 'down . . back'],
    ['one good run, a miss, one good run', 'Wu W- R- W- W-', 'down . . . back'],
    ['one good run, a 503, one good run', 'Wu W- S- W- W-', 'down . . . back'],
    ['a server that starts in stages', 'Ru R- S- S- W- W-', 'down . . . . back'],
    ['no connection, then an answer: only a call ends it', 'Wu Wh W- W- Ws', 'down . . . back'],
    ['an answer, then no connection: only a call ends it', 'So Su W- W- Ws', 'down . . . back'],
    // Calls that were answered, or timed out: only a call that works ends it.
    ['503, searches before slots 1 and 5', 'So S- S- S- So S- W- W- Ws', 'down . . . . . . . back'],
    ['503, recovered, nobody searches: still down', 'So S- S- W- W- W-', 'down . . . . .'],
    ['the same, the app restarted', 'So S- S- W- Ws', 'down . . . back', 3],
    ['a slow model: every call times out', 'Mt M- M- Mt M- M-', 'down . . . . .'],
    ['the same, the app restarted', 'Mt M- M- Mt M- M-', 'down . . . . .', 3],
    ['an empty account, one blip of the free request', 'Mo M- S- M- M- Mo', 'down . . . . .'],
    ['the same, the app restarted at the blip', 'Mo M- S- M- M- Mo', 'down . . . . .', 3],
    ['a model that is gone', 'Mo M- Mo M- Ws', 'down . . . back'],
    ['a refused model record, calls answered: waits for one', 'Go W- W- Ws', 'down . . back'],
    ['a key answered 401, calls answered: waits for one', 'K- K- Ko K- W- Ws', 'down . . . . back'],
    ['a call that worked, though the free request fails', 'So S- Es', 'down . back'],
    ['calls failed at a run that could not reach it', 'K- Rh Es', 'down . back'],
    ['a call that worked, then one that failed', 'So Sx S-', 'down . .'],
    ['calls that failed and worked before the outage was found', 'Rh Rq E-', '. down .'],
    [
      'no connection, a call worked, then calls answered',
      'Wu Ws Mo M- M- M-',
      'down back down . . .',
    ],
    ['a second outage after a recovery', 'So Ws Wu W- W-', 'down back down . back'],
    // Fewer than three failed calls: the free request says it.
    ['refused, no search', 'R- R- W-', '. down back'],
    ['refused, a server with a shut model list', 'D- R- R- D-', '. . down back'],
    ['refused, one failed call', 'R- Rf R- W-', '. down . back'],
    ['a key answered 401, no search', 'K- K- W-', 'down . back'],
    ['a restart, then 503', 'R- R- S- S- W-', '. down . . back', 3],
    ['429 for an hour after a refused outage', 'R- R- L- L- L- L- W-', '. down . . . . back'],
    // Never told.
    ['503 with no search', 'S- S- S- S- W- W-', '. . . . . .'],
    ['429 for an hour', 'L- L- L- L- W-', '. . . . .'],
    // The known limits S§5.7 states: said here so that a change of one is seen.
    ['limit: no connection, then calls still fail', 'Wu M- M- Mu', 'down . back down'],
    ['limit: the free request recovers, no call made', 'R- R- M-', '. down back'],
    ['limit: 401, then 403', 'K- G-', 'down back'],
    ['limit: a call worked just before it failed again', 'So Sq S-', 'down back .'],
    ['limit: no model list, short outage', 'Du D- D- Ds', 'down . . back'],
    ['limit: a later outage while "back" waits', 'So W- W- R- R- W- Ws', 'down . . . . . back'],
    ['limit: a broken model list, no failed calls', 'E- R- R- E- Es R- R-', '. . down . . . .'],
    ['limit: the same, one failed call and one that worked', 'E- R- R- Ef Es', '. . down . .'],
    ['limit: calls that failed long before the slot', 'Sh S- Sh S-', '. . . .'],
  ];
  for (const [what, q, words, restart] of CASES) {
    it(`${what}: ${q}`, async () => {
      const expected = words.split(' ').map((w) => (w === '.' ? null : (w as Word)));
      const at = restart === undefined ? null : restart - 1;
      expect(await player.play(slots(q), at)).toEqual(expected);
      expect(wordsByRule(slots(q), at)).toEqual(expected);
    });
  }

  for (const restartAt of [null, 1, 3]) {
    const when = restartAt === null ? 'no restart' : `a restart before slot ${restartAt + 1}`;
    it(`agree with the rule on every pair of slots and 6,000 longer sequences, ${when}`, async () => {
      expect(ALPHABET).toHaveLength(63);
      const differs: string[] = [];
      const compare = async (q: readonly Slot[]) => {
        const words = await player.play(q, restartAt);
        if (words.join() !== wordsByRule(q, restartAt).join()) differs.push(show(q));
      };
      for (const q of sequences(2)) await compare(q);
      // A fixed sequence of numbers, so a failure is the same on every run.
      let seed = 115 + (restartAt ?? 0);
      const any = () => {
        seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
        return ALPHABET[Math.floor((seed / 2 ** 31) * ALPHABET.length)] as Slot;
      };
      for (let i = 0; i < 6000; i += 1) await compare(Array.from({ length: 6 }, any));
      expect(differs).toEqual([]);
    }, 240_000);
  }
});

describe('calls that make no connection, through the scheduler and its network gate', () => {
  const at = (hhmm: string) => Date.parse(`2026-12-22T${hhmm}:00.000Z`);
  const between = (from: string, to: string) => Date.now() >= at(from) && Date.now() < at(to);
  const until = (hhmm: string) => vi.advanceTimersByTimeAsync(at(hhmm) - Date.now());
  const told = () =>
    notices().map((n) => `${n.createdAt.slice(11, 16)} ${n.key.split(':').at(-1)}`);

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

  it('ten minutes without internet, then a real outage: each is told, and each end', async () => {
    const offline = () => between('12:10', '12:20');
    await live(
      claude(),
      () => !offline(),
      async () => {
        r.route = (q) => (offline() || between('13:40', '14:20') ? unreachable() : endpoints()(q));
        for (const t of ['12:17', '12:18', '12:19']) await failingCall(t, 'judge');
        await until('14:50');
      },
    );
    expect(told()).toEqual(['12:20 down', '12:45 up', '14:00 down', '14:45 up']);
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
    expect(told()).toEqual(['12:15 down', '12:45 up']);
  });
});

describe('what counts as no connection', () => {
  /** Three calls through a transport of their own, then four slots with the server working. */
  async function afterCalls(role: 'planner' | 'judge', fetch: ProbeFetch) {
    r = rig();
    r.clock.t = Date.now();
    await r.service.create(role === 'planner' ? localEndpoint() : claude(), signal());
    const { db, secrets, clock } = r;
    const calling = createLlmService({ db, secrets, now: clock.now, fetch, log: () => {} });
    for (let i = 0; i < 3; i += 1) expect(await modelCall(role, calling)).toBe('failed');
    const health = job();
    for (let slot = 1; slot <= 4; slot += 1) {
      await health.handler(context());
      clock.advance(15 * MINUTE);
    }
    return notices().map((n) => n.key.split(':').at(-1));
  }
  const cut: ProbeFetch = async () => {
    const first = new TextEncoder().encode('event: ping\ndata: {"type": "ping"}\n\n');
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent) c.error(new TypeError('terminated'));
        else c.enqueue(first);
        sent = true;
      },
    });
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  };

  for (const role of ['planner', 'judge'] as const) {
    const wire = role === 'planner' ? 'Chat Completions' : 'Messages';
    it(`a refused connection does (${wire})`, async () => {
      const refused: ProbeFetch = () => Promise.reject(new TypeError('fetch failed'));
      expect(await afterCalls(role, refused)).toEqual(['down', 'up']);
    });
    it(`a 200 whose body is cut does not: the server answered (${wire})`, async () => {
      expect(await afterCalls(role, cut)).toEqual(['down']);
    });
  }
});

describe('what the free request is answered after an outage with no failed call', () => {
  const html: Reply = {
    headers: { 'content-type': 'text/html' },
    chunks: ['<html>starting</html>'],
  };
  const ANSWERS: readonly (readonly [string, () => Reply, 'back' | null])[] = [
    ['400', error(400), 'back'],
    ['402', error(402), 'back'],
    ['403', error(403), 'back'],
    ['404', error(404), 'back'],
    ['499', error(499), 'back'],
    ['301', () => ({ status: 301, headers: { location: 'http://127.0.0.1/' } }), null],
    ['401', error(401), null],
    ['408', error(408), null],
    ['429', error(429), null],
    ['429 insufficient_quota', error(429, 'insufficient_quota'), null],
    ['500', error(500), null],
    ['503', error(503), null],
    ['200 with a page of HTML', () => html, null],
  ];
  for (const wire of ['chat_completions', 'anthropic_messages'] as const) {
    it(`ends it only with a success or a shut door (${wire})`, async () => {
      r = rig();
      const role = wire === 'chat_completions' ? 'planner' : 'judge';
      await r.service.create(role === 'planner' ? localEndpoint() : claude(), signal());
      const health = job();
      for (const [what, answer, word] of ANSWERS) {
        r.route = unreachable;
        await health.handler(context());
        await health.handler(context());
        const before = notices().length;
        expect(notices().at(-1)?.text, what).toMatch(/is down/);
        r.route = answer;
        await health.handler(context());
        expect(notices().slice(before), what).toHaveLength(word === null ? 0 : 1);
        r.route = endpoints();
        await health.handler(context());
        expect(notices().at(-1)?.text, what).toMatch(/is back\.$/);
        expect(notices(), what).toHaveLength(before + 1);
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
});

describe('endpoints on one server', () => {
  it('have an outage each: what one has shown is no sign for another', async () => {
    r = rig();
    const breakers = [];
    for (const role of ['judge', 'planner', 'chat'] as const) {
      await r.service.create(localEndpoint({ role, name: role }), signal());
      breakers.push(r.service.forRole(role)?.breaker);
    }
    const [judge, planner, chat] = breakers;
    for (let i = 0; i < 3; i += 1) {
      await judge?.recordFailure('network', null);
      await planner?.recordFailure('network', null);
      await chat?.recordFailure('server_error', 500);
    }
    const health = job();
    const slot = async () => {
      const before = notices().length;
      await health.handler(context());
      r.clock.advance(15 * MINUTE);
      return notices()
        .slice(before)
        .map((n) =>
          /^The (\w+) model .*? is (\w+)/
            .exec(n.text ?? '')
            ?.slice(1)
            .join(' '),
        );
    };
    expect(await slot()).toEqual(['judge down', 'planner down', 'chat down']);
    expect(await slot()).toEqual([]);
    // Two good runs for each that made no connection; the one that was answered waits for a call.
    expect(await slot()).toEqual(['judge back', 'planner back']);
    expect(await slot()).toEqual([]);
    await chat?.recordSuccess();
    expect(await slot()).toEqual(['chat back']);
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

  it('that decrypts again, and works, ends its own outage', async () => {
    r = rig();
    await r.service.create(claude(), signal());
    const { db, clock, fetch } = r;
    const other = createSecretBox(Buffer.alloc(32, 3));
    await llmHealthJob({ db, secrets: other, now: clock.now, fetch }).handler(context());
    expect(notices().map((n) => n.text)).toEqual([expect.stringMatching(/cannot be decrypted/)]);
    await job().handler(context());
    expect(notices()).toHaveLength(2);
    expect(notices()[1]?.text).toMatch(/is back\.$/);
  });

  it('entered anew after calls had failed is back at the next slot, with no call', async () => {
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
    await health.handler(context());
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

  it('asks them all at once, and gives the notices in a fixed order', async () => {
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
    expect(await running).toMatchObject({ notices: LLM_ENDPOINT_ROLES.length });
    expect(r.fetch.seen.slice(before).map((s) => `${s.method} ${s.path}`)).toEqual(
      LLM_ENDPOINT_ROLES.map(() => 'GET /v1/models'),
    );
    expect(notices().map((n) => /^The (\w+) model/.exec(n.text ?? '')?.[1])).toEqual([
      ...LLM_ENDPOINT_ROLES,
    ]);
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
        expect(notices()).toHaveLength(LLM_ENDPOINT_ROLES.length);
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
    for (let i = 0; i < 3; i += 1) await breaker?.recordFailure('server_error', 500);
    r.route = (q) => {
      r.clock.advance(5 * MINUTE);
      return endpoints()(q);
    };
    await job().handler(context());
    expect(notices().map((n) => n.text)).toEqual([
      expect.stringMatching(/^The planner model .* its last calls failed/),
    ]);
  });

  it('ends with the run’s signal, and records nothing after it', async () => {
    await everyRoleHangs();
    const health = job(100);
    await health.handler(context());
    // One has answered, and refused the key, by the time the others are cut.
    let asked = 0;
    r.route = () => {
      asked += 1;
      return asked === 1 ? error(401)() : { hang: true };
    };
    const stop = new AbortController();
    const running = health.handler(context({ signal: stop.signal }));
    setTimeout(() => stop.abort(), 20);
    expect(await running).toMatchObject({ notices: 0 });
    expect(notices()).toHaveLength(0);
  });
});

describe('what the breaker has heard of a connection', () => {
  it('outlives a switch-off and on, and goes with the endpoint', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const health = job();
    const breaker = r.service.forRole('planner')?.breaker;
    for (let i = 0; i < 3; i += 1) await breaker?.recordFailure('network', null);
    const words: number[] = [];
    const slot = async () => {
      await health.handler(context());
      r.clock.advance(15 * MINUTE);
      words.push(notices().length);
    };
    // Down, then one good run; the runs seen before the switch-off do not count after it.
    await slot();
    await slot();
    r.service.disable(endpoint.id);
    await slot();
    r.service.enable(endpoint.id, {});
    await slot();
    await slot();
    expect(words).toEqual([1, 1, 1, 1, 2]);
    expect(notices().at(-1)?.text).toMatch(/is back\.$/);
    expect(noConnectionFailures(r.db).size).toBe(1);
    r.service.remove(endpoint.id);
    expect(noConnectionFailures(r.db).size).toBe(0);
  });

  it('starts again with the count: a model changed and changed back', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const calls = async (kind: 'server_error' | 'network', status: number | null) => {
      const breaker = r.service.forRole('planner')?.breaker;
      for (let i = 0; i < 3; i += 1) await breaker?.recordFailure(kind, status);
    };
    await calls('network', null);
    for (const model of ['another-model', endpoint.model]) {
      expect((await r.service.update(endpoint.id, { model }, signal())).applied).toBe(true);
    }
    await calls('server_error', 500);
    const health = job();
    for (let i = 0; i < 3; i += 1) {
      await health.handler(context());
      r.clock.advance(15 * MINUTE);
    }
    expect(notices().map((n) => n.key.split(':').at(-1))).toEqual(['down']);
  });
});
