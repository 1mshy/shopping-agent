// Fix round 3 of PR 75: only the record meta's free text (the price note) is scrubbed of the key,
// so a key that holds one of the meta's own words leaves the meta parseable; the edges of the
// carrier-grade NAT range; a switch-off whose request meets a changed row; the trial and miss maps
// forget what is gone.
import { schema } from '@agentic-dasher/db';
import { EndpointKey } from '@agentic-dasher/llm';
import {
  EndpointFigureSource,
  type EndpointPrices,
  EndpointProbeFailure,
  EndpointRecordMeta,
  type EndpointRecordMeta as Meta,
} from '@agentic-dasher/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import type { Trial } from '../../src/llm/breaker.ts';
import { BREAKER_OPEN_MS, createLlmService, LlmError, llmHealthJob } from '../../src/llm/index.ts';
import { checkTarget, priceColumns, scrubMeta } from '../../src/llm/store.ts';
import type { JobContext } from '../../src/scheduler/index.ts';
import {
  endpoints,
  json,
  localEndpoint,
  type Rig,
  rig,
  rowOf,
  signal,
  unreachable,
} from './harness.ts';

let r: Rig;
afterEach(() => r?.dispose());

const T = schema.llmEndpoint;

async function refusal(p: Promise<unknown> | (() => unknown)): Promise<LlmError> {
  let error: unknown = null;
  try {
    await (typeof p === 'function' ? p() : p);
  } catch (e) {
    error = e;
  }
  if (!(error instanceof LlmError)) throw new Error(`expected an LlmError, got ${String(error)}`);
  return error;
}

const context = (): JobContext => ({
  signal: signal(),
  runId: 1,
  reason: 'slot',
  coalescedSlots: 1,
  startedAt: new Date().toISOString(),
  report: () => {},
});

const PRICES: EndpointPrices = {
  currency: 'USD',
  standard: {
    inputNanosPerMTok: 1_000_000_000,
    outputNanosPerMTok: 2_000_000_000,
    cacheReadNanosPerMTok: null,
    cacheWriteNanosPerMTok: null,
  },
  longPrompt: null,
};

describe('item 1: only the price note is scrubbed', () => {
  it('leaves the meta of a key holding "endpoint" parseable, serving and switchable', async () => {
    const key = 'my-endpoint-key-1234';
    r = rig();
    r.route = endpoints({ key });
    const { endpoint } = await r.service.create(localEndpoint({ key }), signal());
    expect(EndpointRecordMeta.safeParse(rowOf(r.db, endpoint.id)?.recordMeta).success).toBe(true);
    expect(r.service.get(endpoint.id).recordMeta?.sources.contextLength).toBe('endpoint');
    // Complete prices in the columns, the meta as the create stored it.
    r.db.orm
      .update(T)
      .set({ ...priceColumns(PRICES), updatedAt: new Date(r.clock.now() + 1).toISOString() })
      .where(eq(T.id, endpoint.id))
      .run();
    expect(r.service.forRole('planner')?.prices).toEqual(PRICES);
    expect(r.service.forRole('planner')?.pricesIncomplete).toBe(false);
    r.service.disable(endpoint.id);
    expect(r.service.enable(endpoint.id, {}).disabledAt).toBeNull();
  });

  it('stores and shows a failed probe-again’s reason under a key holding it', async () => {
    const key = 'unreachable-key-1';
    r = rig();
    r.route = endpoints({ key });
    const { endpoint } = await r.service.create(localEndpoint({ key }), signal());
    r.clock.advance(1000);
    r.route = unreachable;
    const again = await r.service.probe(endpoint.id, signal());
    expect(again.probe.ok).toBe(false);
    const stored = EndpointRecordMeta.parse(rowOf(r.db, endpoint.id)?.recordMeta);
    expect(stored.lastProbe).toEqual({
      ok: false,
      reason: 'unreachable',
      at: again.endpoint.updatedAt,
    });
    expect(r.service.get(endpoint.id).recordMeta?.lastProbe).toEqual(stored.lastProbe);
    expect(again.endpoint.recordMeta?.lastProbe).toEqual(stored.lastProbe);
  });

  const base: Meta = {
    sources: { contextLength: null, maxOutputTokens: null, prices: null },
    prices: { incomplete: false, note: null },
    editedByHand: { capabilities: false, prices: false },
    lastProbe: { ok: true, at: '2026-12-16T10:20:30.000Z' },
  };
  const metas: [string, Meta][] = [
    ...EndpointFigureSource.options.map((s): [string, Meta] => [
      s,
      { ...base, sources: { contextLength: s, maxOutputTokens: s, prices: s } },
    ]),
    ...EndpointProbeFailure.options.map((reason): [string, Meta] => [
      reason,
      { ...base, lastProbe: { ok: false, reason, at: '2026-12-16T10:20:30.000Z' } },
    ]),
    ['2026-12-16T10:20:30.000Z', base],
  ];

  for (const [value, meta] of metas) {
    it(`leaves a meta holding "${value}" as it is under a key that holds it`, async () => {
      const key = `k-${value}-k`;
      expect(scrubMeta(meta, new EndpointKey(key))).toEqual(meta);
      r = rig();
      r.route = endpoints({ key });
      const { endpoint } = await r.service.create(localEndpoint({ key }), signal());
      r.db.orm
        .update(T)
        .set({ recordMeta: meta, ...priceColumns(PRICES), updatedAt: '2026-12-16T10:20:31.000Z' })
        .where(eq(T.id, endpoint.id))
        .run();
      expect(r.service.get(endpoint.id).recordMeta).toEqual(meta);
      expect(r.service.forRole('planner')?.prices).toEqual(PRICES);
    });
  }

  it('still scrubs the note', () => {
    const key = 'my-endpoint-key-1234';
    const meta = { ...base, prices: { incomplete: true, note: `a fee of ${key} USD` } };
    expect(scrubMeta(meta, new EndpointKey(key)).prices.note).toBe('a fee of [REDACTED] USD');
  });
});

describe('item 2: the edges of 100.64.0.0/10 with a key over http', () => {
  it('accepts the range and refuses its neighbours', () => {
    for (const [host, ok] of [
      ['100.63.255.255', false],
      ['100.64.0.0', true],
      ['100.127.255.255', true],
      ['100.128.0.0', false],
    ] as const) {
      const run = () => checkTarget('chat_completions', `http://${host}/v1`, true);
      if (ok) expect(run, host).not.toThrow();
      else expect(run, host).toThrow(/plain http/);
    }
  });
});

describe('item 2: a probe that fails while the row changes, with a switch-off', () => {
  it('is refused as a conflict and the switch-off is not applied', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    let changed = false;
    r.route = () => {
      if (!changed) {
        changed = true;
        r.clock.advance(1);
        r.service.editRecord(endpoint.id, { prices: null });
      }
      return json({ error: { message: 'busy' } }, 503);
    };
    const changedRow = () => rowOf(r.db, endpoint.id);
    const e = await refusal(
      r.service.update(endpoint.id, { key: 'sk-test-another-key-0', enable: false }, signal()),
    );
    expect(e.code).toBe('conflict');
    expect(changedRow()?.disabledAt).toBeNull();
    expect(r.service.forRole('planner')?.endpointId).toBe(endpoint.id);
  });
});

describe('item 3: the maps forget what is gone', () => {
  it('drops a removed endpoint’s trials, and only its own', async () => {
    r = rig();
    const trials = new Map<string, Trial>();
    const service = createLlmService({
      db: r.db,
      secrets: r.secrets,
      now: r.clock.now,
      fetch: r.fetch,
      prefillFetch: r.prefillFetch,
      log: () => {},
      trials,
    });
    const a = (await service.create(localEndpoint(), signal())).endpoint;
    const other = (await service.create(localEndpoint({ role: 'chat', name: 'C' }), signal()))
      .endpoint;
    const b = service.forRole('planner')?.breaker;
    service.forRole('chat');
    for (let i = 0; i < 3; i++) await b?.recordFailure('server_error');
    r.clock.advance(BREAKER_OPEN_MS);
    expect(await b?.isOpen()).toBe(false);
    await service.update(a.id, { model: 'other-model' }, signal());
    service.forRole('planner');
    expect(trials.size).toBe(3);
    service.remove(a.id);
    expect([...trials.keys()].map((k) => JSON.parse(k)[0])).toEqual([other.id]);
  });

  it('drops the miss count of a connection no longer read', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const misses = new Map<string, number>();
    const job = llmHealthJob({
      db: r.db,
      secrets: r.secrets,
      now: r.clock.now,
      fetch: r.fetch,
      misses,
    });
    r.route = unreachable;
    await job.handler(context());
    expect(misses.size).toBe(1);
    r.route = endpoints();
    await r.service.update(endpoint.id, { model: 'other-model' }, signal());
    r.route = unreachable;
    await job.handler(context());
    expect(misses.size).toBe(1);
    r.service.remove(endpoint.id);
    await job.handler(context());
    expect(misses.size).toBe(0);
  });
});
