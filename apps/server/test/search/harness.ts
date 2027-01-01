// Shared by the search tests: a real temporary SQLite file, a fake clock and timers, and fakes for
// every source the pipeline reaches (the fetcher, the web search, the Catalog's door, the
// directory) and for the reader ladder. Nothing here reaches a network. The scripted reads make one
// request through the context's `get`, so the run's guarded fetcher sees every read; a scripted wall
// is what that request was answered, as the run calls a read walled only for an answer of its own.
import { DEFAULT_PROFILE_ID, schema } from '@agentic-dasher/db';
import type { Fetcher, FetcherRequest, FetcherResult } from '@agentic-dasher/fetch';
import { TIMEOUT_CODE } from '@agentic-dasher/fetch';
import type { SearchIntent, StreamEvent } from '@agentic-dasher/shared';
import {
  type CatalogDoorRequest,
  createCatalogSource,
  type ListingRead,
  type ListingReadResult,
  type Market,
  type WebSearch,
  type WebSearchHit,
  type WebSearchOutcome,
} from '@agentic-dasher/sources';
import { asc, eq } from 'drizzle-orm';
import { product, searchReply } from '../../../../packages/sources/test/catalog/fixtures.ts';
import { createSearchService } from '../../src/search/index.ts';
import type {
  DirectorySearch,
  DirectoryStore,
  ModelSteps,
  SearchLogRecord,
  SearchService,
  SearchServiceDeps,
  StoreSearchReport,
} from '../../src/search/types.ts';
import type { ReadListingFn } from '../../src/sweep/check.ts';
import { FakeClock, FakeTimers, flush } from '../scheduler/harness.ts';
import { readOf, TempDb } from '../sweep/harness.ts';

export const T0 = '2026-12-08T10:00:00.000Z';
export const CA: Market = { country: 'CA', currency: 'CAD', language: 'en' };
export const SEC = 1_000;

/** What a scripted step does: answer after `delayMs` (fake time), or never. */
interface Timing {
  readonly delayMs?: number;
  /** Never settles, and ignores the signal (a source that does not honour it). */
  readonly hang?: true;
}

export type ReadStep = Timing & {
  /** After the delay, one more request (the ladder's page fetch after the platform endpoint). */
  readonly again?: true;
} & (
    | { readonly read: Partial<ListingRead> }
    | { readonly fail: 'wall' | 'no_price' | 'too_much_work' | 'network' | 'timeout' }
    | { readonly throws: true }
  );

export interface RequestSeen {
  readonly url: string;
  readonly at: number;
  /** The run's signal had fired when the request started. */
  readonly afterAbort: boolean;
  /** The connection was inside a transaction when the request started. */
  readonly inTransaction: boolean;
  /** `search_run` rows saved when the request started. */
  readonly savedRuns: number;
  readonly signal: AbortSignal;
  readonly deadline: number;
}

const WALL = {
  kind: 'wall',
  rung: 'http',
  vendor: 'cloudflare',
  mode: 'challenge',
} as const;

export class World {
  readonly tmp = new TempDb();
  readonly clock = new FakeClock(T0);
  readonly timers = new FakeTimers(this.clock);
  /** Every request any fake source started, in order. */
  readonly requests: RequestSeen[] = [];
  readonly reads = new Map<string, ReadStep[]>();
  readonly readCalls: string[] = [];
  inFlightReads = 0;
  maxInFlightReads = 0;
  readonly webAnswers = new Map<string, Timing & { outcome: Partial<WebSearchOutcome> }>();
  readonly webCalls: { query: string; purpose: unknown; signal: AbortSignal; deadline: number }[] =
    [];
  readonly catalogSent: CatalogDoorRequest[] = [];
  catalogBody: string | null = null;
  catalogTiming: Timing = {};
  directoryStores: DirectoryStore[] = [];
  /** `silent`: the shop's search asks nothing of the fetcher (a cached shop no route fits). */
  readonly directoryAnswers = new Map<
    string,
    Timing & { report: StoreSearchReport; silent?: true }
  >();
  service: SearchService | null = null;
  /** Every log record the service wrote, in order. */
  readonly logs: SearchLogRecord[] = [];

  get db() {
    return this.tmp.db;
  }

  /** Resolves after `ms` of fake time, or never with `hang`. */
  wait(timing: Timing): Promise<void> {
    if (timing.hang) return new Promise(() => {});
    if (!timing.delayMs) return Promise.resolve();
    return new Promise((resolve) => this.timers.setTimeout(resolve, timing.delayMs as number));
  }

  record(url: string, signal: AbortSignal, deadline: number): void {
    const client = (this.db.orm as unknown as { $client: { inTransaction: boolean } }).$client;
    this.requests.push({
      url,
      at: this.clock.ms,
      afterAbort: signal.aborted,
      inTransaction: client.inTransaction,
      savedRuns: this.db.orm.select().from(schema.searchRun).all().length,
      signal,
      deadline,
    });
  }

  readonly fetcher: Fetcher = {
    get: async (request: FetcherRequest): Promise<FetcherResult> => {
      this.record(request.url, request.signal, request.deadline);
      const next = this.reads.get(request.url)?.[0];
      return {
        outcome:
          next !== undefined && 'fail' in next && next.fail === 'wall'
            ? WALL
            : { kind: 'ok', rung: request.rung },
        response: null,
        robots: null,
        closedUntil: null,
      };
    },
  };

  readListing: ReadListingFn = async (request, _readers, context) => {
    this.readCalls.push(request.url);
    this.inFlightReads += 1;
    this.maxInFlightReads = Math.max(this.maxInFlightReads, this.inFlightReads);
    try {
      await context.get({ url: request.url, rung: 'http' });
      const step = this.reads.get(request.url)?.shift() ?? { fail: 'no_price' as const };
      await this.wait(step);
      if (step.again) await context.get({ url: `${request.url}#page`, rung: 'http' });
      return resultOf(step, request.url);
    } finally {
      this.inFlightReads -= 1;
    }
  };

  readonly webSearch: WebSearch = {
    search: async (query, market, options) => {
      this.webCalls.push({
        query,
        purpose: options.purpose,
        signal: options.signal,
        deadline: options.deadline,
      });
      this.record(`websearch:${query}`, options.signal, options.deadline);
      const answer = this.webAnswers.get(query) ?? { outcome: {} };
      await this.wait(answer);
      return webOutcome(query, market, answer.outcome);
    },
  };

  readonly directory: DirectorySearch = {
    stores: () => this.directoryStores,
    search: async (store, _query, _market, signal, deadline, fetcher) => {
      const answer = this.directoryAnswers.get(store.host) ?? {
        report: { state: 'skipped' } as const,
      };
      // Asked through the run's fetcher, as the real one asks, so the run sees the request (and a
      // cut run's guard refuses it); recorded as `directory:<host>`.
      if (!answer.silent) {
        await fetcher.get({
          url: `directory:${store.host}`,
          rung: 'http',
          pageKind: 'search',
          signal,
          deadline,
        });
      }
      await this.wait(answer);
      return answer.report;
    },
  };

  /** The real Catalog source and issuer, on a scripted door that reaches no network. */
  catalog(now: () => number = this.clock.now) {
    return createCatalogSource({
      now,
      monotonic: this.clock.now,
      door: {
        search: async (request) => {
          this.catalogSent.push(request);
          this.record('catalog', request.signal, request.deadline);
          await this.wait(this.catalogTiming);
          if (this.catalogBody === null) {
            return { outcome: { kind: 'server_error', rung: 'api' }, response: null };
          }
          const body = new TextEncoder().encode(this.catalogBody);
          return {
            outcome: { kind: 'ok', rung: 'api' },
            response: {
              status: 200,
              finalUrl: 'https://catalog.shopify.com/api/ucp/mcp',
              headers: { 'content-type': 'application/json' },
              setCookies: [],
              contentType: 'application/json',
              body,
              text: this.catalogBody,
            },
          };
        },
      },
    });
  }

  /** Catalog leads: one product per link, priced in CAD. */
  catalogLeads(links: readonly { url: string; title?: string; seller?: string }[]): void {
    this.catalogBody = searchReply(
      links.map((l, i) =>
        product(`c${i}`, l.title ?? `Catalog Product ${i}`, [
          {
            url: l.url,
            amount: 1899,
            seller: { name: l.seller ?? `Catalog Seller ${i}`, domain: `seller-${i}.example` },
          },
        ]),
      ),
    );
  }

  build(extra: Partial<SearchServiceDeps> & { models?: ModelSteps } = {}): SearchService {
    this.service = createSearchService({
      db: this.db,
      now: this.clock.now,
      timers: this.timers,
      market: () => CA,
      fetcher: this.fetcher,
      webSearch: this.webSearch,
      directory: this.directory,
      readListing: this.readListing,
      endpointReaders: [],
      log: (record) => this.logs.push(record),
      ...extra,
    });
    return this.service;
  }

  /** Lets time pass on the fake clock, firing timers as they come due; `turns` as `flush` has it. */
  async advance(ms: number, turns?: number): Promise<void> {
    const target = this.clock.ms + ms;
    for (;;) {
      await flush(turns);
      const next = this.timers.nextAt();
      if (next === undefined || next > target) break;
      this.clock.ms = Math.max(this.clock.ms, next);
      while (this.timers.fireDue()) {}
    }
    this.clock.ms = target;
    await flush();
  }

  /** Runs time forward until the run has ended (at most `limitMs`). */
  async finish(searchRunId: number, limitMs = 120 * SEC): Promise<void> {
    let ended = false;
    void this.service?.settled(searchRunId).then(() => {
      ended = true;
    });
    for (let spent = 0; spent <= limitMs && !ended; spent += SEC) await this.advance(SEC);
    await flush();
    if (!ended) throw new Error(`search ${searchRunId} did not end within ${limitMs} ms`);
  }

  run(id: number) {
    return this.db.orm.select().from(schema.searchRun).where(eq(schema.searchRun.id, id)).get();
  }

  /** The saved coverage record's sources (none when there is no record). */
  coverage(id: number): Record<string, unknown>[] {
    const record = this.run(id)?.coverage as { sources?: Record<string, unknown>[] } | null;
    return record?.sources ?? [];
  }

  intent(id: number): SearchIntent {
    const intent = this.run(id)?.intent;
    if (intent == null) throw new Error(`search ${id} has no intent`);
    return intent;
  }

  events(id: number): StreamEvent[] {
    return this.db.orm
      .select()
      .from(schema.searchEvent)
      .where(eq(schema.searchEvent.searchRunId, id))
      .orderBy(asc(schema.searchEvent.seq))
      .all()
      .map((e) => ({ event: e.event, seq: e.seq, ...e.payload }) as StreamEvent);
  }

  rawEvents(id: number): string {
    return JSON.stringify(
      this.db.orm
        .select()
        .from(schema.searchEvent)
        .where(eq(schema.searchEvent.searchRunId, id))
        .all(),
    );
  }

  /** Runs SQL on the run's own connection (a PRAGMA, a TEMP trigger). */
  exec(statement: string): void {
    (this.db.orm as unknown as { $client: { exec(s: string): void } }).$client.exec(statement);
  }

  /** The database refuses every write (`PRAGMA query_only`): not a lock, so not RunStoreBusyError. */
  readOnly(on: boolean): void {
    this.exec(`PRAGMA query_only = ${on ? 'ON' : 'OFF'}`);
  }

  dispose(): void {
    this.tmp.dispose();
  }
}

export const PROFILE = DEFAULT_PROFILE_ID;

function resultOf(step: ReadStep, url: string): ListingReadResult {
  if ('throws' in step) throw new Error(`scripted reader failure at ${url}`);
  if ('fail' in step) {
    const fetch =
      step.fail === 'wall'
        ? WALL
        : step.fail === 'network'
          ? ({ kind: 'network_error', rung: 'http', code: 'ECONNRESET' } as const)
          : step.fail === 'timeout'
            ? ({ kind: 'network_error', rung: 'http', code: TIMEOUT_CODE } as const)
            : null;
    return {
      kind: 'failed',
      reason:
        fetch !== null ? 'fetch_failed' : step.fail === 'too_much_work' ? step.fail : 'no_price',
      detail: 'scripted',
      fetch,
      methods: [],
      candidates: [],
    };
  }
  const read = readOf(step.read);
  return { kind: 'read', read, methods: [], candidates: read.candidates };
}

/** One hit per URL, from `engine`. */
export function hits(engine: string, ...urls: string[]): WebSearchHit[] {
  return urls.map((url) => ({
    url,
    title: 'A title',
    snippet: 'A snippet',
    engine,
    provider: 'searxng',
  }));
}

function webOutcome(
  query: string,
  market: { readonly country: string; readonly language: string },
  partial: Partial<WebSearchOutcome>,
): WebSearchOutcome {
  const found = partial.hits ?? [];
  return {
    status: found.length > 0 ? 'answered' : 'empty',
    reason: null,
    query: query.toLowerCase(),
    market: { country: market.country, language: market.language },
    hits: found,
    provider: 'searxng',
    fromCache: null,
    providers: [
      { provider: 'searxng', status: found.length > 0 ? 'answered' : 'empty', reason: null },
    ],
    engines: [
      {
        engine: 'searxng:duckduckgo',
        provider: 'searxng',
        status: found.length > 0 ? 'answered' : 'empty',
        reason: null,
        hits: found.length,
        backoffUntil: null,
      },
    ],
    ...partial,
  };
}
