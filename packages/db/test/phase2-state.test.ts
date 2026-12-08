// Migration 0010: the state Phase 2 persists (the LLM endpoint's wire, name, prices and circuit
// breaker; the search run's input, market and times; the search event log the SSE reconnect route
// replays; the web-search query cache and per-engine token buckets). Realistic rows round-trip and
// parse with the contracts in @agentic-dasher/shared, every rule the SQL states refuses a row that
// breaks it, and the access paths the Phase 2 units rely on use their indexes.
import {
  CountryCode,
  foldStream,
  LanguageTag,
  LlmEndpointRole,
  LlmWire,
  NanoMoney,
  SearchRunStatus,
  StreamEvent,
} from '@agentic-dasher/shared';
import { asc, eq, gt, type SQL, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { type Database, schema } from '../src/index.ts';
import { migratedDb, refusal, rows, searchEvents, seed, T0, T1 } from './fixtures.ts';

const T2 = '2026-11-17T09:45:00.000Z';

let db: Database;
beforeEach(() => {
  db = migratedDb();
  seed(db);
});

const text = (value: string): SQL => sql`${value}`;

type EndpointRow = typeof schema.llmEndpoint.$inferInsert;
type SearchRunRow = typeof schema.searchRun.$inferInsert;
type SearchEventRow = typeof schema.searchEvent.$inferInsert;

const endpoint = (e: Record<string, unknown>) => () =>
  db.orm
    .insert(schema.llmEndpoint)
    .values({ ...rows.llmEndpoint, ...e } as EndpointRow)
    .run();

/** An endpoint with no price known: no currency, no card. */
const unpriced = {
  priceCurrency: null,
  inputPriceNanosPerMtok: null,
  outputPriceNanosPerMtok: null,
  cacheReadPriceNanosPerMtok: null,
  cacheWritePriceNanosPerMtok: null,
  tier2ThresholdTokens: null,
  tier2InputPriceNanosPerMtok: null,
  tier2OutputPriceNanosPerMtok: null,
  tier2CacheReadPriceNanosPerMtok: null,
  tier2CacheWritePriceNanosPerMtok: null,
} as const;

const search = (r: Record<string, unknown>) => () =>
  db.orm
    .insert(schema.searchRun)
    .values({ ...rows.searchRun, ...r } as SearchRunRow)
    .run();

/** A search saved first (S§2.9): queued, nothing interpreted, run or found yet. */
const queued = {
  intent: null,
  status: 'queued',
  coverage: null,
  result: null,
  runId: null,
  endedAt: null,
} as const;

const logEvent = (e: Record<string, unknown>) => () =>
  db.orm
    .insert(schema.searchEvent)
    .values({ ...searchEvents[0], ...e } as SearchEventRow)
    .run();

const cache = (c: Record<string, unknown>) => () =>
  db.orm
    .insert(schema.searchQueryCache)
    .values({ ...rows.searchQueryCache, ...c } as typeof schema.searchQueryCache.$inferInsert)
    .run();

const bucket = (b: Record<string, unknown>) => () =>
  db.orm
    .insert(schema.searchEngineBucket)
    .values({ ...rows.searchEngineBucket, ...b } as typeof schema.searchEngineBucket.$inferInsert)
    .run();

/** Rebuilds the SSE event a log row stands for: its event, its seq and its payload's fields. */
function toStreamEvent(r: typeof schema.searchEvent.$inferSelect) {
  return { event: r.event, seq: r.seq, ...(r.payload as Record<string, unknown>) };
}

function plan(query: SQL): string {
  return db.orm
    .all<{ detail: string }>(sql`explain query plan ${query}`)
    .map((p) => p.detail)
    .join(' ');
}

describe('round trip (0010)', () => {
  it('llm_endpoint: wire, name, two rate cards, probe time and a closed breaker', () => {
    endpoint({})();
    const [back] = db.orm.select().from(schema.llmEndpoint).all();
    expect(back).toEqual(rows.llmEndpoint);
    expect(LlmWire.parse(back?.wire)).toBe('anthropic_messages');
    expect(LlmEndpointRole.parse(back?.role)).toBe('judge');
    // Each price is an amount of nano-units in its currency, as a run's cost is (S§4.4).
    for (const amountNanos of [back?.inputPriceNanosPerMtok, back?.tier2OutputPriceNanosPerMtok]) {
      expect(NanoMoney.parse({ amountNanos, currency: back?.priceCurrency })).toEqual({
        amountNanos,
        currency: 'USD',
      });
    }
  });

  it('llm_endpoint: unknown prices are null, never zero; a genuine zero price is a price', () => {
    endpoint({
      id: 2,
      role: 'planner',
      ...unpriced,
      capabilities: null,
      capabilitiesProbedAt: null,
    })();
    endpoint({
      id: 3,
      role: 'chat',
      ...unpriced,
      priceCurrency: 'USD',
      inputPriceNanosPerMtok: 0,
      outputPriceNanosPerMtok: 0,
    })();
    const back = db.orm.select().from(schema.llmEndpoint).orderBy(asc(schema.llmEndpoint.id)).all();
    expect(
      back.map((e) => [e.priceCurrency, e.inputPriceNanosPerMtok, e.cacheReadPriceNanosPerMtok]),
    ).toEqual([
      [null, null, null],
      ['USD', 0, null],
    ]);
  });

  it('llm_endpoint: a billing currency stands without a settings price', () => {
    // A provider that reports its own cost needs no settings price, and the cost is read in the
    // endpoint's currency (S§5.7 Cost).
    endpoint({ ...unpriced, priceCurrency: 'USD' })();
    const [back] = db.orm.select().from(schema.llmEndpoint).all();
    expect([back?.priceCurrency, back?.inputPriceNanosPerMtok]).toEqual(['USD', null]);
  });

  it('llm_endpoint: the breaker opens after failures and closes on a success', () => {
    endpoint({})();
    const set = (s: Partial<EndpointRow>) =>
      db.orm.update(schema.llmEndpoint).set(s).where(eq(schema.llmEndpoint.id, 1)).run();
    set({ consecutiveFailures: 1, lastFailureAt: T1 });
    set({
      consecutiveFailures: 3,
      lastFailureAt: T2,
      breakerOpenUntil: '2026-11-17T09:50:00.000Z',
    });
    // The trial call after the open period succeeds: count back to 0, the breaker closed, the
    // latest failure kept.
    set({ consecutiveFailures: 0, breakerOpenUntil: null, updatedAt: T2 });
    expect(db.orm.select().from(schema.llmEndpoint).get()).toMatchObject({
      consecutiveFailures: 0,
      lastFailureAt: T2,
      breakerOpenUntil: null,
    });
  });

  it('search_run: what the user typed, the market, its times; and a search saved first', () => {
    search({})();
    search({ id: 2, ...queued, input: 'https://shop.example.ca/products/wh-1000xm5' })();
    const [done, saved] = db.orm
      .select()
      .from(schema.searchRun)
      .orderBy(asc(schema.searchRun.id))
      .all();
    expect(done).toEqual(rows.searchRun);
    expect(CountryCode.parse(done?.country)).toBe('CA');
    expect(LanguageTag.parse(done?.language)).toBe('en-CA');
    expect(SearchRunStatus.parse(saved?.status)).toBe('queued');
    expect(saved).toMatchObject({
      intent: null,
      runId: null,
      endedAt: null,
      cancelRequestedAt: null,
    });
  });

  it('search_run: the cancel door asks a running search to stop, and it ends cancelled', () => {
    search({ ...queued, status: 'running' })();
    const set = (s: Partial<SearchRunRow>) =>
      db.orm.update(schema.searchRun).set(s).where(eq(schema.searchRun.id, 1)).run();
    set({ cancelRequestedAt: '2026-11-17T10:00:05.000Z' });
    set({ status: 'cancelled', endedAt: '2026-11-17T10:00:05.120Z' });
    expect(db.orm.select().from(schema.searchRun).get()).toMatchObject({
      status: 'cancelled',
      cancelRequestedAt: '2026-11-17T10:00:05.000Z',
    });
  });

  it('search_event: the log replays as the stream it was, whole or after a last id', () => {
    search({})();
    db.orm.insert(schema.searchEvent).values(searchEvents).run();
    const back = db.orm
      .select()
      .from(schema.searchEvent)
      .where(eq(schema.searchEvent.searchRunId, 1))
      .orderBy(asc(schema.searchEvent.seq))
      .all();
    expect(back).toEqual(searchEvents);
    const events = back.map(toStreamEvent);
    for (const e of events) expect(StreamEvent.parse(e)).toEqual(e);
    const folded = foldStream(events);
    expect(folded.ok && folded.end?.status).toBe('completed');

    // The reconnect route: every event after the client's Last-Event-ID.
    const after = db.orm
      .select()
      .from(schema.searchEvent)
      .where(sql`${schema.searchEvent.searchRunId} = 1 and ${gt(schema.searchEvent.seq, 1)}`)
      .orderBy(asc(schema.searchEvent.seq))
      .all();
    expect(after.map((r) => r.seq)).toEqual([2, 3]);
  });

  it('search_query_cache and search_engine_bucket: written, read, refreshed', () => {
    cache({})();
    bucket({})();
    expect(db.orm.select().from(schema.searchQueryCache).all()).toEqual([rows.searchQueryCache]);
    expect(db.orm.select().from(schema.searchEngineBucket).all()).toEqual([
      rows.searchEngineBucket,
    ]);
    // Operational state: a refresh rewrites the entry, a TooManyRequests sets the back-off.
    db.orm
      .update(schema.searchQueryCache)
      .set({ results: [], engines: ['brave'], fetchedAt: T2 })
      .where(eq(schema.searchQueryCache.id, 1))
      .run();
    db.orm
      .update(schema.searchEngineBucket)
      .set({ tokens: 0, refilledAt: T1, backoffUntil: '2026-11-17T09:40:00.250Z' })
      .run();
    expect(db.orm.select().from(schema.searchQueryCache).get()?.engines).toEqual(['brave']);
    expect(db.orm.select().from(schema.searchEngineBucket).get()?.tokens).toBe(0);
    // The same query asked under another market is another entry.
    cache({ id: 2, country: 'US', language: 'en-US' })();
    expect(db.orm.select().from(schema.searchQueryCache).all()).toHaveLength(2);
  });
});

describe('rules SQL enforces (0010)', () => {
  const refusals: [string, () => unknown, RegExp][] = [
    // llm_endpoint: a new endpoint states what a NOT NULL column would (trigger)
    ['a new endpoint without its wire', endpoint({ wire: null }), /states its wire/],
    ['a new endpoint without its name', endpoint({ name: null }), /states its wire/],
    ['a new endpoint without its creation time', endpoint({ createdAt: null }), /states its wire/],
    ['a new endpoint without its update time', endpoint({ updatedAt: null }), /states its wire/],
    [
      'a new endpoint without a failure count',
      endpoint({ consecutiveFailures: null }),
      /states its wire/,
    ],
    ['an empty wire', endpoint({ wire: '' }), /CHECK constraint failed: wire/],
    ['an empty name', endpoint({ name: '' }), /CHECK constraint failed: name/],
    [
      'a creation time SQLite cannot parse',
      endpoint({ createdAt: '2026-11-17' }),
      /CHECK constraint failed: strftime/,
    ],
    [
      'an update before the creation',
      endpoint({ updatedAt: '2026-11-17T08:00:00.000Z' }),
      /llm_endpoint_times/,
    ],
    [
      'a switch-off before the creation',
      endpoint({ disabledAt: '2026-11-17T08:00:00.000Z' }),
      /llm_endpoint_times/,
    ],
    // Prices (S§5.7 Cost)
    [
      'a lower-case price currency',
      endpoint({ priceCurrency: 'usd' }),
      /CHECK constraint failed: price_currency/,
    ],
    [
      'a price without its currency',
      endpoint({ ...unpriced, inputPriceNanosPerMtok: 1 }),
      /llm_endpoint_price_currency/,
    ],
    [
      'a negative price',
      endpoint({ outputPriceNanosPerMtok: -1 }),
      /CHECK constraint failed: output_price_nanos_per_mtok/,
    ],
    [
      'a fractional price',
      endpoint({ inputPriceNanosPerMtok: 0.5 }),
      /cannot store REAL value in INTEGER column/,
    ],
    [
      'a second card without its threshold',
      endpoint({ tier2ThresholdTokens: null }),
      /llm_endpoint_second_card/,
    ],
    [
      'a second card missing a price',
      endpoint({ tier2CacheReadPriceNanosPerMtok: null }),
      /llm_endpoint_second_card/,
    ],
    [
      'a threshold without a second card',
      endpoint({
        ...unpriced,
        priceCurrency: 'USD',
        inputPriceNanosPerMtok: 1,
        tier2ThresholdTokens: 100_000,
      }),
      /llm_endpoint_second_card/,
    ],
    [
      'a second card beside an incomplete first',
      endpoint({ cacheWritePriceNanosPerMtok: null }),
      /llm_endpoint_second_card/,
    ],
    [
      'a threshold of no tokens',
      endpoint({ tier2ThresholdTokens: 0 }),
      /CHECK constraint failed: tier2_threshold_tokens/,
    ],
    // Capability probe and circuit breaker (S§5.7)
    ['a probe time with no capabilities', endpoint({ capabilities: null }), /llm_endpoint_probe/],
    [
      'a negative failure count',
      endpoint({ consecutiveFailures: -1 }),
      /CHECK constraint failed: consecutive_failures/,
    ],
    [
      'failures without the latest failure time',
      endpoint({ consecutiveFailures: 2 }),
      /llm_endpoint_breaker/,
    ],
    [
      'an open breaker with no failure',
      endpoint({ lastFailureAt: T1, breakerOpenUntil: T2 }),
      /llm_endpoint_breaker/,
    ],
    [
      'an open breaker that closes before the failure that opened it',
      endpoint({ consecutiveFailures: 3, lastFailureAt: T2, breakerOpenUntil: T1 }),
      /llm_endpoint_breaker/,
    ],
    [
      'a breaker time SQLite cannot parse',
      endpoint({ consecutiveFailures: 3, lastFailureAt: T1, breakerOpenUntil: 'in 300 s' }),
      /CHECK constraint failed: strftime/,
    ],
    [
      'two endpoints in use for one role',
      () => {
        endpoint({})();
        endpoint({ id: 2, name: 'Another judge' })();
      },
      /UNIQUE constraint failed: llm_endpoint.role/,
    ],
    // search_run: save first with what the user typed and the market (trigger)
    ['a new search without its input', search({ input: null }), /input, creation time and market/],
    [
      'a new search without its creation time',
      search({ createdAt: null, endedAt: null }),
      /input, creation time and market/,
    ],
    [
      'a new search without its market',
      search({ country: null, currency: null, language: null }),
      /input, creation time and market/,
    ],
    ['an empty input', search({ input: '' }), /CHECK constraint failed: input/],
    [
      'an input longer than 4096 characters',
      search({ input: 'x'.repeat(4097) }),
      /CHECK constraint failed: input/,
    ],
    ['a lower-case country', search({ country: 'ca' }), /CHECK constraint failed: country/],
    ['a country name', search({ country: 'Canada' }), /CHECK constraint failed: country/],
    ['a lower-case currency', search({ currency: 'cad' }), /CHECK constraint failed: currency/],
    ['an empty language', search({ language: '' }), /CHECK constraint failed: language/],
    ['a market without its language', search({ language: null }), /search_run_market/],
    ['a market without its currency', search({ currency: null }), /search_run_market/],
    ['a finished search with no end', search({ endedAt: null }), /search_run_times/],
    ['a queued search with an end', search({ ...queued, endedAt: T1 }), /search_run_times/],
    ['a running search with an end', search({ status: 'running' }), /search_run_times/],
    [
      'an end before the search was saved',
      search({ endedAt: '2026-11-17T09:00:00.000Z' }),
      /search_run_times/,
    ],
    [
      'a cancel asked before the search was saved',
      search({ ...queued, status: 'running', cancelRequestedAt: '2026-11-17T09:00:00.000Z' }),
      /search_run_times/,
    ],
    [
      'a creation time SQLite cannot parse',
      search({ ...queued, createdAt: 'yesterday' }),
      /CHECK constraint failed: strftime/,
    ],
    // search_event: the log of a run's stream (S§5.6)
    [
      'an event of another profile’s run',
      () => {
        search({})();
        logEvent({ profileId: 2 })();
      },
      /FOREIGN KEY constraint failed/,
    ],
    ['an event of a run that does not exist', logEvent({}), /FOREIGN KEY constraint failed/],
    [
      'a sequence that does not start at 1',
      () => {
        search({})();
        logEvent({ seq: 2 })();
      },
      /numbered from 1/,
    ],
    [
      'a gap in the sequence',
      () => {
        search({})();
        logEvent({})();
        logEvent({ id: 2, seq: 3 })();
      },
      /numbered from 1/,
    ],
    [
      'an event after the end',
      () => {
        search({})();
        db.orm.insert(schema.searchEvent).values(searchEvents).run();
        logEvent({ id: 4, seq: 4 })();
      },
      /numbered from 1/,
    ],
    [
      'a second event with one seq',
      () => {
        search({})();
        logEvent({})();
        logEvent({ id: 2 })();
      },
      /never replaced/,
    ],
    [
      'a seq of 0',
      () => {
        search({})();
        logEvent({ seq: 0 })();
      },
      /CHECK constraint failed: seq/,
    ],
    [
      'an event that is not block, patch or end',
      () => {
        search({})();
        logEvent({ event: 'progress' })();
      },
      /CHECK constraint failed: event/,
    ],
    [
      'a payload that is not an object',
      () => {
        search({})();
        logEvent({ payload: [] })();
      },
      /CHECK constraint failed: json_valid\(payload_json\)/,
    ],
    [
      'a JSON5 payload',
      () => {
        search({})();
        logEvent({ payload: text('{blockId: 1}') })();
      },
      /CHECK constraint failed: json_valid\(payload_json\)|malformed JSON/,
    ],
    [
      'an event time SQLite cannot parse',
      () => {
        search({})();
        logEvent({ createdAt: '2026-11-17T10:00:00Z' })();
      },
      /CHECK constraint failed: strftime/,
    ],
    // search_query_cache (S§5.3: 24 h per normalised query)
    [
      'a second entry for one provider, query and market',
      () => {
        cache({})();
        cache({ id: 2 })();
      },
      /UNIQUE constraint failed: search_query_cache.provider, search_query_cache.query_key, search_query_cache.country, search_query_cache.language/,
    ],
    ['an empty provider', cache({ provider: '' }), /CHECK constraint failed: provider/],
    ['an empty query', cache({ queryKey: '' }), /CHECK constraint failed: query_key/],
    ['a cached country name', cache({ country: 'Canada' }), /CHECK constraint failed: country/],
    ['a cached empty language', cache({ language: '' }), /CHECK constraint failed: language/],
    [
      'results that are not a list',
      cache({ results: {} }),
      /CHECK constraint failed: json_valid\(results_json\)/,
    ],
    [
      'engines that are not a list',
      cache({ engines: 'duckduckgo' }),
      /CHECK constraint failed: json_valid\(engines_json\)/,
    ],
    [
      'a fetch time SQLite cannot parse',
      cache({ fetchedAt: 'today' }),
      /CHECK constraint failed: strftime/,
    ],
    // search_engine_bucket (S§5.3: token bucket per engine, 600 s back-off)
    ['a negative bucket level', bucket({ tokens: -1 }), /CHECK constraint failed: tokens/],
    [
      'a fractional bucket level',
      bucket({ tokens: 1.5 }),
      /cannot store REAL value in INTEGER column/,
    ],
    ['an empty engine name', bucket({ engine: '' }), /CHECK constraint failed: engine/],
    [
      'a second bucket for one engine',
      () => {
        bucket({})();
        bucket({})();
      },
      /UNIQUE constraint failed: search_engine_bucket.engine/,
    ],
    [
      'a refill time SQLite cannot parse',
      bucket({ refilledAt: '' }),
      /CHECK constraint failed: strftime/,
    ],
    [
      'a back-off SQLite cannot parse',
      bucket({ backoffUntil: '600' }),
      /CHECK constraint failed: strftime/,
    ],
  ];

  it.each(refusals)('refuses %s', (_, act, message) => {
    expect(refusal(act)).toMatch(message);
  });

  it('keeps the role free for a new endpoint once the old one is switched off', () => {
    endpoint({})();
    db.orm.update(schema.llmEndpoint).set({ disabledAt: T2, updatedAt: T2 }).run();
    endpoint({ id: 2, name: 'Another judge' })();
    // Each role has its own slot.
    endpoint({ id: 3, role: 'planner' })();
    expect(db.orm.select().from(schema.llmEndpoint).all()).toHaveLength(3);
  });
});

describe('the search event log is append-only and goes with its run', () => {
  beforeEach(() => {
    search({})();
    db.orm.insert(schema.searchEvent).values(searchEvents).run();
  });

  it('refuses an update and a delete while its run exists', () => {
    expect(
      refusal(() => db.exec(`UPDATE search_event SET created_at = '${T0}' WHERE id = 1`)),
    ).toMatch(/append-only/);
    expect(refusal(() => db.exec('DELETE FROM search_event WHERE id = 3'))).toMatch(/kept/);
    expect(db.orm.select().from(schema.searchEvent).all()).toHaveLength(3);
  });

  it('is deleted with its run', () => {
    db.orm.delete(schema.searchRun).where(eq(schema.searchRun.id, 1)).run();
    expect(db.orm.select().from(schema.searchEvent).all()).toEqual([]);
  });

  it('numbers each run on its own', () => {
    search({ id: 2 })();
    logEvent({ id: 4, searchRunId: 2 })();
    expect(
      db.orm.select().from(schema.searchEvent).where(eq(schema.searchEvent.searchRunId, 2)).all(),
    ).toHaveLength(1);
  });
});

describe('access paths (0010)', () => {
  it('finds the endpoint in use for a role by its partial index', () => {
    expect(
      plan(sql`select * from llm_endpoint where role = 'judge' and disabled_at is null`),
    ).toMatch(/USING INDEX llm_endpoint_role_idx/);
  });

  it('replays a run’s events after a last id by the (run, seq) key', () => {
    expect(
      plan(sql`select * from search_event where search_run_id = 1 and seq > 1 order by seq`),
    ).toMatch(/SEARCH search_event USING INDEX \S+ \(search_run_id=\? AND seq>\?\)/);
  });

  it('looks a query up by provider, query and market, and finds stale entries by time', () => {
    expect(
      plan(sql`select results_json from search_query_cache where provider = 'searxng'
        and query_key = 'q' and country = 'CA' and language = 'en-CA'`),
    ).toMatch(/SEARCH search_query_cache USING INDEX/);
    expect(
      plan(sql`delete from search_query_cache where fetched_at < '2026-11-16T09:00:00.000Z'`),
    ).toMatch(/search_query_cache_fetched_idx/);
  });
});
