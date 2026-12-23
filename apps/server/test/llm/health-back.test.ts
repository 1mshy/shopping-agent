// P2-H4: "is back" is said on evidence that the endpoint works again, never because a run found
// nothing against it (S§5.7). First the whole path (the harness's call, the adapters, the breaker
// and the job over a scripted server), then sequences of slots through the job and the breaker.
import { Run } from '@agentic-dasher/agent';
import { schema } from '@agentic-dasher/db';
import { LLM_ENDPOINT_ROLES } from '@agentic-dasher/shared';
import { asc, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { LLM_HEALTH_REQUEST_MS, llmHealthJob } from '../../src/llm/index.ts';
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
  context,
  oneOutage,
  SERVERS,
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
async function modelCall(role: 'planner' | 'judge'): Promise<string> {
  const endpoint = r.service.forRole(role);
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
    ['503, searches before slots 1 and 5', 'So S- S- S- So S- S- W- W-', 'down . . . . . . . back'],
    ['503 with no search is not told', 'S- S- S- S- W- W-', '. . . . . .'],
    ['429 for an hour is not told', 'L- L- L- L- W-', '. . . . .'],
    ['429 for an hour after a refused outage', 'R- R- L- L- L- L- W-', '. down . . . . back'],
    ['a key answered 401', 'K- K- Ko K- W- W-', 'down . . . . back'],
    ['a key answered 401, no search', 'K- K- W-', 'down . back'],
    ['a key answered 403', 'Go G- Go G- Ws', 'down . . . back'],
    ['a model that is gone', 'Mo M- Mo M- Ws', 'down . . . back'],
    ['the same, repaired, no search', 'Mo M- M- W- W- W-', 'down . . . . .'],
    ['refused, calls failed too', 'R- R- Ro R- W- W-', '. down . . . back'],
    ['refused, no search', 'R- R- W-', '. down back'],
    ['refused, a server with a shut model list', 'D- R- R- D-', '. . down back'],
    ['refused, one failed call', 'R- Rf R- W-', '. down . back'],
    ['the free request failed only while the breaker was open', 'So W- W-', 'down . back'],
    ['one success, a miss, one success', 'So W- R- W- W-', 'down . . . back'],
    ['one success, a 503, one success', 'So W- S- W- W-', 'down . . . back'],
    ['a call that worked, though the free request fails', 'So S- Es', 'down . back'],
    ['a server that starts in stages', 'Ro R- M- Mo W- W-', 'down . . . . back'],
    ['calls failed at a run that could not reach it', 'K- Rh Es', 'down . back'],
    ['a call that worked, then one that failed', 'So Sx S-', 'down . .'],
    ['calls that failed and worked before the outage was found', 'Rh Rq E-', '. down .'],
    ['a second outage after a recovery', 'So Ws So S- W- W-', 'down back down . . back'],
    ['what an ended outage left does not count for the next', 'R- W- Mo W- W-', '. . down . .'],
    ['a restart, then 503', 'R- R- S- S- W-', '. down . . back', 3],
    ['a restart, then 503, calls failed', 'So S- S- W- W-', 'down . . . back', 3],
    ['a restart as the server recovers waits for a call', 'So S- W- W- Ws', 'down . . . back', 3],
    ['a restart while it is up', 'W- W- So W- W-', '. . down . back', 2],
    // The known limits S§5.7 states: said here so that a change of one is seen.
    ['limit: the model list recovers, calls still fail', 'So S- M- M-', 'down . . back'],
    ['limit: the same with no call made', 'R- R- M-', '. down back'],
    ['limit: 401, then 403', 'K- G-', 'down back'],
    ['limit: a broken model list, no failed calls', 'E- R- R- E- Es R- R-', '. . down . . . .'],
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

  for (const restartAt of [null, 2]) {
    it(`agree with the rule on every sequence of 3, ${restartAt === null ? 'no restart' : 'a restart before the last'}`, async () => {
      const differs: string[] = [];
      const wrong: string[] = [];
      let played = 0;
      for (const q of sequences(3)) {
        const words = await player.play(q, restartAt);
        played += 1;
        if (words.join() !== wordsByRule(q, restartAt).join()) differs.push(show(q));
        if (!oneOutage(q)) continue;
        // One server, one outage: no "back" while it is broken, no "down" while it works, one of each.
        const falseWord = q.some(({ server }, i) => {
          const { works } = SERVERS[server];
          return words[i] === (works === true ? 'down' : 'back');
        });
        const repeated = (['down', 'back'] as const).some(
          (w) => words.filter((x) => x === w).length > 1,
        );
        if (falseWord || repeated) wrong.push(`${show(q)}: ${words}`);
      }
      expect(played).toBe(15_625);
      expect(differs).toEqual([]);
      expect(wrong).toEqual([]);
    }, 240_000);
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

describe('a key', () => {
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

describe('the free request while the breaker is open', () => {
  async function everyRoleDown(): Promise<void> {
    r = rig();
    for (const role of LLM_ENDPOINT_ROLES) {
      await r.service.create(localEndpoint({ role, name: role }), signal());
      const breaker = r.service.forRole(role)?.breaker;
      for (let i = 0; i < 3; i += 1) await breaker?.recordFailure('timeout');
    }
    r.route = () => ({ hang: true });
  }

  it('fits the run’s deadline with every role’s endpoint hanging', async () => {
    await everyRoleDown();
    const health = job(40);
    // One enabled endpoint a role, one request each, one after another, each with its own limit.
    expect(LLM_ENDPOINT_ROLES.length * LLM_HEALTH_REQUEST_MS).toBeLessThanOrEqual(
      health.deadlineMs / 2,
    );
    const before = r.fetch.seen.length;
    const started = performance.now();
    const detail = await health.handler(context());
    expect(performance.now() - started).toBeGreaterThanOrEqual(LLM_ENDPOINT_ROLES.length * 35);
    expect(r.fetch.seen.slice(before).map((s) => `${s.method} ${s.path}`)).toEqual(
      LLM_ENDPOINT_ROLES.map(() => 'GET /v1/models'),
    );
    expect(detail).toMatchObject({ notices: LLM_ENDPOINT_ROLES.length });
  });

  it('does not change what the breaker said as the run began', async () => {
    r = rig();
    await r.service.create(localEndpoint(), signal());
    const breaker = r.service.forRole('planner')?.breaker;
    for (let i = 0; i < 3; i += 1) await breaker?.recordFailure('server_error');
    r.route = (q) => {
      r.clock.advance(5 * MINUTE);
      return endpoints()(q);
    };
    await job().handler(context());
    expect(notices().map((n) => n.text)).toEqual([expect.stringMatching(/its last calls failed/)]);
  });

  it('is forgotten with the endpoint switched off: a "back" then waits for a call', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const health = job();
    const breaker = r.service.forRole('planner')?.breaker;
    for (let i = 0; i < 3; i += 1) await breaker?.recordFailure('server_error');
    r.route = error(503);
    await health.handler(context());
    r.service.disable(endpoint.id);
    await health.handler(context());
    r.service.enable(endpoint.id, {});
    r.route = endpoints();
    for (let i = 0; i < 3; i += 1) {
      r.clock.advance(15 * MINUTE);
      await health.handler(context());
    }
    expect(notices()).toHaveLength(1);
    await r.service.forRole('planner')?.breaker.recordSuccess();
    await health.handler(context());
    expect(notices().at(-1)?.text).toMatch(/is back\.$/);
  });

  it('ends with the run’s signal, and says nothing of an endpoint it was still asking', async () => {
    await everyRoleDown();
    const stop = new AbortController();
    const running = job().handler(context({ signal: stop.signal }));
    setTimeout(() => stop.abort(), 20);
    expect(await running).toMatchObject({ notices: 0 });
    expect(notices()).toHaveLength(0);
  });
});
