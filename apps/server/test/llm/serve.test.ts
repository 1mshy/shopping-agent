// What later units get for a role (requirement 7) and the persisted circuit breaker (8).
import type { RunEndpoint } from '@agentic-dasher/agent';
import { openDatabase, schema } from '@agentic-dasher/db';
import { EndpointKey, type WireRequest } from '@agentic-dasher/llm';
import { afterEach, describe, expect, it } from 'vitest';
import { BREAKER_FAILURES, BREAKER_OPEN_MS } from '../../src/llm/index.ts';
import {
  claude,
  endpoints,
  KEY,
  LOCAL_BASE,
  leaks,
  localEndpoint,
  OTHER_KEY,
  type Rig,
  rig,
  rowOf,
  sent,
  signal,
} from './harness.ts';

let r: Rig;
afterEach(() => r?.dispose());

const request = (): WireRequest => ({
  system: [],
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Say ready.' }] }],
  tools: [],
  toolChoice: { type: 'auto' },
  output: null,
  effort: 'low',
  maxOutputTokens: 16,
  cachePrefix: false,
  signal: signal(),
  deadlineAt: Date.now() + 10_000,
});

describe('the endpoint for a role (requirement 7)', () => {
  it('is null when no usable endpoint serves the role', async () => {
    r = rig();
    expect(r.service.forRole('planner')).toBeNull();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    r.service.disable(endpoint.id);
    expect(r.service.forRole('planner')).toBeNull();
  });

  it('says when that is because the stored key does not decrypt', async () => {
    r = rig();
    expect(r.service.keyUnreadable('planner')).toBe(false);
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    expect(r.service.keyUnreadable('planner')).toBe(false);
    const moved = rig({ temp: r.temp, secretKey: new Uint8Array(32).fill(9) });
    expect(moved.service.forRole('planner')).toBeNull();
    expect(moved.service.keyUnreadable('planner')).toBe(true);
    expect(moved.service.keyUnreadable('judge')).toBe(false);
    moved.service.disable(endpoint.id);
    expect(moved.service.keyUnreadable('planner')).toBe(false);
  });

  it('holds the adapter, record, prices and breaker in the shape the harness takes, the key opaque', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const served = r.service.forRole('planner');
    if (served === null) throw new Error('no endpoint');
    const asRun: RunEndpoint = served;
    expect(asRun.role).toBe('planner');
    expect(served.endpointId).toBe(endpoint.id);
    expect(served.wire).toBe('chat_completions');
    expect(served.adapter.wire).toBe('chat_completions');
    expect(served.model).toBe(endpoint.model);
    expect(served.capabilities).toEqual(endpoint.capabilities);
    expect(served.prices).toEqual(endpoint.prices);
    expect(served.endpoint.baseUrl).toBe(LOCAL_BASE);
    expect(served.endpoint.key).toBeInstanceOf(EndpointKey);
    expect(leaks(JSON.stringify(served), KEY)).toBe(false);
    expect(leaks(String(served.endpoint.key), KEY)).toBe(false);
    // The adapter speaks to the stored base URL with the stored key, through the service's fetch.
    const before = sent(r).length;
    const result = await served.adapter.call(served.endpoint, request());
    expect(result.ok).toBe(true);
    const call = sent(r)[before];
    expect(call?.url).toBe(`${LOCAL_BASE}/chat/completions`);
    expect(call?.headers.authorization).toBe(`Bearer ${KEY}`);
  });

  it('builds the Messages adapter for a Messages endpoint', async () => {
    r = rig();
    await r.service.create(claude(), signal());
    expect(r.service.forRole('judge')?.adapter.wire).toBe('anthropic_messages');
  });

  it('is cached until the row changes, so a key change takes effect at once', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const first = r.service.forRole('planner');
    expect(r.service.forRole('planner')).toBe(first);
    r.route = endpoints({ key: OTHER_KEY });
    await r.service.update(endpoint.id, { key: OTHER_KEY }, signal());
    const second = r.service.forRole('planner');
    expect(second).not.toBe(first);
    expect(second?.endpoint.key?.equals(new EndpointKey(OTHER_KEY))).toBe(true);
    // Two changes within one millisecond still change what is served.
    r.service.editRecord(endpoint.id, { prices: null });
    const third = r.service.forRole('planner');
    r.service.editRecord(endpoint.id, {
      prices: {
        currency: 'USD',
        standard: {
          inputNanosPerMTok: 1,
          outputNanosPerMTok: 1,
          cacheReadNanosPerMTok: null,
          cacheWriteNanosPerMTok: null,
        },
        longPrompt: null,
      },
    });
    expect(r.service.forRole('planner')?.prices?.standard.inputNanosPerMTok).toBe(1);
    expect(third?.prices).toBeNull();
  });
});

describe('the circuit breaker (requirement 8)', () => {
  async function served(rr: Rig) {
    const { endpoint } = await rr.service.create(localEndpoint(), signal());
    const s = rr.service.forRole('planner');
    if (s === null) throw new Error('no endpoint');
    return { id: endpoint.id, breaker: s.breaker };
  }

  it(`opens after ${BREAKER_FAILURES} consecutive failures for ${BREAKER_OPEN_MS / 1000} s, and a success closes it`, async () => {
    r = rig();
    expect([BREAKER_FAILURES, BREAKER_OPEN_MS]).toEqual([3, 300_000]);
    const { id, breaker } = await served(r);
    await breaker.recordFailure('server_error');
    await breaker.recordFailure('timeout');
    expect(await breaker.isOpen()).toBe(false);
    await breaker.recordSuccess();
    expect(rowOf(r.db, id)?.consecutiveFailures).toBe(0);
    for (const kind of ['network', 'auth', 'not_found'] as const) await breaker.recordFailure(kind);
    expect(await breaker.isOpen()).toBe(true);
    const row = rowOf(r.db, id);
    expect(row?.consecutiveFailures).toBe(3);
    expect(row?.breakerOpenUntil).toBe(new Date(r.clock.now() + 300_000).toISOString());
    expect(r.service.get(id).breakerOpenUntil).toBe(row?.breakerOpenUntil);
    r.clock.advance(299_999);
    expect(await breaker.isOpen()).toBe(true);
    r.clock.advance(1);
    expect(await breaker.isOpen()).toBe(false);
    // The trial call fails: open again.
    await breaker.recordFailure('server_error');
    expect(await breaker.isOpen()).toBe(true);
    await breaker.recordSuccess();
    expect(await breaker.isOpen()).toBe(false);
    expect(rowOf(r.db, id)).toMatchObject({ consecutiveFailures: 0, breakerOpenUntil: null });
  });

  it('counts whatever the harness reports, without deciding again what is evidence', async () => {
    r = rig();
    const { breaker } = await served(r);
    for (const kind of ['rate_limited', 'bad_request', 'aborted'] as const)
      await breaker.recordFailure(kind);
    expect(await breaker.isOpen()).toBe(true);
  });

  it('holds across a restart: open until the stored instant', async () => {
    r = rig();
    const { breaker } = await served(r);
    for (let i = 0; i < 3; i++) await breaker.recordFailure('network');
    const again = rig({ temp: r.temp });
    again.clock.t = r.clock.t + 60_000;
    expect(await again.service.forRole('planner')?.breaker.isOpen()).toBe(true);
    expect(again.service.health().planner).toEqual({ configured: true, breakerOpen: true });
    again.clock.t = r.clock.t + 300_000;
    expect(await again.service.forRole('planner')?.breaker.isOpen()).toBe(false);
  });

  it('opens once when three calls fail at once, and is not pushed out by later failures', async () => {
    r = rig();
    const { id, breaker } = await served(r);
    await Promise.all([1, 2, 3, 4, 5].map(() => breaker.recordFailure('server_error')));
    expect(rowOf(r.db, id)?.consecutiveFailures).toBe(5);
    expect(rowOf(r.db, id)?.breakerOpenUntil).toBe(new Date(r.clock.now() + 300_000).toISOString());
    expect(r.logs.filter((l) => l.includes('breaker_opened'))).toHaveLength(1);
    r.clock.advance(10_000);
    await breaker.recordFailure('server_error');
    expect(rowOf(r.db, id)?.breakerOpenUntil).toBe(
      new Date(r.clock.now() - 10_000 + 300_000).toISOString(),
    );
  });

  it('drops a write that cannot get the lock quickly, logs it by code, and reads what it holds', async () => {
    r = rig();
    const { id, breaker } = await served(r);
    const other = openDatabase(r.temp.file);
    other.exec('BEGIN IMMEDIATE');
    try {
      const started = performance.now();
      for (let i = 0; i < 3; i++) await breaker.recordFailure('server_error');
      expect(performance.now() - started).toBeLessThan(2_500);
      expect(r.logs.filter((l) => l.includes('breaker_write_dropped'))).toHaveLength(3);
      // The database still says closed; the process holds what it was told.
      expect(rowOf(r.db, id)?.consecutiveFailures).toBe(0);
      expect(await breaker.isOpen()).toBe(true);
    } finally {
      other.exec('ROLLBACK');
      other.close();
    }
    await breaker.recordSuccess();
    expect(await breaker.isOpen()).toBe(false);
    expect(r.db.orm.select().from(schema.llmEndpoint).all()[0]?.consecutiveFailures).toBe(0);
  });

  it('is reset when the endpoint is pointed somewhere else', async () => {
    r = rig();
    const { id, breaker } = await served(r);
    for (let i = 0; i < 3; i++) await breaker.recordFailure('network');
    await r.service.update(id, { key: KEY }, signal());
    expect(rowOf(r.db, id)).toMatchObject({ consecutiveFailures: 0, breakerOpenUntil: null });
  });
});
