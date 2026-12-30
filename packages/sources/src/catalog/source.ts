// The Shopify Global Catalog adapter (S§5.3): a switchable lead source for user-initiated searches
// only, called once per fast search (S§5.6 step 2). It asks packages/fetch's Global Catalog door
// (`claimGlobalCatalogDoor`, claimed once per fetcher by the composition root and handed to this
// source alone) for one search: it hands over a value and packages/fetch reads it once, validates
// it and builds the one JSON-RPC POST to `catalog.shopify.com/api/ucp/mcp`, through the guard,
// pacing and the wall classifier. It enforces Shopify's terms in code:
//   - price and availability held at most 10 minutes, other metadata at most 24 hours, on a
//     monotonic clock the source owns (cache.ts, `CatalogPriceHint.at`, and the outbound-link
//     lookup below);
//   - no Catalog payload persisted: this module imports no database, file or storage module, and a
//     lead or a price hint does not serialise by accident (lead.ts);
//   - attribution kept intact: a lead's `outboundUrl` and `checkoutUrl` are the Catalog's strings,
//     never parsed and rebuilt, and the seller's name, id and domain are kept as sent (wire.ts);
//   - never called from watches, sweeps or scheduled jobs: `search` requires a ticket from this
//     source's own issuer, counted per search run (ticket.ts), and the request ends by the ticket's
//     end;
//   - every hit re-read at the shop before it is shown as verified or stored: a lead is not an
//     observation, not Money and not a read, and says `verified: false` (lead.ts).
//
// Every outcome is typed and carries what the coverage record needs (S§2.8). A failed call never
// throws past the adapter.
import type {
  ABORT_CODE as FetchAbortCode,
  TIMEOUT_CODE as FetchTimeoutCode,
  GlobalCatalogSearch,
  PageResult,
} from '@agentic-dasher/fetch';
import {
  CountryCode,
  type CoverageSource,
  LanguageTag,
  MinorUnitCurrency,
} from '@agentic-dasher/shared';
import { type CatalogCache, type CatalogReturned, createCatalogCache } from './cache.ts';
import { CATALOG_METADATA_HOLD_MS, type CatalogLead } from './lead.ts';
import {
  type CatalogTicketIssuer,
  createTicketBook,
  type TicketRefusal,
  type UserSearchTicket,
} from './ticket.ts';
import {
  AGENT_PROFILE_URL,
  CATALOG_DEFAULT_LIMIT,
  CATALOG_MAX_LIMIT,
  CATALOG_MAX_QUERY_LENGTH,
  CATALOG_MAX_RETRY_AFTER_MS,
  type CatalogDropCounts,
  type CatalogQuery,
  type CatalogReply,
  catalogSearchValue,
  isProfileCode,
  leadsOf,
  noDrops,
  PROFILE_REJECTION_RPC_CODE,
  PROFILE_UNREACHABLE,
  readReply,
  validProfileUrl,
} from './wire.ts';

// The transport's codes, as packages/fetch names them (checked against its types, not imported:
// this module loads nothing of packages/fetch at run time).
const TIMEOUT_CODE: typeof FetchTimeoutCode = 'ETIMEDOUT';
const ABORT_CODE: typeof FetchAbortCode = 'ABORT_ERR';

/** How long the source rests after a 429 that named no Retry-After. */
export const CATALOG_RATE_LIMIT_PAUSE_MS = 60 * 1000;
/** How long the source rests after Shopify could not fetch the profile (temporary, S§5.3). */
export const CATALOG_PROFILE_UNREACHABLE_PAUSE_MS = 10 * 60 * 1000;
/** How long a profile rejection switches the source off unless the profile URL changes first. */
export const CATALOG_PROFILE_REJECTION_HOLD_MS = 24 * 60 * 60 * 1000;
/** Outbound links held for `outboundLink` at once (200 searches of 100 leads); oldest go first. */
const MAX_LINKS = 20_000;

/**
 * The one request the adapter makes, through packages/fetch's Global Catalog door
 * (`GlobalCatalogDoorRequest`): the value packages/fetch builds the method, headers and body from,
 * and when the request ends.
 */
export interface CatalogDoorRequest {
  readonly search: GlobalCatalogSearch;
  /** Epoch milliseconds on the fetcher's clock: the request ends by then. */
  readonly deadline: number;
  /** Fires when the caller cancels or the deadline comes. */
  readonly signal: AbortSignal;
}

/**
 * What the adapter needs of packages/fetch: the Global Catalog door, `claimGlobalCatalogDoor(
 * fetcher)`, claimed once at start-up. A `GlobalCatalogDoor` is one; a test may script it. A
 * `Fetcher` is not: its `get` refuses the Catalog.
 */
export interface CatalogDoor {
  search(request: CatalogDoorRequest): Promise<PageResult>;
}

export interface CatalogSourceConfig {
  readonly door: CatalogDoor;
  /**
   * The agent-profile URL setting; `AGENT_PROFILE_URL` when absent. A function is read once per
   * search, so a changed setting takes effect (and lifts a profile rejection) at the next search.
   */
  readonly profileUrl?: string | (() => string);
  /**
   * Epoch milliseconds: the clock of deadlines, tickets and rests. Use the fetcher's. Default
   * `Date.now`.
   */
  readonly now?: () => number;
  /**
   * Milliseconds on a clock that never goes back: the clock of the terms' holds (prices, metadata,
   * links), of tickets' lifetimes and of the profile rejection. Default `performance.now`.
   */
  readonly monotonic?: () => number;
}

/** The user's market, as the search has it (S§2.3). Sent on every request. */
export interface CatalogMarket {
  /** ISO 3166-1 alpha-2, upper case. */
  readonly country: string;
  /** ISO 4217 with a minor unit. Never defaulted: the caller passes the user's. */
  readonly currency: MinorUnitCurrency;
  /** BCP 47. */
  readonly language: string;
}

export interface CatalogSearchRequest {
  readonly query: string;
  readonly market: CatalogMarket;
  /** 1..50; `CATALOG_DEFAULT_LIMIT` (20) when absent. */
  readonly limit?: number;
  /**
   * The search's deadline, epoch milliseconds on the source's clock. The request ends by this or
   * by the ticket's end, whichever comes first.
   */
  readonly deadline: number;
  readonly signal: AbortSignal;
}

/** What the coverage record needs from one Catalog call (S§2.8). */
export interface CatalogCoverage {
  /** A request was made, or the answer came from the cache, or the deadline cut the call. */
  readonly attempted: boolean;
  readonly completed: boolean;
  readonly walled: boolean;
  readonly timedOut: boolean;
  /** Leads returned: found without a verified price. */
  readonly leads: number;
  /** Offers not made leads, by reason. */
  readonly dropped: CatalogDropCounts;
  /** How much the Catalog returned; null when it gave no answer that could be read. */
  readonly returned: CatalogReturned | null;
}

/** The settings error that switches the source off (S§5.3): it names Shopify's code. */
export interface CatalogSettingsError {
  readonly source: 'shopify_global_catalog';
  /** UCP's code (`profile_malformed`, ...), else the JSON-RPC code as text (`-32001`). */
  readonly code: string;
  readonly profileUrl: string;
  /** Code-written. */
  readonly message: string;
  /**
   * Shopify's own words, one line, at most 200 characters: data, shown as is, never acted on
   * (S§2.7).
   */
  readonly serverMessage: string | null;
}

export type CatalogFailure =
  /** The ticket was refused: no request was made (`detail` says why). */
  | 'ticket_refused'
  /** The query, market or profile URL setting cannot be sent (no request made). */
  | 'invalid_request'
  /** The transport could not reach Shopify (`detail` carries its code). */
  | 'network'
  /** The guarded fetcher refused the request (budget, host limit, robots, the guard). */
  | 'refused_by_policy'
  /** A wall in front of the endpoint. */
  | 'walled'
  /** A status that is not 2xx with no JSON-RPC reason, or any 5xx (a transient failure). */
  | 'http'
  /**
   * Shopify could not fetch the agent profile (`profile_unreachable`): temporary, so not a
   * settings error. The source rests `CATALOG_PROFILE_UNREACHABLE_PAUSE_MS`, then asks again.
   */
  | 'profile_unreachable'
  /** A JSON-RPC or UCP error that is not a profile rejection or a rate limit. */
  | 'catalog_error'
  /** A reply that is not the documented shape. */
  | 'invalid_response';

interface Common {
  readonly coverage: CatalogCoverage;
}

export type CatalogOutcome =
  | (Common & {
      readonly kind: 'leads';
      /** A frozen array. */
      readonly leads: readonly CatalogLead[];
      /** `network`: Shopify answered now; `cache`: the answer was held (see cache.ts). */
      readonly servedFrom: 'network' | 'cache';
    })
  | (Common & { readonly kind: 'no_leads'; readonly servedFrom: 'network' | 'cache' })
  | (Common & {
      readonly kind: 'timed_out';
      /** `deadline`: the search's or the ticket's end came; `cancelled`: the caller's signal fired. */
      readonly cause: 'deadline' | 'cancelled';
    })
  | (Common & {
      readonly kind: 'rate_limited';
      /**
       * From Retry-After or `error.data.retry_after`, at most `CATALOG_MAX_RETRY_AFTER_MS`; null
       * when Shopify named no wait.
       */
      readonly retryAfterMs: number | null;
      /** When the source will ask again, epoch milliseconds; until then it answers this. */
      readonly pausedUntil: number;
      /** False when the source was still resting and made no request. */
      readonly sent: boolean;
    })
  | (Common & {
      readonly kind: 'profile_rejected';
      /**
       * Switch the Catalog source off with this error; every request is refused alike until the
       * profile URL setting changes, or for `CATALOG_PROFILE_REJECTION_HOLD_MS`.
       */
      readonly settingsError: CatalogSettingsError;
      /** False when an earlier rejection was repeated without a request. */
      readonly sent: boolean;
    })
  | (Common & {
      readonly kind: 'failed';
      readonly reason: CatalogFailure;
      /** Code-written (any server text in it is one line, at most 200 characters). */
      readonly detail: string;
    });

export interface CatalogSource {
  /**
   * One Catalog search for a search a person started. Never throws: every failure is an outcome.
   * The ticket must come from this source's issuer; each call spends one of its run's calls.
   */
  search(request: CatalogSearchRequest, ticket: UserSearchTicket): Promise<CatalogOutcome>;
  /**
   * The attributed outbound link of a lead this source returned, by its opaque `id`, byte for
   * byte, while the 24-hour metadata hold lasts (`CATALOG_METADATA_HOLD_MS` after the Catalog
   * answered); null afterwards or for an id it never made. For resolving a click: the search
   * stream itself carries no Catalog-derived field.
   */
  outboundLink(leadId: string): string | null;
}

/**
 * The source and its ticket issuer. The composition root keeps them apart: the source goes to the
 * search pipeline, the issuer to the search-run service alone (see ticket.ts).
 *
 * The aim is that the project's own code cannot reach the Catalog by convenience, not that hostile
 * code in the same process cannot: `createCatalogSource` and `claimGlobalCatalogDoor` are public
 * exports, and another source (with a fresh issuer) on another fetcher's door could be built. The
 * term holds by composition: one fetcher is built, its door claimed and this source made at the
 * composition root (`apps/server/src/runtime.ts`), and test/catalog/terms.test.ts fails if either
 * function is referenced anywhere else.
 */
export interface CatalogSourceAndIssuer {
  readonly source: CatalogSource;
  readonly issuer: CatalogTicketIssuer;
}

const NO_DROPS: CatalogDropCounts = Object.freeze(noDrops());

function coverage(
  attempted: boolean,
  rest: Partial<Omit<CatalogCoverage, 'attempted'>> = {},
): CatalogCoverage {
  return {
    attempted,
    completed: false,
    walled: false,
    timedOut: false,
    leads: 0,
    dropped: NO_DROPS,
    returned: null,
    ...rest,
  };
}

/**
 * The Catalog's entry in the coverage record (packages/shared `CoverageSource`). `outcome` null:
 * the source is switched off. A lead is found without a verified price; the search raises
 * `verified` as its reads at the shops verify them.
 */
export function catalogCoverageSource(outcome: CatalogOutcome | null): CoverageSource {
  if (outcome === null) {
    return {
      kind: 'catalog',
      enabled: false,
      attempted: false,
      completed: false,
      walled: false,
      timedOut: false,
      foundUnverified: 0,
      verified: 0,
    };
  }
  const c = outcome.coverage;
  return {
    kind: 'catalog',
    enabled: true,
    attempted: c.attempted,
    completed: c.completed,
    walled: c.walled,
    timedOut: c.timedOut,
    foundUnverified: c.leads,
    verified: 0,
  };
}

const TICKET_DETAIL: Record<TicketRefusal, string> = {
  not_a_ticket: "the call carries no ticket of this source's issuer for a user-started search",
  expired: "the ticket's search is over",
  spent: 'the search run has made all the Catalog searches one user search may make',
};

/**
 * The query and market as sent, the deadline and the signal, or why they cannot be. Each field is
 * read once here; the search uses what this returns.
 */
function checked(request: CatalogSearchRequest):
  | {
      ok: true;
      query: CatalogQuery;
      deadline: number;
      signal: AbortSignal;
    }
  | { ok: false; detail: string } {
  if (typeof request !== 'object' || request === null) {
    return { ok: false, detail: 'the request is not an object' };
  }
  const { deadline, signal } = request;
  const query = typeof request.query === 'string' ? request.query.trim().replace(/\s+/g, ' ') : '';
  const limit = request.limit ?? CATALOG_DEFAULT_LIMIT;
  const market = request.market ?? ({} as Partial<CatalogMarket>);
  const language = LanguageTag.safeParse(market.language);
  const problems = [
    query === '' && 'the query is empty',
    query.length > CATALOG_MAX_QUERY_LENGTH && 'the query is too long',
    !CountryCode.safeParse(market.country).success && 'the country is not an ISO 3166-1 code',
    !MinorUnitCurrency.safeParse(market.currency).success &&
      'the currency is not an ISO 4217 code with a minor unit',
    !language.success && 'the language is not a BCP 47 tag',
    (!Number.isInteger(limit) || limit < 1 || limit > CATALOG_MAX_LIMIT) &&
      `the limit is not 1..${CATALOG_MAX_LIMIT}`,
    !Number.isFinite(deadline) && 'the deadline is not a finite number',
    !(signal instanceof AbortSignal) && 'the signal is not an AbortSignal',
  ].filter((p): p is string => typeof p === 'string');
  if (problems.length > 0 || !language.success || !(signal instanceof AbortSignal)) {
    return { ok: false, detail: problems.join('; ') };
  }
  return {
    ok: true,
    deadline,
    signal,
    query: {
      query,
      country: market.country as string,
      currency: market.currency as string,
      language: language.data,
      limit,
    },
  };
}

type Settled =
  | { readonly kind: 'result'; readonly result: PageResult }
  | { readonly kind: 'threw'; readonly error: unknown }
  | { readonly kind: 'deadline' }
  | { readonly kind: 'cancelled' };

/**
 * Runs the door under the deadline and the caller's signal: whatever it does, the call ends by
 * the deadline or at the cancel, and the request's own signal fires then too.
 */
async function exchange(
  door: CatalogDoor,
  request: Omit<CatalogDoorRequest, 'signal'>,
  signal: AbortSignal,
  now: () => number,
): Promise<Settled> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const cut = new Promise<Settled>((resolve) => {
    timer = setTimeout(
      () => {
        controller.abort();
        resolve({ kind: 'deadline' });
      },
      Math.max(0, request.deadline - now()),
    );
    onAbort = () => {
      controller.abort();
      resolve({ kind: 'cancelled' });
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  const work = Promise.resolve()
    .then(() => door.search({ ...request, signal: controller.signal }))
    .then(
      (result): Settled => ({ kind: 'result', result }),
      (error: unknown): Settled => ({ kind: 'threw', error }),
    );
  try {
    return await Promise.race([work, cut]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/** A status at which a bare `-32001` is the profile rejection: a 200, or a 4xx but 408 and 429. */
const bareRejectionStatus = (status: number) =>
  status === 200 || (status >= 400 && status <= 499 && status !== 408 && status !== 429);

/**
 * An error that says the agent profile itself was refused (S§5.3), for what was observed and what
 * is documented and nothing wider: a documented profile code (any case), or a JSON-RPC `-32001`
 * with no `data` member at all (absent or null) at `bareRejectionStatus`. The spike's one refusal
 * (docs/spikes/b-shopify-catalog.md) was a 422 whose `-32001` carried `data.code:
 * "profile_malformed"`; it recorded no bare `-32001`. Any other `-32001` (MCP SDKs send one with
 * `data: { timeout }` for a request timeout) fails its search alone. The caller has already
 * taken a 429 as a rate limit and a 5xx as a transient failure.
 */
function isProfileRejection(reply: CatalogReply, status: number): boolean {
  if (reply.kind === 'ucp_error') return isProfileCode(reply.ucpCode);
  if (reply.kind !== 'rpc_error') return false;
  return (
    isProfileCode(reply.ucpCode) ||
    (reply.rpcCode === PROFILE_REJECTION_RPC_CODE && !reply.dataSent && bareRejectionStatus(status))
  );
}

const PROFILE_SETTING_INVALID =
  'the agent-profile URL setting is not one Shopify could fetch: it must be absolute https on a domain name, without credentials or fragment, at most 2,048 characters';

export function createCatalogSource(config: CatalogSourceConfig): CatalogSourceAndIssuer {
  const setting = config.profileUrl ?? AGENT_PROFILE_URL;
  if (typeof setting !== 'function' && !validProfileUrl(setting)) {
    throw new RangeError(
      'the agent-profile URL must be an absolute https URL on a domain name, without credentials',
    );
  }
  const profileUrlNow = typeof setting === 'function' ? setting : () => setting;
  const { door } = config;
  if (typeof door?.search !== 'function')
    throw new TypeError('the Global Catalog door is required');
  const now = config.now ?? Date.now;
  const monotonic = config.monotonic ?? (() => performance.now());
  const book = createTicketBook(now, monotonic);
  const cache: CatalogCache = createCatalogCache(monotonic);
  const links = new Map<string, { readonly url: string; readonly since: number }>();
  // The rests, on the monotonic clock: a wall-clock jump neither ends nor extends them. Outcomes
  // report them as epoch times, from the wall clock and the time left.
  let pausedUntilTick = Number.NEGATIVE_INFINITY;
  let unreachableUntilTick = Number.NEGATIVE_INFINITY;
  const left = (until: number) => Math.max(0, until - monotonic());
  const resting = (until: number) => monotonic() < until;
  const epochOf = (until: number) => now() + left(until);
  let rejected: { readonly error: CatalogSettingsError; readonly since: number } | null = null;

  /** Forgets every link past its 24 hours (insertion order is fetch order). */
  function expireLinks(tick: number): void {
    for (const [id, link] of links) {
      const age = tick - link.since;
      if (age >= 0 && age <= CATALOG_METADATA_HOLD_MS) break;
      links.delete(id);
    }
  }

  function remember(leads: readonly CatalogLead[], since: number): void {
    expireLinks(monotonic());
    for (const lead of leads) links.set(lead.id, { url: lead.outboundUrl, since });
    for (const oldest of links.keys()) {
      if (links.size <= MAX_LINKS) break;
      links.delete(oldest);
    }
  }

  const failed = (reason: CatalogFailure, detail: string, attempted: boolean, walled = false) =>
    ({
      kind: 'failed',
      reason,
      detail,
      coverage: coverage(attempted, { walled }),
    }) as const;

  const timedOut = (cause: 'deadline' | 'cancelled') =>
    ({ kind: 'timed_out', cause, coverage: coverage(true, { timedOut: true }) }) as const;

  const rateLimited = (named: number | null, sent: boolean): CatalogOutcome => {
    const retryAfterMs =
      named === null ? null : Math.min(Math.max(0, named), CATALOG_MAX_RETRY_AFTER_MS);
    if (sent) pausedUntilTick = monotonic() + (retryAfterMs ?? CATALOG_RATE_LIMIT_PAUSE_MS);
    const pausedUntil = epochOf(pausedUntilTick);
    return { kind: 'rate_limited', retryAfterMs, pausedUntil, sent, coverage: coverage(true) };
  };

  const unreachable = (): CatalogOutcome => {
    unreachableUntilTick = monotonic() + CATALOG_PROFILE_UNREACHABLE_PAUSE_MS;
    return failed(
      'profile_unreachable',
      `Shopify could not fetch the agent profile; the source rests until ${new Date(epochOf(unreachableUntilTick)).toISOString()}`,
      true,
    );
  };

  const profileRejected = (
    code: string,
    serverMessage: string | null,
    profileUrl: string,
  ): CatalogOutcome => {
    const error: CatalogSettingsError = {
      source: 'shopify_global_catalog',
      code,
      profileUrl,
      message: `Shopify refused the agent profile (${code}); the Shopify Catalog source is off until the profile URL setting changes, or for 24 hours.`,
      serverMessage,
    };
    rejected = { error, since: monotonic() };
    return { kind: 'profile_rejected', settingsError: error, sent: true, coverage: coverage(true) };
  };

  /** The rejection still in force for `profileUrl`, if any (it lifts on a change or after 24 h). */
  function rejectionFor(profileUrl: string): CatalogSettingsError | null {
    if (rejected === null) return null;
    const age = monotonic() - rejected.since;
    if (
      rejected.error.profileUrl !== profileUrl ||
      !(age >= 0 && age < CATALOG_PROFILE_REJECTION_HOLD_MS)
    ) {
      rejected = null;
    }
    return rejected?.error ?? null;
  }

  const answered = (
    leads: readonly CatalogLead[],
    dropped: CatalogDropCounts,
    returned: CatalogReturned,
    servedFrom: 'network' | 'cache',
  ): CatalogOutcome => {
    const cov = coverage(true, { completed: true, leads: leads.length, dropped, returned });
    return leads.length > 0
      ? { kind: 'leads', leads, servedFrom, coverage: cov }
      : { kind: 'no_leads', servedFrom, coverage: cov };
  };

  /** What Shopify's answer means (shapes: wire.ts). A completed answer is cached under `key`. */
  function outcomeOf(
    result: PageResult,
    query: CatalogQuery,
    profileUrl: string,
    key: string,
    signal: AbortSignal,
    deadline: number,
  ): CatalogOutcome {
    const { outcome, response } = result;
    if (outcome.kind === 'network_error' && response === null) {
      if (outcome.code === ABORT_CODE || signal.aborted) return timedOut('cancelled');
      if (outcome.code === TIMEOUT_CODE || now() >= deadline) return timedOut('deadline');
      return failed('network', `the transport failed: ${outcome.code}`, true);
    }
    if (response === null) {
      switch (outcome.kind) {
        case 'rate_limited':
          return rateLimited(outcome.retryAfterMs, true);
        case 'refused_by_policy':
          return failed(
            'refused_by_policy',
            `the fetcher refused the request: ${outcome.reason}`,
            true,
          );
        case 'wall':
          return failed('walled', 'a wall answered', true, true);
        default:
          return failed('http', `no response read: ${outcome.kind}`, true);
      }
    }
    const reply = readReply(response.text, response.contentType);
    // A 429 is a rate limit whatever its body says: its wait is honoured, never a rejection.
    if (
      outcome.kind === 'rate_limited' ||
      (reply.kind === 'rpc_error' && response.status === 429)
    ) {
      const named = outcome.kind === 'rate_limited' ? outcome.retryAfterMs : null;
      return rateLimited(named ?? (reply.kind === 'rpc_error' ? reply.retryAfterMs : null), true);
    }
    const transient = response.status >= 500;
    if (reply.kind === 'rpc_error') {
      if (reply.ucpCode === PROFILE_UNREACHABLE) return unreachable();
      const named = `JSON-RPC error ${reply.rpcCode ?? 'without a code'}${reply.ucpCode ? ` (${reply.ucpCode})` : ''}`;
      // A 5xx is a transient failure, never a rejection (an MCP server's -32001 is a timeout).
      if (transient) return failed('http', `HTTP ${response.status}: ${named}`, true);
      if (isProfileRejection(reply, response.status)) {
        return profileRejected(reply.ucpCode ?? String(reply.rpcCode), reply.message, profileUrl);
      }
      return failed('catalog_error', named, true);
    }
    if (reply.kind === 'ucp_error' && reply.ucpCode === PROFILE_UNREACHABLE) return unreachable();
    if (reply.kind === 'ucp_error' && !transient && isProfileRejection(reply, response.status)) {
      return profileRejected(reply.ucpCode ?? 'ucp_error', reply.message, profileUrl);
    }
    if (outcome.kind === 'wall') return failed('walled', 'a wall answered', true, true);
    if (outcome.kind !== 'ok') {
      return failed('http', `HTTP ${response.status} (${outcome.kind})`, true);
    }
    if (reply.kind === 'ucp_error') {
      return failed('catalog_error', `UCP error ${reply.ucpCode ?? 'without a code'}`, true);
    }
    if (reply.kind === 'invalid') return failed('invalid_response', reply.detail, true);
    const since = monotonic();
    const { leads, dropped } = leadsOf(
      reply.products,
      query.currency as MinorUnitCurrency,
      now(),
      monotonic,
    );
    Object.freeze(leads);
    Object.freeze(dropped);
    const returned = Object.freeze({ products: reply.products.length, total: reply.total });
    cache.set(key, leads, dropped, returned);
    remember(leads, since);
    return answered(leads, dropped, returned, 'network');
  }

  const source: CatalogSource = Object.freeze({
    async search(request: CatalogSearchRequest, ticket: UserSearchTicket): Promise<CatalogOutcome> {
      try {
        // What cannot be sent is refused before the ticket is spent or anything is scheduled.
        const check = checked(request);
        if (!check.ok) return failed('invalid_request', check.detail, false);
        let profileUrl: unknown;
        try {
          profileUrl = profileUrlNow();
        } catch {
          profileUrl = null;
        }
        if (typeof profileUrl !== 'string' || !validProfileUrl(profileUrl)) {
          return failed('invalid_request', PROFILE_SETTING_INVALID, false);
        }
        const spent = book.spend(ticket);
        if (!spent.ok) return failed('ticket_refused', TICKET_DETAIL[spent.refusal], false);
        const { query, signal } = check;
        // The request ends by the search's deadline or the ticket's end, whichever is first.
        const deadline = Math.min(check.deadline, spent.deadline);
        if (signal?.aborted) return timedOut('cancelled');
        if (now() >= deadline) return timedOut('deadline');
        const rejection = rejectionFor(profileUrl);
        if (rejection !== null) {
          return {
            kind: 'profile_rejected',
            settingsError: rejection,
            sent: false,
            coverage: coverage(true),
          };
        }
        const key = JSON.stringify([
          query.query,
          query.country,
          query.currency,
          query.language,
          query.limit,
          profileUrl,
        ]);
        const cached = cache.get(key);
        if (cached !== null) {
          return answered(cached.leads, cached.dropped, cached.returned, 'cache');
        }
        if (resting(unreachableUntilTick)) {
          return failed(
            'profile_unreachable',
            `resting after Shopify could not fetch the agent profile, until ${new Date(epochOf(unreachableUntilTick)).toISOString()}; no request made`,
            true,
          );
        }
        if (resting(pausedUntilTick)) return rateLimited(null, false);

        const settled = await exchange(
          door,
          { search: catalogSearchValue(query, profileUrl), deadline },
          signal,
          now,
        );
        if (settled.kind === 'deadline' || settled.kind === 'cancelled') {
          return timedOut(settled.kind);
        }
        if (settled.kind === 'threw') {
          if (signal.aborted) return timedOut('cancelled');
          if (now() >= deadline) return timedOut('deadline');
          return failed('network', 'the door threw', true);
        }
        return outcomeOf(settled.result, query, profileUrl, key, signal, deadline);
      } catch {
        return failed('invalid_response', 'the adapter could not read the answer', true);
      }
    },

    outboundLink(leadId: string): string | null {
      const tick = monotonic();
      expireLinks(tick);
      const link = typeof leadId === 'string' ? links.get(leadId) : undefined;
      if (link === undefined) return null;
      const age = tick - link.since;
      return age >= 0 && age <= CATALOG_METADATA_HOLD_MS ? link.url : null;
    },
  });

  return Object.freeze({ source, issuer: book.issuer });
}
