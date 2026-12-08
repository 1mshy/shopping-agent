// The Shopify Global Catalog adapter (S§5.3): a switchable lead source for user-initiated searches
// only, called once per fast search (S§5.6 step 2). It asks the project's fetcher for packages/
// fetch's Global Catalog operation (global-catalog.ts there): it hands over a validated value and
// packages/fetch builds the one JSON-RPC POST to `catalog.shopify.com/api/ucp/mcp`, through the
// guard, pacing and the wall classifier. It enforces Shopify's terms in code:
//   - price and availability held at most 10 minutes, other metadata at most 24 hours (cache.ts,
//     `CatalogPriceHint.at`, and the outbound-link lookup below);
//   - no Catalog payload persisted: this module imports no database, file or storage module, and a
//     lead or a price hint refuses to be serialised (lead.ts);
//   - attribution kept intact: a lead's `outboundUrl` and `checkoutUrl` are the Catalog's strings,
//     never parsed and rebuilt, and the seller's name, id and domain are kept as sent (wire.ts);
//   - never called from watches, sweeps or scheduled jobs: `search` requires a `UserSearchTicket`
//     (ticket.ts);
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
import { type CatalogCache, createCatalogCache } from './cache.ts';
import { CATALOG_METADATA_HOLD_MS, type CatalogLead } from './lead.ts';
import { spendTicket, type TicketRefusal, type UserSearchTicket } from './ticket.ts';
import {
  AGENT_PROFILE_URL,
  CATALOG_DEFAULT_LIMIT,
  CATALOG_ENDPOINT,
  CATALOG_MAX_LIMIT,
  CATALOG_MAX_QUERY_LENGTH,
  type CatalogDropCounts,
  type CatalogQuery,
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
/** Outbound links held for `outboundLink` at once (200 searches of 100 leads); oldest go first. */
const MAX_LINKS = 20_000;

/**
 * The one request the adapter makes: packages/fetch's Global Catalog operation, a subset of its
 * `FetcherRequest`. packages/fetch builds the method, headers and body from `globalCatalogSearch`.
 */
export interface CatalogFetchRequest {
  readonly url: typeof CATALOG_ENDPOINT;
  readonly rung: 'api';
  readonly pageKind: 'api';
  readonly globalCatalogSearch: GlobalCatalogSearch;
  /** Epoch milliseconds on the fetcher's clock: the request ends by then. */
  readonly deadline: number;
  /** Fires when the caller cancels or the deadline comes. */
  readonly signal: AbortSignal;
}

/**
 * What the adapter needs of the project's fetcher (`createFetcher` in packages/fetch): its `get`.
 * A `Fetcher` is one; a test may script it.
 */
export interface CatalogFetcher {
  get(request: CatalogFetchRequest): Promise<PageResult>;
}

export interface CatalogSourceConfig {
  readonly fetcher: CatalogFetcher;
  /** The agent-profile URL (a setting); `AGENT_PROFILE_URL` when absent. */
  readonly profileUrl?: string;
  /** Epoch milliseconds: the clock of deadlines, tickets, rests and the cache. Use the fetcher's. */
  readonly now?: () => number;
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
  /** The search's deadline, epoch milliseconds on the source's clock. */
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
}

/** The settings error that switches the source off (S§5.3): it names Shopify's code. */
export interface CatalogSettingsError {
  readonly source: 'shopify_global_catalog';
  /** UCP's code (`profile_malformed`, ...), else the JSON-RPC code as text (`-32001`). */
  readonly code: string;
  readonly profileUrl: string;
  /** Code-written. */
  readonly message: string;
  /** Shopify's own words, at most 200 characters: data, shown as is, never acted on (S§2.7). */
  readonly serverMessage: string | null;
}

export type CatalogFailure =
  /** The ticket was refused: no request was made (`detail` says why). */
  | 'ticket_refused'
  /** The query or market cannot be sent (no request made). */
  | 'invalid_request'
  /** The transport could not reach Shopify (`detail` carries its code). */
  | 'network'
  /** The guarded fetcher refused the request (budget, host limit, robots, the guard). */
  | 'refused_by_policy'
  /** A wall in front of the endpoint. */
  | 'walled'
  /** A status that is not 2xx with no JSON-RPC reason. */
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
      readonly leads: readonly CatalogLead[];
      /** `network`: Shopify answered now; `cache`: the answer was held (see cache.ts). */
      readonly servedFrom: 'network' | 'cache';
    })
  | (Common & { readonly kind: 'no_leads'; readonly servedFrom: 'network' | 'cache' })
  | (Common & {
      readonly kind: 'timed_out';
      /** `deadline`: the search's deadline came; `cancelled`: the caller's signal fired. */
      readonly cause: 'deadline' | 'cancelled';
    })
  | (Common & {
      readonly kind: 'rate_limited';
      /** From Retry-After or `error.data.retry_after`; null when Shopify named no wait. */
      readonly retryAfterMs: number | null;
      /** When the source will ask again, epoch milliseconds; until then it answers this. */
      readonly pausedUntil: number;
      /** False when the source was still resting and made no request. */
      readonly sent: boolean;
    })
  | (Common & {
      readonly kind: 'profile_rejected';
      /** Switch the Catalog source off with this error; every request is refused alike. */
      readonly settingsError: CatalogSettingsError;
      /** False when an earlier rejection was repeated without a request. */
      readonly sent: boolean;
    })
  | (Common & {
      readonly kind: 'failed';
      readonly reason: CatalogFailure;
      /** Code-written, for logs and Diagnostics. */
      readonly detail: string;
    });

export interface CatalogSource {
  /**
   * One Catalog search for a search a person started. Never throws: every failure is an outcome.
   * The ticket is spent by one call (see ticket.ts).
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
  not_a_ticket: 'the call carries no ticket of a user-started search',
  expired: "the ticket's search is over",
  spent: 'the ticket has made all the Catalog searches one user search may make',
};

/** The query and market as sent, or why they cannot be. */
function checked(
  request: CatalogSearchRequest,
): { ok: true; query: CatalogQuery } | { ok: false; detail: string } {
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
    !Number.isFinite(request.deadline) && 'the deadline is not a number',
  ].filter((p): p is string => typeof p === 'string');
  if (problems.length > 0 || !language.success) return { ok: false, detail: problems.join('; ') };
  return {
    ok: true,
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
 * Runs the fetcher under the deadline and the caller's signal: whatever it does, the call ends by
 * the deadline or at the cancel, and the request's own signal fires then too.
 */
async function exchange(
  fetcher: CatalogFetcher,
  request: Omit<CatalogFetchRequest, 'signal'>,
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
    .then(() => fetcher.get({ ...request, signal: controller.signal }))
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

export function createCatalogSource(config: CatalogSourceConfig): CatalogSource {
  const profileUrl = config.profileUrl ?? AGENT_PROFILE_URL;
  if (!validProfileUrl(profileUrl)) {
    throw new RangeError(
      'the agent-profile URL must be an absolute https URL on a domain name, without credentials',
    );
  }
  const { fetcher } = config;
  if (typeof fetcher?.get !== 'function') throw new TypeError('a fetcher is required');
  const now = config.now ?? Date.now;
  const cache: CatalogCache = createCatalogCache(now);
  const links = new Map<string, { readonly url: string; readonly fetchedAt: number }>();
  let pausedUntil = 0;
  let unreachableUntil = 0;
  let rejected: CatalogSettingsError | null = null;

  /** Forgets every link past its 24 hours at `at` (insertion order is fetch order). */
  function expireLinks(at: number): void {
    for (const [id, link] of links) {
      if (at - link.fetchedAt <= CATALOG_METADATA_HOLD_MS) break;
      links.delete(id);
    }
  }

  function remember(leads: readonly CatalogLead[]): void {
    expireLinks(now());
    for (const lead of leads)
      links.set(lead.id, { url: lead.outboundUrl, fetchedAt: lead.fetchedAt });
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

  const rateLimited = (retryAfterMs: number | null, sent: boolean): CatalogOutcome => {
    if (sent) pausedUntil = now() + (retryAfterMs ?? CATALOG_RATE_LIMIT_PAUSE_MS);
    return { kind: 'rate_limited', retryAfterMs, pausedUntil, sent, coverage: coverage(true) };
  };

  const unreachable = (): CatalogOutcome => {
    unreachableUntil = now() + CATALOG_PROFILE_UNREACHABLE_PAUSE_MS;
    return failed(
      'profile_unreachable',
      `Shopify could not fetch the agent profile; the source rests until ${new Date(unreachableUntil).toISOString()}`,
      true,
    );
  };

  const profileRejected = (code: string, serverMessage: string | null): CatalogOutcome => {
    rejected = {
      source: 'shopify_global_catalog',
      code,
      profileUrl,
      message: `Shopify refused the agent profile (${code}); the Shopify Catalog source is off until the profile setting is fixed.`,
      serverMessage,
    };
    return {
      kind: 'profile_rejected',
      settingsError: rejected,
      sent: true,
      coverage: coverage(true),
    };
  };

  const answered = (
    leads: readonly CatalogLead[],
    dropped: CatalogDropCounts,
    servedFrom: 'network' | 'cache',
  ): CatalogOutcome => {
    const cov = coverage(true, { completed: true, leads: leads.length, dropped });
    return leads.length > 0
      ? { kind: 'leads', leads, servedFrom, coverage: cov }
      : { kind: 'no_leads', servedFrom, coverage: cov };
  };

  /** What Shopify's answer means (shapes: wire.ts). A completed answer is cached under `key`. */
  function outcomeOf(
    result: PageResult,
    query: CatalogQuery,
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
    if (reply.kind === 'rpc_error') {
      if (reply.ucpCode === PROFILE_UNREACHABLE) return unreachable();
      if (reply.rpcCode === PROFILE_REJECTION_RPC_CODE || isProfileCode(reply.ucpCode)) {
        return profileRejected(reply.ucpCode ?? String(reply.rpcCode), reply.message);
      }
      if (outcome.kind === 'rate_limited' || response.status === 429) {
        return rateLimited(
          outcome.kind === 'rate_limited'
            ? (outcome.retryAfterMs ?? reply.retryAfterMs)
            : reply.retryAfterMs,
          true,
        );
      }
      return failed(
        'catalog_error',
        `JSON-RPC error ${reply.rpcCode ?? 'without a code'}${reply.ucpCode ? ` (${reply.ucpCode})` : ''}`,
        true,
      );
    }
    if (reply.kind === 'ucp_error' && reply.ucpCode === PROFILE_UNREACHABLE) return unreachable();
    if (reply.kind === 'ucp_error' && isProfileCode(reply.ucpCode)) {
      return profileRejected(reply.ucpCode ?? 'ucp_error', reply.message);
    }
    if (outcome.kind === 'rate_limited') return rateLimited(outcome.retryAfterMs, true);
    if (outcome.kind === 'wall') return failed('walled', 'a wall answered', true, true);
    if (outcome.kind !== 'ok') {
      return failed('http', `HTTP ${response.status} (${outcome.kind})`, true);
    }
    if (reply.kind === 'ucp_error') {
      return failed('catalog_error', `UCP error ${reply.ucpCode ?? 'without a code'}`, true);
    }
    if (reply.kind === 'invalid') return failed('invalid_response', reply.detail, true);
    const fetchedAt = now();
    const { leads, dropped } = leadsOf(
      reply.products,
      query.currency as MinorUnitCurrency,
      fetchedAt,
    );
    Object.freeze(dropped);
    cache.set(key, fetchedAt, leads, dropped);
    remember(leads);
    return answered(leads, dropped, 'network');
  }

  return {
    async search(request, ticket) {
      try {
        const refusal = spendTicket(ticket, now());
        if (refusal !== null) return failed('ticket_refused', TICKET_DETAIL[refusal], false);
        const check = checked(request);
        if (!check.ok) return failed('invalid_request', check.detail, false);
        const { query } = check;
        const { deadline, signal } = request;
        if (signal?.aborted) return timedOut('cancelled');
        if (now() >= deadline) return timedOut('deadline');
        if (rejected !== null) {
          return {
            kind: 'profile_rejected',
            settingsError: rejected,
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
        if (cached !== null) return answered(cached.leads, cached.dropped, 'cache');
        if (now() < unreachableUntil) {
          return failed(
            'profile_unreachable',
            `resting after Shopify could not fetch the agent profile, until ${new Date(unreachableUntil).toISOString()}; no request made`,
            true,
          );
        }
        if (now() < pausedUntil) return rateLimited(null, false);

        const settled = await exchange(
          fetcher,
          {
            url: CATALOG_ENDPOINT,
            rung: 'api',
            pageKind: 'api',
            globalCatalogSearch: catalogSearchValue(query, profileUrl),
            deadline,
          },
          signal,
          now,
        );
        if (settled.kind === 'deadline' || settled.kind === 'cancelled') {
          return timedOut(settled.kind);
        }
        if (settled.kind === 'threw') {
          if (signal.aborted) return timedOut('cancelled');
          if (now() >= deadline) return timedOut('deadline');
          return failed('network', 'the fetcher threw', true);
        }
        return outcomeOf(settled.result, query, key, signal, deadline);
      } catch {
        return failed('invalid_response', 'the adapter could not read the answer', true);
      }
    },

    outboundLink(leadId) {
      const at = now();
      expireLinks(at);
      const link = typeof leadId === 'string' ? links.get(leadId) : undefined;
      return link !== undefined && at - link.fetchedAt <= CATALOG_METADATA_HOLD_MS
        ? link.url
        : null;
    },
  };
}
