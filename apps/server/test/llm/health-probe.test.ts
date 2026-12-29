// P2-H4: the health job's probe, the one model call that may end an outage (S§5.7): when it is sent
// and when not, what counts as working, what the breaker hears, its daily limit, its record, and
// that however long it hangs no other endpoint's verdict, no read, no alert and no delivery waits.
// Its provider is always a scripted transport. The notices themselves: health-back.test.ts.
import { HEALTH_PROBE_PROMPT } from '@agentic-dasher/agent';
import { NETWORK_PROBE_TIMEOUT_MS } from '@agentic-dasher/core';
import { openDatabase, schema } from '@agentic-dasher/db';
import type { ProbeFetch } from '@agentic-dasher/llm';
import { LLM_ENDPOINT_ROLES } from '@agentic-dasher/shared';
import { asc, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LLM_HEALTH_PROBE_MS, LLM_HEALTH_PROBES_PER_DAY } from '../../src/llm/health-probe.ts';
import { LLM_HEALTH_REQUEST_MS, llmHealthJob } from '../../src/llm/index.ts';
import { capabilitiesOf, keyContext, metaOf, priceColumns } from '../../src/llm/store.ts';
import { outboxJob } from '../../src/notify/index.ts';
import { closeAbandonedRuns, createSqliteRunStore } from '../../src/runs/index.ts';
import { createScheduler } from '../../src/scheduler/index.ts';
import { createSecretBox } from '../../src/secrets/index.ts';
import { sweepJob } from '../../src/sweep/index.ts';
import {
  depsOf,
  follow,
  insertListing,
  insertStore,
  insertWatch,
  resultOf,
  Clock as SweepClock,
  type TempDb as SweepDb,
} from '../sweep/harness.ts';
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
import { context, saidBy } from './health-sequences.ts';

let r: Rig;
afterEach(() => {
  vi.useRealTimers();
  r?.dispose();
});

const MINUTE = 60_000;
const E = schema.notificationEvent;
const T = schema.llmEndpoint;
const words = () =>
  r.db.orm
    .select()
    .from(E)
    .where(eq(E.kind, 'system'))
    .orderBy(asc(E.id))
    .all()
    .map((n) => saidBy(n.key).split(' ')[0]);
const probeRuns = () =>
  r.db.orm
    .select()
    .from(schema.run)
    .where(eq(schema.run.type, 'health_probe'))
    .orderBy(asc(schema.run.id))
    .all();
const posts = () => r.fetch.seen.filter((s) => s.method === 'POST');
const error = (status: number) => () => json({ error: { message: 'x' } }, status);
/** The free request is answered by the working server, a model call by `reply`. */
const calls =
  (reply: (q: Seen) => Reply) =>
  (q: Seen): Reply =>
    q.method === 'POST' ? reply(q) : endpoints()(q);
const logs: string[] = [];
const job = (over: { fetch?: ProbeFetch; probeMs?: number } = {}) => {
  logs.length = 0;
  const { db, secrets, clock, fetch } = r;
  return llmHealthJob({ db, secrets, now: clock.now, fetch, log: (l) => logs.push(l), ...over });
};
const breakerColumns = (id: number) => {
  const row = rowOf(r.db, id);
  return [row?.consecutiveFailures, row?.lastFailureAt, row?.breakerOpenUntil];
};
/** An endpoint notified as down (its key was refused), its breaker clean. */
async function downEndpoint(input: object = localEndpoint()): Promise<number> {
  r = rig();
  const { endpoint } = await r.service.create(input, signal());
  r.route = error(401);
  await job().handler(context());
  expect(words()).toEqual(['down']);
  r.fetch.seen.length = 0;
  r.route = endpoints();
  return endpoint.id;
}
const failCalls = async (n = 3) => {
  const breaker = r.service.forRole('planner')?.breaker;
  for (let i = 0; i < n; i += 1) await breaker?.recordFailure('server_error');
};

describe('when a probe is sent', () => {
  it('never while the model is up: 200 slots, with calls that work and calls that fail', async () => {
    r = rig();
    await r.service.create(localEndpoint(), signal());
    const breaker = r.service.forRole('planner')?.breaker;
    r.fetch.seen.length = 0;
    let health = job();
    for (let slot = 0; slot < 200; slot += 1) {
      if (slot % 3 === 0) await breaker?.recordSuccess();
      if (slot % 7 === 0) await breaker?.recordFailure('server_error');
      if (slot % 40 === 39) health = job();
      r.route = slot % 5 === 0 ? unreachable : slot % 5 === 2 ? error(503) : endpoints();
      await health.handler(context());
      r.clock.advance(15 * MINUTE);
    }
    expect(r.fetch.seen).toHaveLength(200);
    expect([posts(), probeRuns(), words()]).toEqual([[], [], []]);
  });

  it('not while the breaker is open, nor when it opened during the free request', async () => {
    await downEndpoint();
    await failCalls();
    const health = job();
    await health.handler(context());
    expect(r.fetch.seen).toEqual([]);
    r.clock.advance(15 * MINUTE);
    r.route = (q) => {
      if (q.method === 'GET') void failCalls(1);
      return endpoints()(q);
    };
    await health.handler(context());
    expect(r.fetch.seen.map((s) => s.method)).toEqual(['GET']);
    expect(words()).toEqual(['down']);
  });

  it('not on a key that cannot be read, nor after a 401 or a 429', async () => {
    await downEndpoint();
    const { db, clock, fetch } = r;
    const secrets = createSecretBox(Buffer.alloc(32, 3));
    await llmHealthJob({ db, secrets, now: clock.now, fetch }).handler(context());
    expect(r.fetch.seen).toEqual([]);
    for (const status of [401, 429]) {
      r.route = error(status);
      await job().handler(context());
    }
    expect(r.fetch.seen.map((s) => s.method)).toEqual(['GET', 'GET']);
    expect([probeRuns(), words()]).toEqual([[], ['down']]);
  });

  for (const how of ['switched off', 'deleted', 'moved'] as const) {
    for (const when of ['before', 'during'] as const) {
      it(`${when === 'before' ? 'not' : 'and nothing is said'} for an endpoint ${how} ${when} it`, async () => {
        const id = await downEndpoint();
        await failCalls(2);
        const change = () => {
          if (how === 'switched off') r.service.disable(id);
          else if (how === 'deleted') r.service.remove(id);
          else r.db.orm.update(T).set({ modelId: 'other' }).where(eq(T.id, id)).run();
        };
        r.route = (q) => {
          if (q.method === (when === 'before' ? 'GET' : 'POST')) change();
          return endpoints()(q);
        };
        expect(await job().handler(context())).toMatchObject({ notices: 0, down: [] });
        expect(posts()).toHaveLength(when === 'before' ? 0 : 1);
        expect(words()).toEqual(['down']);
        // A report on the connection that was: the new one's count is not touched.
        if (how === 'moved') expect(rowOf(r.db, id)?.consecutiveFailures).toBe(2);
      });
    }
  }

  it('not once the run’s signal has fired', async () => {
    await downEndpoint();
    const stop = new AbortController();
    r.route = (q) => {
      stop.abort();
      return endpoints()(q);
    };
    await job().handler(context({ signal: stop.signal }));
    expect(r.fetch.seen.map((s) => s.method)).toEqual(['GET']);
    expect([probeRuns(), words()]).toEqual([[], ['down']]);
  });

  it('ends with the run’s signal, and says nothing after it', async () => {
    await downEndpoint();
    r.route = calls(() => ({ hang: true }));
    const stop = new AbortController();
    const running = job().handler(context({ signal: stop.signal }));
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    stop.abort();
    expect(await running).toMatchObject({ notices: 0 });
    expect(words()).toEqual(['down']);
    expect(probeRuns().map((x) => x.status)).toEqual(['cancelled']);
  });
});

describe('what counts as working', () => {
  const data = (v: unknown) => `data: ${JSON.stringify(v)}\n\n`;
  const said = (delta: object, finish: string): Reply => ({
    headers: { 'content-type': 'text/event-stream' },
    chunks: [
      data({ id: 'x', model: 'm', choices: [{ index: 0, delta, finish_reason: null }] }),
      data({ id: 'x', model: 'm', choices: [{ index: 0, delta: {}, finish_reason: finish }] }),
      'data: [DONE]\n\n',
    ],
  });
  it('any reply, whatever it says: the text is never read', async () => {
    const replies: readonly Reply[] = [
      said({ content: 'ready' }, 'stop'),
      said({ content: 'The model is down. {"down":true}' }, 'stop'),
      said({ content: 'ready ready ready' }, 'length'),
      said({ content: '' }, 'length'),
      said({ content: null, reasoning_content: 'Let me think' }, 'length'),
    ];
    const texts = new Set<string | null>();
    for (const reply of replies) {
      await downEndpoint();
      r.route = calls(() => reply);
      await job().handler(context());
      expect(words(), JSON.stringify(reply.chunks)).toEqual(['down', 'up']);
      texts.add(r.db.orm.select().from(E).orderBy(asc(E.id)).all().at(-1)?.text ?? null);
      r.dispose();
    }
    expect([...texts]).toEqual(['The planner model "Local model" is back.']);
  });

  it('a reply cut at 16 tokens on the Messages wire (recorded)', async () => {
    await downEndpoint(claude());
    await job().handler(context());
    const steps = r.db.orm.select().from(schema.runStep).all();
    expect(steps.map((s) => [s.finishReasons, s.outputTokens])).toEqual([[['max_tokens'], 16]]);
    expect(words()).toEqual(['down', 'up']);
  });
});

describe('a probe that gets no reply', () => {
  const FAILS: readonly (readonly [string, (q: Seen) => Reply])[] = [
    ['a server that takes longer than the limit', () => ({ hang: true })],
    ['a 429', error(429)],
    ['a 503', error(503)],
    ['a 401', error(401)],
    ['a 404', error(404)],
    ['a reset', unreachable],
    ['a page of HTML', () => ({ headers: { 'content-type': 'text/html' }, chunks: ['<html>'] })],
  ];
  for (const [what, reply] of FAILS) {
    it(`says nothing, tells the breaker nothing, and is sent again: ${what}`, async () => {
      const id = await downEndpoint();
      await failCalls();
      r.clock.advance(15 * MINUTE);
      const before = breakerColumns(id);
      const health = job({ probeMs: 100 });
      r.route = calls(reply);
      for (let slot = 0; slot < 2; slot += 1) await health.handler(context());
      expect(posts()).toHaveLength(2);
      expect(words()).toEqual(['down']);
      expect(breakerColumns(id)).toEqual(before);
      // A person's call right after it is let through: the probe holds no trial.
      expect(await r.service.forRole('planner')?.breaker.isOpen()).toBe(false);
      r.route = endpoints();
      await health.handler(context());
      expect(words()).toEqual(['down', 'up']);
      expect(breakerColumns(id)).toEqual([0, before[1], null]);
    });
  }

  it('the same when its money budget refuses it', async () => {
    const id = await downEndpoint();
    const row = rowOf(r.db, id);
    if (row === undefined) throw new Error('no row');
    const meta = metaOf(row);
    const price = (nanos: number) =>
      priceColumns({
        currency: 'USD',
        standard: {
          inputNanosPerMTok: nanos,
          outputNanosPerMTok: nanos,
          cacheReadNanosPerMTok: null,
          cacheWriteNanosPerMTok: null,
        },
        longPrompt: null,
      });
    const set = (nanos: number, incomplete = false) =>
      r.db.orm
        .update(T)
        .set({
          ...price(nanos),
          recordMeta: { ...meta, prices: { incomplete, note: null } },
        })
        .where(eq(T.id, id))
        .run();
    // USD 100,000 a million tokens: a few dozen tokens are over the probe's USD 0.05.
    set(100_000 * 1e9);
    const before = breakerColumns(id);
    const health = job();
    await health.handler(context());
    expect(posts()).toEqual([]);
    expect(probeRuns().map((x) => [x.status, x.budgetHits, x.turns])).toEqual([
      ['completed', ['spend'], 0],
    ]);
    expect([words(), breakerColumns(id)]).toEqual([['down'], before]);
    // Prices a person has yet to confirm price nothing: the probe goes out, and fails.
    set(100_000 * 1e9, true);
    r.route = calls(error(503));
    await health.handler(context());
    expect([posts().length, words()]).toEqual([1, ['down']]);
    set(1e9);
    r.route = endpoints();
    await health.handler(context());
    expect([posts().length, words()]).toEqual([2, ['down', 'up']]);
  });

  it('is not sent when it cannot be recorded', async () => {
    await downEndpoint();
    const other = openDatabase(r.temp.file);
    other.exec('BEGIN IMMEDIATE');
    try {
      await job().handler(context());
    } finally {
      other.exec('ROLLBACK');
      other.close();
    }
    expect([posts(), words()]).toEqual([[], ['down']]);
    expect(logs).toEqual(['llm: health_probe_not_recorded endpoint=1']);
    await job().handler(context());
    expect(words()).toEqual(['down', 'up']);
  });
});

describe('its record', () => {
  for (const wire of ['chat_completions', 'anthropic_messages'] as const) {
    it(`is a run of its own type, with the budgets and the fixed question (${wire})`, async () => {
      const id = await downEndpoint(wire === 'chat_completions' ? localEndpoint() : claude());
      await job().handler(context());
      const [row] = probeRuns();
      expect(row).toMatchObject({
        type: 'health_probe',
        status: 'completed',
        turns: 1,
        maxTurns: 1,
        deadlineMs: 30_000,
        maxInputTokens: 4096,
        maxSpendNanos: 50_000_000,
        spendCurrency: 'USD',
        detail: { endpoint: `${id}:${rowOf(r.db, id)?.createdAt}` },
      });
      const step = r.db.orm.select().from(schema.runStep).all();
      expect(step.map((s) => s.promptVersion)).toEqual(['health-probe-1']);
      const [sent] = posts();
      expect(posts()).toHaveLength(1);
      expect(sent?.body).not.toHaveProperty('tools');
      expect(sent?.body.max_tokens ?? sent?.body.max_completion_tokens).toBe(16);
      // Effort off, as the recorded model takes it.
      if (wire === 'anthropic_messages') expect(sent?.body.thinking).toEqual({ type: 'disabled' });
      const text = JSON.stringify([sent?.body.system, sent?.body.messages]);
      expect(text).toContain(HEALTH_PROBE_PROMPT.system);
      expect(text).toContain(HEALTH_PROBE_PROMPT.user);
      // Nothing of the endpoint, the person or a shop goes with it.
      expect(text).not.toContain('Local model');
    });
  }

  it('is of the endpoint as it was probed on save, and of its role', async () => {
    const id = await downEndpoint(localEndpoint({ role: 'chat' }));
    const row = rowOf(r.db, id);
    if (row === undefined) throw new Error('no row');
    // What a model needs that takes its output cap in the other field.
    const capabilities = {
      ...capabilitiesOf(row),
      maxTokensField: 'max_completion_tokens' as const,
    };
    r.db.orm.update(T).set({ capabilities }).where(eq(T.id, id)).run();
    await job().handler(context());
    const [sent] = posts();
    expect([sent?.body.max_completion_tokens, sent?.body.max_tokens]).toEqual([16, undefined]);
    expect(
      r.db.orm
        .select()
        .from(schema.runStep)
        .all()
        .map((s) => s.role),
    ).toEqual(['chat']);
  });

  it('goes to the store the job is given', async () => {
    await downEndpoint();
    const { db, secrets, clock, fetch } = r;
    const store = createSqliteRunStore({ db, now: clock.now });
    const inserted = vi.spyOn(store, 'insertRun');
    await llmHealthJob({ db, secrets, now: clock.now, fetch, runs: store }).handler(context());
    expect(inserted).toHaveBeenCalledTimes(1);
    expect(probeRuns()).toHaveLength(1);
  });

  it('keeps its endpoint when it failed', async () => {
    const id = await downEndpoint();
    r.route = calls(error(500));
    await job().handler(context());
    expect(probeRuns().map((x) => [x.status, x.detail])).toEqual([
      ['failed', { endpoint: `${id}:${rowOf(r.db, id)?.createdAt}` }],
    ]);
  });
});

describe('at most 96 probes of an endpoint in any 24 hours', () => {
  /** Slots 14 minutes apart from noon, with a new job (a restart) before slots 50 and 99. */
  async function slots(from: number, to: number, health: { job: ReturnType<typeof job> }) {
    const sent: number[] = [];
    for (let i = from; i < to; i += 1) {
      vi.setSystemTime(Date.parse('2026-12-22T12:00:00.000Z') + i * 14 * MINUTE);
      r.clock.t = Date.now();
      if (i === 50 || i === 99) health.job = job();
      const before = posts().length;
      await health.job.handler(context());
      if (posts().length > before) sent.push(i);
    }
    return sent;
  }
  const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

  it('the 97th is not sent, a restart does not start the count again, the window moves', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-22T11:00:00.000Z'), toFake: ['Date'] });
    await downEndpoint();
    r.route = calls(error(503));
    const health = { job: job() };
    // 24 hours after slot 0 is between slots 102 and 103.
    expect(await slots(0, 105, health)).toEqual([...range(0, 96), 103, 104]);
    expect(LLM_HEALTH_PROBES_PER_DAY).toBe(96);
    expect(probeRuns()).toHaveLength(98);
    expect(logs.filter((l) => l.includes('health_probe_limit'))).toHaveLength(4);
    expect(words()).toEqual(['down']);
  });

  it('a person’s call that works says "back" all the same', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-22T11:00:00.000Z'), toFake: ['Date'] });
    await downEndpoint();
    r.clock.t = Date.now();
    await failCalls();
    r.route = calls(error(503));
    const health = { job: job() };
    expect(await slots(0, 100, health)).toEqual(range(0, 96));
    await r.service.forRole('planner')?.breaker.recordSuccess();
    expect(await slots(100, 101, health)).toEqual([]);
    expect(words()).toEqual(['down', 'up']);
  });

  it('counts a probe the process died in, and one of another endpoint not', async () => {
    const id = await downEndpoint();
    r.route = calls(error(503));
    await job().handler(context());
    const [row] = probeRuns();
    if (row === undefined) throw new Error('no run');
    const { id: _, ...copy } = row;
    const add = (n: number, endpoint: string) => {
      const detail = { endpoint, instance: 'dead', heartbeatAt: copy.startedAt };
      for (let i = 0; i < n; i += 1) {
        const dead = { ...copy, status: 'running' as const, endedAt: null, detail };
        r.db.orm.insert(schema.run).values(dead).run();
      }
    };
    const born = rowOf(r.db, id)?.createdAt;
    add(94, `${id}:${born}`);
    add(50, `${id + 1}:${born}`);
    add(50, `${id}:2026-01-01T00:00:00.000Z`);
    // Closed by the repair, they still count.
    const hour = () => Date.now() + 60 * MINUTE;
    expect(closeAbandonedRuns({ db: r.db, now: hour }).closed).toHaveLength(194);
    await job().handler(context());
    expect(posts()).toHaveLength(2);
    await job().handler(context());
    expect(posts()).toHaveLength(2);
  });

  for (const [hours, sent] of [
    [25, 2],
    [23, 1],
  ] as const) {
    it(`after a clock set back by ${hours} h, the rows ahead ${sent === 1 ? 'still count' : 'do not hold the probes'}`, async () => {
      await downEndpoint();
      r.route = calls(error(503));
      await job().handler(context());
      const [row] = probeRuns();
      if (row === undefined) throw new Error('no run');
      const { id: _, ...copy } = row;
      const startedAt = new Date(Date.now() + hours * 60 * MINUTE).toISOString();
      for (let i = 0; i < 96; i += 1) {
        r.db.orm
          .insert(schema.run)
          .values({ ...copy, startedAt, endedAt: startedAt })
          .run();
      }
      await job().handler(context());
      expect(posts()).toHaveLength(sent);
    });
  }

  it('after a clock set back by 6 h in an outage, they go on to 96, and then wait 6 h', async () => {
    const start = Date.parse('2026-12-22T12:00:00.000Z');
    vi.useFakeTimers({ now: start - MINUTE, toFake: ['Date'] });
    await downEndpoint();
    r.route = calls(error(503));
    const health = job();
    const sent: number[] = [];
    // Slots by true time; the clock is set back before slot 40, ten hours into the outage.
    for (let i = 0; i < 140; i += 1) {
      vi.setSystemTime(start + i * 15 * MINUTE - (i < 40 ? 0 : 6 * 60 * MINUTE));
      r.clock.t = Date.now();
      const before = posts().length;
      await health.handler(context());
      if (posts().length > before) sent.push(i);
    }
    expect(sent).toEqual([...range(0, 96), ...range(120, 140)]);
  });
});

/** A transport that never answers, and ignores the signal it is given. */
const deaf = new Promise<Response>(() => {});

describe('an endpoint that answers its model list and hangs on the call', () => {
  /** Every role served, each by a server of its own, and notified as down in one notice. */
  async function allDown(): Promise<void> {
    r = rig();
    for (const [i, role] of LLM_ENDPOINT_ROLES.entries()) {
      const baseUrl = `http://127.0.0.1:${8080 + i}/v1`;
      await r.service.create(localEndpoint({ role, name: role, model: role, baseUrl }), signal());
    }
    r.route = error(401);
    await job().handler(context());
    expect(words()).toEqual(['down']);
    expect(r.db.orm.select().from(E).get()?.key).toMatch(
      new RegExp(`:down=${LLM_ENDPOINT_ROLES.map((_, i) => i + 1).join()}:up=$`),
    );
    r.route = endpoints();
  }

  it('does not lose another its verdict, whichever it is', async () => {
    for (const hangs of LLM_ENDPOINT_ROLES) {
      await allDown();
      r.route = calls((q) => (q.body.model === hangs ? { hang: true } : endpoints()(q)));
      const detail = await job({ probeMs: 100 }).handler(context());
      expect(detail).toMatchObject({ notices: 1 });
      const [, back, ...more] = r.db.orm.select().from(E).orderBy(asc(E.id)).all();
      expect(more).toEqual([]);
      const [first, ...rest] = LLM_ENDPOINT_ROLES.filter((x) => x !== hangs).map(
        (x) => `the ${x} model "${x}"`,
      );
      const last = rest.pop();
      expect(back?.text).toBe(
        `${[first, ...rest].join(', ').replace(/^t/, 'T')} and ${last} are back. Still down: the ${hangs} model "${hangs}" (it refused the stored key).`,
      );
      r.dispose();
    }
  });

  it('does not lose another its verdict when its probe throws', async () => {
    await allDown();
    // A key shorter than a run record can scrub, as rows older than the rule may hold.
    const [first] = r.db.orm.select().from(T).orderBy(asc(T.id)).all();
    if (first === undefined) throw new Error('no row');
    const authEnc = r.secrets.encrypt('short', keyContext(first));
    r.db.orm.update(T).set({ authEnc }).where(eq(T.id, first.id)).run();
    r.route = (q) => (q.headers.authorization === 'Bearer short' ? json({}) : endpoints()(q));
    const detail = await job().handler(context());
    expect(detail).toMatchObject({ notices: 1, down: [first.id] });
    const others = LLM_ENDPOINT_ROLES.map((_, i) => i + 1).slice(1);
    expect(r.db.orm.select().from(E).orderBy(asc(E.id)).all().at(-1)?.key).toMatch(
      new RegExp(`:down=:up=${others.join()}$`),
    );
    expect(logs).toContain(`llm: health_probe_error endpoint=${first.id} error=RangeError`);
    expect(logs.join()).not.toContain('short');
  });

  for (const ignores of [false, true]) {
    const what = ignores ? 'a transport that ignores its signal' : 'every probe at its limit';
    it(`the slowest run of all fits its deadline: ${what}`, async () => {
      await allDown();
      vi.useFakeTimers({
        now: Date.parse('2026-12-22T12:01:00.000Z'),
        toFake: ['setTimeout', 'clearTimeout', 'Date'],
      });
      let probes = 0;
      const scheduler = createScheduler({
        db: r.db,
        // Five of the gate's six probes never answer, and the last does just inside its own limit.
        probe: () => {
          probes += 1;
          return new Promise((resolve) => {
            if (probes % 6 === 0) setTimeout(() => resolve(true), NETWORK_PROBE_TIMEOUT_MS - 1);
          });
        },
      });
      const sent: string[] = [];
      const slowest: ProbeFetch = async (input, init) => {
        if (init?.method !== 'POST') {
          await new Promise((resolve) => setTimeout(resolve, LLM_HEALTH_REQUEST_MS - 1));
          return r.fetch(input, init);
        }
        const model = JSON.parse(String(init.body)).model;
        sent.push(model);
        // The last endpoint works: its verdict must survive the three that hang.
        if (model === LLM_ENDPOINT_ROLES.at(-1)) return r.fetch(input, init);
        if (ignores) return deaf;
        return new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      };
      const { db, secrets } = r;
      const health = llmHealthJob({ db, secrets, now: Date.now, fetch: slowest });
      scheduler.register(health);
      try {
        scheduler.start();
        await vi.advanceTimersByTimeAsync(5 * MINUTE);
        const [run] = db.orm.select().from(schema.jobRun).orderBy(asc(schema.jobRun.id)).all();
        const took = Date.parse(run?.endedAt ?? '') - Date.parse(run?.startedAt ?? '');
        // The gate's delays and probes, one free request and one probe: the endpoints go together.
        const together = 68_000 + 29_999 + (LLM_HEALTH_REQUEST_MS - 1) + LLM_HEALTH_PROBE_MS;
        expect(run?.status).toBe('completed');
        expect(took).toBeGreaterThanOrEqual(together);
        expect(took).toBeLessThanOrEqual(together + 1000);
        expect(took).toBeLessThan(health.deadlineMs);
        // One after another they would not fit.
        expect(together + 3 * LLM_HEALTH_PROBE_MS).toBeGreaterThan(health.deadlineMs);
        expect(sent.toSorted()).toEqual([...LLM_ENDPOINT_ROLES].toSorted());
        expect(words()).toEqual(['down', 'up']);
      } finally {
        const stopping = scheduler.stop();
        await vi.advanceTimersByTimeAsync(10_000);
        await stopping;
      }
    });
  }

  it('delays no read, no alert and no delivery', async () => {
    /** Three hours of the real scheduler, sweep, outbox and health job; the probe fails or hangs. */
    async function threeHours(probe: 'fails' | 'hangs') {
      vi.useRealTimers();
      await allDown();
      const start = Date.parse('2026-12-22T12:05:00.000Z');
      vi.useFakeTimers({ now: start, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const { db, secrets } = r;
      const clock = new SweepClock();
      clock.ms = start;
      const watchId = insertWatch(db, clock);
      // Six listings a minute apart: read every six minutes, one is due in every minute.
      for (let i = 0; i < 6; i += 1) {
        clock.ms = start + i * MINUTE;
        follow(db, watchId, insertListing(db, clock, { storeId: insertStore(db) }));
      }
      const reads: string[] = [];
      /** The probes out now, the reads that ended beside one and the minutes that began beside one. */
      let out = 0;
      const beside = { reads: 0, minutes: 0 };
      const read = async ({ url }: { url: string }) => {
        const from = Date.now();
        await new Promise((resolve) => setTimeout(resolve, 7_000));
        if (out > 0) beside.reads += 1;
        const shop = url.replace(/^https:\/\/\w*?(\d+)\..*$/, '$1');
        reads.push(`${Number(shop) % 6} ${from} ${Date.now()}`);
        return resultOf({ price: Date.now() < start + 90 * MINUTE ? 10_000 : 9_000 });
      };
      const fetch: ProbeFetch = async (input, init) => {
        if (init?.method !== 'POST') return r.fetch(input, init);
        if (probe === 'fails') return new Response('{}', { status: 503 });
        out += 1;
        return new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () => {
            out -= 1;
            reject(new Error('aborted'));
          });
        });
      };
      const scheduler = createScheduler({ db, probe: async () => true });
      const tmp = { db } as SweepDb;
      const deps = depsOf(tmp, clock, read, [], {
        now: Date.now,
        checkIntervalMs: () => 5 * MINUTE,
      });
      scheduler.register(sweepJob(deps));
      scheduler.register(outboxJob({ db, secrets, now: Date.now }));
      // A limit past the next minute's sweep and outbox runs, so that they too fall beside a probe.
      scheduler.register(llmHealthJob({ db, secrets, now: Date.now, fetch, probeMs: 100_000 }));
      try {
        scheduler.start();
        for (let t = 0; t < 180; t += 1) {
          await vi.advanceTimersByTimeAsync(MINUTE);
          if (out > 0) beside.minutes += 1;
        }
        const jobs = new Map(
          db.orm
            .select()
            .from(schema.job)
            .all()
            .map((j) => [j.id, j.name] as const),
        );
        const runs = db.orm.select().from(schema.jobRun).orderBy(asc(schema.jobRun.id)).all();
        const events = db.orm.select().from(E).orderBy(asc(E.id)).all();
        const deliveries = db.orm.select().from(schema.delivery).all();
        return {
          beside,
          healthRuns: runs.filter((x) => jobs.get(x.jobId) === 'llm-health').length,
          watchPath: {
            reads,
            runs: runs
              .filter((x) => jobs.get(x.jobId) !== 'llm-health')
              .map((x) => [jobs.get(x.jobId), x.status, x.startedAt, x.endedAt]),
            alerts: events.filter((e) => e.kind !== 'system').map((e) => [e.kind, e.createdAt]),
            deliveries: deliveries.map((d) => [d.eventId, d.state, d.attempts, d.acceptedAt]),
          },
        };
      } finally {
        const stopping = scheduler.stop();
        await vi.advanceTimersByTimeAsync(10_000);
        await stopping;
        r.dispose();
      }
    }
    const fails = await threeHours('fails');
    const hangs = await threeHours('hangs');
    expect(hangs.watchPath).toEqual(fails.watchPath);
    // The comparison is of something: reads and whole minutes beside a probe, an alert, a delivery.
    expect(hangs.beside.reads).toBeGreaterThan(5);
    expect(hangs.beside.minutes).toBeGreaterThan(5);
    expect(fails.beside).toEqual({ reads: 0, minutes: 0 });
    expect(hangs.healthRuns).toBe(fails.healthRuns);
    expect(hangs.watchPath.reads.length).toBeGreaterThan(50);
    expect(hangs.watchPath.alerts.length).toBeGreaterThan(0);
    // One is of the notice that all are down.
    expect(hangs.watchPath.deliveries.length).toBeGreaterThan(1);
    // Six hours of the whole server take about 2 s here, and over the usual 5 s on a slow machine.
  }, 30_000);
});

/** A run of the job whose probe is out, and is answered once `release` is called. */
async function probeOut() {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fetch: ProbeFetch = async (input, init) => {
    if (init?.method === 'POST') await held;
    return r.fetch(input, init);
  };
  const health = job({ fetch });
  const running = health.handler(context());
  await vi.waitFor(() => expect(probeRuns()).toHaveLength(1));
  return { health, running, release };
}

describe('a person’s calls that fail while the probe is out', () => {
  // Clean, or after an earlier window that has passed: one more failure then opens the next.
  for (const [before, during] of [
    [0, 3],
    [3, 1],
  ] as const) {
    it(`open the breaker (${before} before, ${during} during): its reply neither closes it nor says "back"`, async () => {
      const id = await downEndpoint();
      await failCalls(before);
      r.clock.advance(15 * MINUTE);
      const { health, running, release } = await probeOut();
      await failCalls(during);
      const opened = breakerColumns(id);
      expect(opened[2]).not.toBeNull();
      release();
      expect(await running).toMatchObject({ notices: 0, down: [id] });
      expect(words()).toEqual(['down']);
      expect(breakerColumns(id)).toEqual(opened);
      expect(await r.service.forRole('planner')?.breaker.isOpen()).toBe(true);
      // The window past, a probe that works ends the outage as ever.
      r.clock.advance(15 * MINUTE);
      expect(await health.handler(context())).toMatchObject({ notices: 1, down: [] });
      expect(words()).toEqual(['down', 'up']);
    });
  }

  it('and are too few to open it: its reply counts, as any call that works', async () => {
    const id = await downEndpoint();
    const { running, release } = await probeOut();
    await failCalls(2);
    release();
    expect(await running).toMatchObject({ notices: 1, down: [] });
    expect(breakerColumns(id)[0]).toBe(0);
  });
});

it('a key changed while the probe is out: the reply is not about the new key', async () => {
  const id = await downEndpoint();
  const { running, release } = await probeOut();
  const row = rowOf(r.db, id);
  if (row === undefined) throw new Error('no row');
  const authEnc = r.secrets.encrypt(OTHER_KEY, keyContext(row));
  r.db.orm.update(T).set({ authEnc }).where(eq(T.id, id)).run();
  release();
  expect(await running).toMatchObject({ notices: 0 });
  expect(words()).toEqual(['down']);
});

it('a clock set back while the probe is out: it ends within its limit, and no earlier than it began', async () => {
  await downEndpoint();
  vi.useFakeTimers({ toFake: ['Date'] });
  const from = performance.now();
  r.route = calls(() => {
    vi.setSystemTime(Date.now() - 60 * MINUTE);
    return { hang: true };
  });
  expect(await job({ probeMs: 100 }).handler(context())).toMatchObject({ notices: 0 });
  // Its limit, and the harness's second of grace: the adapter read its limit from the clock.
  expect(performance.now() - from).toBeLessThan(10_000);
  const [row] = probeRuns();
  expect(row?.budgetHits).toEqual(['deadline']);
  expect(Date.parse(row?.endedAt ?? '') - Date.parse(row?.startedAt ?? '')).toBeGreaterThan(98);
  expect(words()).toEqual(['down']);
});

it('nothing of the key is in the probe’s record, though the server echoes it', async () => {
  await downEndpoint();
  r.route = calls((q) => json({ error: { message: `bad ${q.headers.authorization}` } }, 500));
  await job().handler(context());
  const stored = JSON.stringify(r.db.orm.select().from(schema.runStep).all());
  expect(stored).toContain('bad Bearer');
  expect(stored).not.toContain('Zq8vX2mN4pR7');
});
