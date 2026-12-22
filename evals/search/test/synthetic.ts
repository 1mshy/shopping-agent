// Synthetic search records for the grader tests: invented hosts, prices and times.
import { SearchRecord, type ShownRow, type Unrecordable } from '../lib/record.ts';

const T0 = Date.parse('2026-12-01T10:00:00.000Z');
export const at = (ms: number) => new Date(T0 + ms).toISOString();

export function row(id: number, host: string, amount: number | null, over: Partial<ShownRow> = {}) {
  return {
    listingId: id,
    observationId: id,
    host,
    condition: 'new',
    relation: 'exact',
    decidedBy: 'rules',
    group: 'exact',
    section: 'ranked',
    apart: null,
    price: amount === null ? null : { amountMinor: amount, currency: 'CAD' },
    availability: 'in',
    observedAt: at(5_000),
    exclusions: [],
    ...over,
  } as ShownRow;
}

export const usage = (input: number | null, output: number | null) => ({
  'gen_ai.usage.input_tokens': input,
  'gen_ai.usage.cache_read.input_tokens': input === null ? null : 0,
  'gen_ai.usage.cache_write.input_tokens': input === null ? null : 0,
  'gen_ai.usage.output_tokens': output,
  'gen_ai.usage.reasoning.output_tokens': output === null ? null : 0,
});

export const BODY = {
  model: 'm',
  max_tokens: 10,
  thinking: { type: 'adaptive' },
  messages: [{ role: 'user', content: 'x' }],
};

/** A model run of one call; `nanos` null is an unknown cost. */
export function modelRun(nanos: number | null, startMs = 100, endMs = 2_000) {
  const cost =
    nanos === null
      ? { source: 'none' }
      : { source: 'settings', amountNanos: nanos, currency: 'USD' };
  const tokens = nanos === null ? usage(null, null) : usage(1_000, 100);
  return {
    record: {
      id: 1,
      profileId: 1,
      type: 'fast_search',
      status: 'completed',
      startedAt: at(startMs),
      endedAt: at(endMs),
      budget: {
        maxTurns: 6,
        deadlineMs: 40_000,
        maxInputTokens: 30_000,
        maxSpend: { amountNanos: 30_000_000, currency: 'USD' },
      },
      budgetHits: [],
      turns: 1,
      ...tokens,
      cost,
    },
    steps: [
      {
        'gen_ai.operation.name': 'chat',
        id: 1,
        runId: 1,
        profileId: 1,
        index: 0,
        startedAt: at(startMs),
        endedAt: at(endMs),
        payload: { request: { messages: [{ role: 'user', content: [] }] }, attempts: [{}] },
        role: 'planner',
        promptVersion: 'p.v1',
        'gen_ai.provider.name': 'anthropic_messages',
        'gen_ai.request.model': 'm',
        'gen_ai.response.model': null,
        'gen_ai.response.id': null,
        'gen_ai.response.finish_reasons': [],
        ...tokens,
        cost,
      },
    ],
    stepsNotRecorded: 0,
  };
}

const states = { enabled: true, attempted: true, completed: true, walled: false, timedOut: false };
const counts = { foundUnverified: 0, verified: 0 };
export const catalog = { kind: 'catalog', ...states, ...counts };
export const storeSource = (host: string, over = {}) => ({
  kind: 'store',
  host,
  storeId: null,
  ...states,
  ...counts,
  ...over,
});

export interface Spec {
  readonly query?: string;
  readonly country?: 'CA' | 'US';
  readonly trial?: number;
  readonly rows?: readonly ShownRow[];
  /** The listing id of the headline row; null for none. Default: the first row in a group. */
  readonly headline?: number | null;
  /** The page of a listing id, where it is not `https://<host>/p/<id>`. */
  readonly urls?: Readonly<Record<number, string>>;
  readonly over?: Record<string, unknown>;
}

export function record(spec: Spec = {}): SearchRecord {
  const { query = 'example-p001', country = 'CA', trial = 1 } = spec;
  const rows = spec.rows ?? [row(1, 'a.example', 10_000), row(2, 'b.example', 11_000)];
  const inGroup = (g: string) => rows.filter((r) => r.group === g);
  const first =
    spec.headline === null
      ? undefined
      : rows.find((r) => r.listingId === (spec.headline ?? inGroup('exact')[0]?.listingId));
  const currency = country === 'CA' ? 'CAD' : 'USD';
  const queryId = `${query}.${country.toLowerCase()}`;
  return SearchRecord.parse({
    formatVersion: 2,
    kind: 'search',
    runId: 'test-run',
    key: `${queryId}#${trial}`,
    queryId,
    productId: query,
    category: 'example',
    split: 'dev',
    home: country === 'CA',
    market: { country, currency, language: 'en' },
    trial,
    query: 'Example EX-100',
    startedAt: at(0),
    endedAt: at(10_000),
    wallMs: 10_000,
    status: 'completed',
    cancelRequestedAt: null,
    result: {
      kind: 'ranked',
      rulesOnly: false,
      result: {
        currency,
        headline:
          first === undefined
            ? null
            : { listingId: first.listingId, price: first.price, condition: first.condition },
        groups: {
          exact: inGroup('exact'),
          substitute: inGroup('substitute'),
          used: inGroup('used'),
        },
        apart: rows.filter((r) => r.group === null),
      },
    },
    intent: null,
    coverage: { sources: [catalog, ...rows.map((r) => storeSource(r.host))] },
    expectedSources: ['catalog'],
    listings: rows.map((r) => ({
      listingId: r.listingId,
      observationId: r.listingId,
      url: spec.urls?.[r.listingId] ?? `https://${r.host}/p/${r.listingId}`,
      title: `Example ${r.listingId}`,
      currency: r.price?.currency ?? 'unknown',
      readMethod: 'jsonld',
    })),
    events: rows.map((r, i) => ({
      seq: i + 1,
      event: 'block',
      block: 'store_read',
      host: r.host,
      at: at(1_000),
    })),
    reads: rows.map((r) => ({ host: r.host, state: 'priced' })),
    run: modelRun(300_000),
    wire: [{ at: at(100), body: BODY }],
    requests: { store: 10, storeHosts: 2, catalog: 1 },
    ...spec.over,
  });
}

export const unrecordable = (over: Partial<Unrecordable> = {}): Unrecordable => ({
  formatVersion: 2,
  kind: 'unrecordable',
  runId: 'test-run',
  key: 'example-p001.ca#1',
  queryId: 'example-p001.ca',
  trial: 1,
  at: at(10_000),
  wallMs: null,
  error: 'broken',
  raw: null,
  ...over,
});
