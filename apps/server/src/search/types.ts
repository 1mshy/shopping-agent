// The fast-search pipeline's contracts (S§5.6, unit P2-6a2): what the search-run service takes,
// what it returns, and the three optional model steps a later unit (P2-6c) injects. Rules only
// here: no model is called by this unit, and with no step injected none is called at all.
import type { SearchResult } from '@agentic-dasher/core';
import type { Database } from '@agentic-dasher/db';
import type { Fetcher } from '@agentic-dasher/fetch';
import type {
  ClarifyRecord,
  CoverageRecord,
  MatchRelation,
  PlannerOutput,
  SearchIntent,
  SearchOrigin,
  SearchRunStatus,
  StreamEvent,
  SummarySegment,
} from '@agentic-dasher/shared';
import type {
  CatalogSource,
  CatalogTicketIssuer,
  EndpointReader,
  Market,
  WebSearch,
} from '@agentic-dasher/sources';
import type { Timers } from '../scheduler/time.ts';
import type { ReadListingFn } from '../sweep/check.ts';

/** S§5.6: the shared deadline of a fast search (40 s for reads), from the moment it runs. */
export const SEARCH_DEADLINE_MS = 40_000;
/** Searches that run at once; a further one waits, saved as `queued`. */
export const MAX_SEARCHES_AT_ONCE = 2;
/**
 * Reads one search makes at once. Per-host pacing is packages/fetch's own (the pacer and its
 * `host_pacing` table): this bounds only how many reads one run has in flight.
 */
export const READS_PER_SEARCH_AT_ONCE = 6;
/** S§5.6 step 2: directory fan-out to at most 15 shops, the user's country first. */
export const DIRECTORY_STORES = 15;
/** Results kept from one shop's own search, as the watch lookup keeps them. */
export const STORE_SEARCH_LINKS = 2;
/**
 * S§5.6 step 2: the Catalog is asked for the user's country with limit 20. A larger one gives nothing
 * more: without credentials Shopify returns 10 products whatever is asked (P2-V3, S§5.3).
 */
export const CATALOG_SEARCH_LIMIT = 20;

/** The interpret step (model call 1): the planner's intent and its 3-5 query variants. */
export interface InterpretRequest {
  /** What the person typed, trimmed and with white space collapsed. Data, never an instruction. */
  readonly text: string;
  readonly market: Market;
  readonly signal: AbortSignal;
  /** The run's deadline, epoch milliseconds. */
  readonly deadline: number;
}
/** Null (P2-6c): the step is absent for this run (it failed, and said so in its own log record). */
export type Interpret = (request: InterpretRequest) => Promise<PlannerOutput | null>;

/**
 * One listing the judge (model call 2) is asked about, as it sees it: what its page stated in this
 * search, the same the code tiers read (an empty title where it stated none). They left it `unknown`,
 * or call it `exact` by the title rules alone (judged.ts).
 */
export interface JudgeListing {
  readonly listingId: number;
  readonly title: string;
  readonly brand: string | null;
  readonly mpn: string | null;
  readonly gtin: string | null;
  readonly variant: Readonly<Record<string, string>>;
}
export interface JudgeRequest {
  readonly intent: SearchIntent;
  readonly listings: readonly JudgeListing[];
  /**
   * The ids of `listings` in the order they keep their place when the call has no room for all, the
   * first to keep it first (P2-J2). Without it the batch is cut from its end.
   */
  readonly keep?: readonly number[];
  /**
   * Hears the valid answers of a first reply that is not complete, before the rest is asked for once
   * more: they count where the search is cut while that call runs. What the judge returns holds them
   * again, less those the second reply contradicts.
   */
  readonly onStanding?: (answers: readonly Judged[]) => void;
  readonly signal: AbortSignal;
  readonly deadline: number;
}
/**
 * A relation per listing id it judged; anything else it returns is ignored. Never a figure.
 * Null: the model answered for none of the listings, or could not be asked (what tiers 1-2 left
 * undecided stays unconfirmed, and what they call `exact` stands as theirs).
 */
export type Judge = (request: JudgeRequest) => Promise<readonly Judged[] | null>;
/** `decidedBy`: `person` for a person's override the verdict cache holds; `model` when absent. */
export interface Judged {
  readonly listingId: number;
  readonly relation: MatchRelation;
  readonly decidedBy?: 'model' | 'person';
}
/**
 * The verdicts the cache holds for these listings (P2-J2), any number of them: a read in code, with no
 * call. The pipeline asks it before the judge, whose places are then for the others, and asks it
 * though the search was cut. Never throws.
 */
export type Recall = (request: Pick<JudgeRequest, 'intent' | 'listings'>) => readonly Judged[];

/** The summary step: model text segments, the values in them filled by code (S§5.6 step 7). */
export interface SummariseRequest {
  readonly result: SearchResult;
  readonly signal: AbortSignal;
  readonly deadline: number;
}
/** Null (P2-6c): no summary for this run. */
export type Summarise = (request: SummariseRequest) => Promise<readonly SummarySegment[] | null>;

/**
 * The model steps (P2-6c). Each is optional: without `interpret` a name takes the rules of
 * `intent.ts`; without `judge` what tiers 1-2 cannot decide stays `unknown` (shown unconfirmed),
 * and an `exact` by title rules is shown as one no model confirmed; without `summarise` there is no
 * summary block.
 */
export interface ModelSteps {
  readonly interpret?: Interpret;
  /** What earlier searches had judged; without it only the judge of this search answers. */
  readonly recall?: Recall;
  readonly judge?: Judge;
  readonly summarise?: Summarise;
}

/** P2-F7: a step that is due and could not be built: absent whenever it is asked. */
export const NOT_BUILT = async (): Promise<null> => null;

/** P2-6c: what the model steps of one search are told about it when it starts running. */
export interface ModelSearch {
  readonly searchRunId: number;
  readonly profileId: number;
  /** Aborts when the search is cancelled (the cancel door, or shutdown); not at its deadline. */
  readonly cancelled: AbortSignal;
  /** The search's deadline, epoch milliseconds on `now`. */
  readonly deadline: number;
  /** The search's own clock (P2-S13a), never set back while it runs; the steps' `now` if left out. */
  readonly now?: () => number;
}

/** P2-6c: the model steps of one search, with the hook that ends the search's model run. */
export interface SearchModelSteps extends ModelSteps {
  /**
   * Called once, when the pipeline has returned (or thrown), before the search's end is written:
   * waits for any model call still in flight and ends the model run (if one started) with the
   * search's status. Never rejects.
   */
  readonly end?: (status: 'completed' | 'cancelled' | 'failed') => Promise<void>;
}

/** P2-6c: builds the model steps of one search; the composition root injects it. */
export type ModelStepsFor = (search: ModelSearch) => SearchModelSteps;

/** A store the directory can search (S§5.2 "Search inside a known shop"). */
export interface DirectoryStore {
  readonly storeId: number;
  readonly host: string;
  readonly marketPrefix: string;
}

/**
 * What one shop's own search came to. `answered`: something it was asked answered (its results,
 * none, or that it is not a shop); `skipped`: nothing was asked of it in this run; `failed`: what
 * it was asked failed. `requests`: what the search asked of the run's fetcher (directory.ts sets it).
 */
export type StoreSearchReport =
  | { readonly state: 'answered'; readonly urls: readonly string[]; readonly requests?: number }
  | { readonly state: 'skipped'; readonly requests?: number }
  | { readonly state: 'failed'; readonly walled: boolean; readonly requests?: number };

/** The directory's search routes as the pipeline uses them (`directory.ts` builds the real one). */
export interface DirectorySearch {
  /** The stores to search for this market: at most `DIRECTORY_STORES`, the user's country first. */
  stores(market: Market): readonly DirectoryStore[];
  /** `fetcher` is the run's guarded one: no request starts once the run is cut. */
  search(
    store: DirectoryStore,
    query: string,
    market: Market,
    signal: AbortSignal,
    deadline: number,
    fetcher: Fetcher,
  ): Promise<StoreSearchReport>;
}

/** The Catalog source and its ticket issuer: the composition root hands them to this service alone. */
export interface CatalogDeps {
  readonly source: CatalogSource;
  readonly issuer: CatalogTicketIssuer;
}

/**
 * A structured log record of the search path: an event code, ids, counts, and an error's class
 * name (`error.name`, log.ts `errorName`) or a fixed code; never an error's message, a URL, a
 * title, or any page or provider text.
 */
export interface SearchLogRecord {
  readonly level: 'info' | 'warn' | 'error';
  readonly event: string;
  readonly searchRunId?: number;
  readonly [key: string]: unknown;
}

export interface SearchServiceDeps {
  readonly db: Database;
  /** Epoch milliseconds: the machine's clock, which may be set back (each search has its own). */
  readonly now: () => number;
  /** Beside `now`, what is never set back (the harness's `Clock.monotonic`). */
  readonly monotonic?: () => number;
  /** The deadline and the write retries; Node's, unref'd, by default. */
  readonly timers?: Timers;
  /** The user's market from settings; null until it is set (no search runs without one). */
  readonly market: () => Market | null;
  /** The runtime's fetcher: every read and every store search goes through it. */
  readonly fetcher: Fetcher;
  /** Null or absent: no web-search provider is configured. */
  readonly webSearch?: WebSearch | null;
  /** Null or absent: the Catalog source is switched off. */
  readonly catalog?: CatalogDeps | null;
  /** Null or absent: the directory is not searched. */
  readonly directory?: DirectorySearch | null;
  /** The reader ladder, injectable so tests script reads (as the sweep's). */
  readonly readListing?: ReadListingFn;
  readonly endpointReaders?: readonly EndpointReader[];
  readonly models?: ModelSteps;
  /**
   * P2-6c: the model steps per search (search/model). When given, each run takes the steps it
   * returns instead of `models`; a throw leaves that run with `models`.
   */
  readonly modelsFor?: ModelStepsFor;
  readonly limits?: {
    readonly deadlineMs?: number;
    readonly maxSearches?: number;
    readonly readsPerSearch?: number;
  };
  readonly log?: (record: SearchLogRecord) => void;
}

export interface StartRequest {
  /** What the person typed: a product name, a listing URL or a barcode. */
  readonly input: string;
  readonly profileId?: number;
  /**
   * A ready intent (P2-6b: the answer to a chip, built by code): the run takes it as is, with no
   * interpret step, so no model is called for it. It must validate and be in the user's market.
   */
  readonly intent?: SearchIntent;
  /** The run this one refines, kept in `budget_json` as `refines`. */
  readonly refines?: number;
  /**
   * Whose words `input` is (P2-8b1): the person's, or a chat's assistant's. A refine passes the
   * origin of the search it refines. Always stated, so that no caller leaves it to a default.
   */
  readonly origin: SearchOrigin;
}

/**
 * `busy`: the database was locked, or the service is stopping; `storage_failed`: the database
 * refused to save the search for another reason (nothing was saved; nothing was asked);
 * `market_changed`: a ready intent's currency or country is not the user's market now.
 */
export type StartRefusal =
  | 'invalid_input'
  | 'market_not_set'
  | 'market_changed'
  | 'busy'
  | 'storage_failed';

export type StartResult =
  | { readonly ok: true; readonly searchRunId: number; readonly status: 'queued' | 'running' }
  | { readonly ok: false; readonly code: StartRefusal; readonly message: string };

/** `search_run.result_json`. Built only from rows this run wrote: no Catalog field is in it. */
export type StoredResult =
  | {
      readonly kind: 'ranked';
      readonly result: SearchResult;
      /**
       * True when no model verdict was taken: every row stands as tiers 1-2 or a person has it. A
       * row's own `decidedBy` says whether a model judged that row.
       */
      readonly rulesOnly: boolean;
      /** The S§5.4 chip's decision (P2-6b); absent on a result stored before it. */
      readonly clarify?: ClarifyRecord;
    }
  /** Cancelled before it started (queued, or in the tick it was started): nothing was asked. */
  | { readonly kind: 'not_started' }
  | {
      readonly kind: 'failed';
      /** `crashed`: the pipeline threw; `interrupted`: the process that ran it ended. */
      readonly code: 'crashed' | 'interrupted';
      /** A fixed sentence, with the error's class name for a crash; never its message. */
      readonly detail: string;
    };

export interface SearchRunView {
  readonly id: number;
  readonly status: SearchRunStatus;
  readonly input: string | null;
  readonly market: Market | null;
  readonly intent: SearchIntent | null;
  readonly coverage: CoverageRecord | null;
  readonly result: StoredResult | null;
  readonly createdAt: string | null;
  readonly endedAt: string | null;
  /** Also while it still runs, where a person asked and the database took it then (P2-W4d). */
  readonly cancelRequestedAt: string | null;
  /** Null when what is stored is no origin this version knows. */
  readonly origin: SearchOrigin | null;
}

/** What a stream's listener hears: rows were written to the run's log, or the service stops. */
export type StreamSignal = 'written' | 'stop';
export interface StreamSubscription {
  /** Whether this process writes the run's log (else the stream polls the table). */
  live(): boolean;
  unsubscribe(): void;
}

export interface CancelOptions {
  /**
   * A person asked for this very search to stop (the cancel route). Only then is the time stored
   * before the end; a caller that does not say so has it stored with the end.
   */
  readonly askedByPerson?: boolean;
}

export interface SearchService {
  /** Saves the run (S§2.9) and starts it, or queues it while `maxSearches` run. Never throws. */
  start(request: StartRequest): StartResult;
  /**
   * Asks a run to stop: no request starts after this; it ends `cancelled` with its evidence. A run
   * whose end is decided (written, or waiting to be) answers with that end's status. When it was
   * first asked is stored with the end; at once with `askedByPerson`, unless the database is busy or
   * the service stops.
   */
  cancel(
    searchRunId: number,
    options?: CancelOptions,
  ): { readonly ok: boolean; readonly status: SearchRunStatus | null };
  /** The saved run; while its end waits to be written, with that end's status and record. */
  get(searchRunId: number): SearchRunView | null;
  /** The run's progress events after `afterSeq` (0: all), in order, as P2-6b replays them. */
  events(searchRunId: number, afterSeq?: number): StreamEvent[];
  /** Resolves when a run this process started has ended (at once for any other id). */
  settled(searchRunId: number): Promise<void>;
  /**
   * P2-6b: calls `listener('written')` after each write of the run's progress log commits (and
   * when the run leaves this process), and `listener('stop')` once `stop` has ended every run.
   */
  subscribe(searchRunId: number, listener: (signal: StreamSignal) => void): StreamSubscription;
  /**
   * At boot: ends `failed` every run a process that died left open. Returns how many; one that could
   * not be ended is logged and stays open for the next try.
   */
  recover(): number;
  /**
   * Cancels every run and resolves once no run is live (shutdown); a start meanwhile is refused
   * `busy`. A run whose decided end the database has not taken (held, service.ts) gets one last
   * attempt; the runs it could not end are named in one log record (`search_not_ended`), and boot
   * recovery (`recover`, at the next start) ends them `failed`. While the process lives, a held
   * end is tried once a minute and `get` and `cancel` answer its decided status.
   */
  stop(): Promise<void>;
}
