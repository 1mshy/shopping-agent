// The web-search provider interface (S§5.3 "Search-provider interface"): what the fast-search
// pipeline (S§5.6 step 2) asks, what a provider answers, and the report of which engines answered
// and which did not ("Unresponsive search engines are surfaced", S§5.6 "Progress stream").
//
// Every field of an outcome is set by code. A hit is a lead: a URL to read, with the engine's title
// and snippet carried as text for the user's eyes only. No price, figure or other fact is ever
// parsed from a title or a snippet (S§2 invariant 1, S§5.3 "A snippet's price is never used"), and
// neither is ever placed in a model prompt as an instruction (S§2 invariant 7).

/** The user's market, as a web search takes it: country and language (S§2 invariant 3). */
export interface SearchMarket {
  /** ISO 3166-1 alpha-2, upper case. */
  readonly country: string;
  /** A BCP 47 tag; stored in its canonical form. */
  readonly language: string;
}

/**
 * One web-search hit. Assignable to `SearchHit` of `@agentic-dasher/core` (`url`, `title`,
 * `snippet`, `engine`; packages/core/src/discovery, PR 63), so the candidate filter takes it as is.
 */
export interface WebSearchHit {
  /** An absolute http(s) URL as the engine gave it. Page-derived: it goes through the fetch guard. */
  readonly url: string;
  /** Plain text, at most 300 characters. Never read for a figure. */
  readonly title: string;
  /** Plain text for the user's eyes only, at most 500 characters. Never read for a figure. */
  readonly snippet: string;
  /** The provider-qualified engine that returned it (`searxng:duckduckgo`, `tavily`). */
  readonly engine: string;
  /** The provider that answered (`searxng`, `searxng-external`, `tavily`, `exa`). */
  readonly provider: string;
}

/**
 * Why the caller searches the web (S§5.3: watch sweeps never call web search; watch re-discovery
 * runs at most daily). A user's own search, or one search of one run of a watch's re-discovery.
 * There is no sweep purpose: a sweep has no way to state one, and anything else is refused.
 *
 * `runId` names the run (1 to 64 of `A-Z a-z 0-9 . _ : -`, the caller's choice, e.g. its job run
 * id): the searches of one run share it, up to 4 (S§5.6 step 2 makes two, in parallel), and the
 * daily limit counts runs (purpose.ts).
 */
export type SearchPurpose =
  | { readonly kind: 'user_search' }
  | { readonly kind: 'rediscovery'; readonly watchId: number; readonly runId: string };

export interface SearchOptions {
  readonly purpose: SearchPurpose;
  /**
   * Epoch ms, a finite number (anything else is refused before anything is sent). No request
   * starts at or after it, and a request in flight is cut at it, whether or not the provider
   * heeds it.
   */
  readonly deadline: number;
  /** The caller's cancel. */
  readonly signal: AbortSignal;
}

/**
 * What became of one engine in one search:
 * - `answered`: it returned at least one hit;
 * - `empty`: it answered with nothing;
 * - `cached`: its answer came from the 24-hour cache (no request, no token);
 * - `throttled`: it refused (TooManyRequests, a CAPTCHA, access denied); it now backs off;
 * - `timed_out`: the deadline, a cancel or the engine's own timeout cut it;
 * - `errored`: any other failure;
 * - `skipped_no_tokens`: its bucket was empty, so it was not asked;
 * - `skipped_backoff`: it was backing off after a refusal, so it was not asked.
 */
export const ENGINE_STATUSES = [
  'answered',
  'empty',
  'cached',
  'throttled',
  'timed_out',
  'errored',
  'skipped_no_tokens',
  'skipped_backoff',
] as const;
export type EngineStatus = (typeof ENGINE_STATUSES)[number];

/** The detail of a status that has one. A fixed vocabulary: no text from a response is kept. */
export const ENGINE_REASONS = [
  // throttled
  'too_many_requests',
  'captcha',
  'access_denied',
  // timed_out
  'deadline',
  'cancelled',
  'engine_timeout',
  // errored
  'engine_error',
  'unauthorized',
  'quota',
  'http_error',
  'network_error',
  'redirect',
  'too_large',
  'bad_response',
  'internal',
] as const;
export type EngineReason = (typeof ENGINE_REASONS)[number];

/** One engine in the outcome. */
export interface EngineReport {
  /** Provider-qualified (`searxng:brave`, `tavily`), as its bucket is keyed. */
  readonly engine: string;
  readonly provider: string;
  readonly status: EngineStatus;
  readonly reason: EngineReason | null;
  /** Hits it returned (for a merged SearXNG hit, every engine that found it counts it). */
  readonly hits: number;
  /** While it backs off: until when (S§4 instant). */
  readonly backoffUntil: string | null;
}

/** Why a provider fell through, or was skipped. */
export const PROVIDER_REASONS = [
  'no_engine_available',
  'no_engine_answered',
  'timed_out',
  'cancelled',
  'throttled',
  'unauthorized',
  'quota',
  'http_error',
  'network_error',
  'redirect',
  'too_large',
  'bad_response',
  'internal',
] as const;
export type ProviderReason = (typeof PROVIDER_REASONS)[number];

/**
 * What became of one provider, in the configured order:
 * - `answered`: it returned hits, which are the outcome's hits;
 * - `empty`: every engine it asked answered, with nothing; that is the answer (no fall-through);
 * - `cached`: its cached answer is the outcome's;
 * - `fell_through`: it was asked and gave no answer (see `reason`); the next provider was tried;
 * - `skipped`: none of its engines could be asked (no token, backing off); not asked;
 * - `not_tried`: an earlier provider answered, or the deadline or a cancel came first.
 */
export type ProviderStatus =
  | 'answered'
  | 'empty'
  | 'cached'
  | 'fell_through'
  | 'skipped'
  | 'not_tried';

export interface ProviderReport {
  readonly provider: string;
  readonly status: ProviderStatus;
  readonly reason: ProviderReason | null;
}

/**
 * The outcome of one search. Never an exception: every failure is one of these.
 * - `answered`: a provider (live or cached) returned hits;
 * - `empty`: a provider answered with nothing from every engine it asked;
 * - `no_answer`: every provider fell through or was skipped;
 * - `timed_out` / `cancelled`: the deadline or the caller's cancel ended it before an answer;
 * - `refused`: the stated purpose or the options are not allowed: `purpose` (no purpose a caller
 *   may state, a re-discovery without a usable watch or run id, a signal that is not an
 *   AbortSignal, or a deadline that is not a finite number), `rediscovery_daily` (another run of
 *   the watch holds it, or one was used less than 24 hours ago), `rediscovery_run_cap` (this run
 *   has made its 4 searches);
 * - `invalid`: the query or the market cannot be keyed (`query`, `market`).
 */
export type WebSearchStatus =
  | 'answered'
  | 'empty'
  | 'no_answer'
  | 'timed_out'
  | 'cancelled'
  | 'refused'
  | 'invalid';

export type WebSearchRefusal =
  | 'purpose'
  | 'rediscovery_daily'
  | 'rediscovery_run_cap'
  | 'query'
  | 'market';

export interface WebSearchOutcome {
  readonly status: WebSearchStatus;
  readonly reason: WebSearchRefusal | null;
  /**
   * The normalised query, which keys the cache and is what a provider is given (SearXNG takes its
   * query-syntax marks off before sending it); '' when it could not be normalised.
   */
  readonly query: string;
  /** The market as normalised; null when it could not be. */
  readonly market: SearchMarket | null;
  readonly hits: readonly WebSearchHit[];
  /** The provider whose answer this is. */
  readonly provider: string | null;
  /** Set when the answer came from the 24-hour cache: when it was fetched (S§4 instant). */
  readonly fromCache: { readonly fetchedAt: string } | null;
  readonly providers: readonly ProviderReport[];
  readonly engines: readonly EngineReport[];
}

// The provider side.

/** One hit as a provider read it; `engine` is the provider's own engine name. */
export interface ProviderHit {
  readonly url: string;
  readonly title: string;
  readonly snippet: string;
  readonly engine: string;
}

/** What one engine did in one request. */
export interface EngineAnswer {
  /** The provider's own engine name (`brave`; `tavily` for a single-engine provider). */
  readonly engine: string;
  readonly status: 'answered' | 'empty' | 'throttled' | 'timed_out' | 'errored';
  readonly reason?: EngineReason;
  readonly hits: number;
  /** A Retry-After the service sent with its refusal. */
  readonly retryAfterMs?: number;
}

export interface ProviderRequest {
  /** The normalised query. */
  readonly query: string;
  readonly market: SearchMarket;
  /** The provider's engines that hold a token and are not backing off; ask only these. */
  readonly engines: readonly string[];
  readonly deadline: number;
  readonly signal: AbortSignal;
  readonly now: () => number;
}

/** A provider's answer. `ok` is false when the request itself failed (`reason`). */
export interface ProviderAnswer {
  readonly ok: boolean;
  readonly reason?: ProviderReason;
  readonly httpStatus?: number;
  readonly hits: readonly ProviderHit[];
  /** One entry per asked engine, and one per engine the response named that was not asked. */
  readonly engines: readonly EngineAnswer[];
}

/** A provider id: it keys cache entries and qualifies engine keys. */
export const PROVIDER_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/;

/** One web-search provider. Its `query` should not throw; if it does, that is a failure. */
export interface SearchProvider {
  /** `[a-z0-9][a-z0-9_-]{0,47}`: keys its cache entries and qualifies its engines. */
  readonly id: string;
  /** Its engines, in the order they are asked and reported. */
  readonly engines: readonly string[];
  query(request: ProviderRequest): Promise<ProviderAnswer>;
}
