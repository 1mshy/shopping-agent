import { type Database, schema } from '@agentic-dasher/db';
import { bindReaderGet, createRequestBudget, type Fetcher } from '@agentic-dasher/fetch';
import type { SearchRoute } from '@agentic-dasher/shared';
import {
  amazonStorefront,
  type DirectoryCandidate,
  type ReaderContext,
  type StoreFingerprint,
  type StoreSearch,
  type StoreSearchResult,
  searchAmazon,
  searchBestBuyCanada,
  searchDeclaredTemplate,
  searchMagento,
  searchShopify,
  searchUcp,
  searchWoo,
} from '@agentic-dasher/sources';
import { and, asc, desc, eq, isNull, ne, notInArray, or } from 'drizzle-orm';
import type { Discover } from '../watches/service.ts';
import { createRdapTrust } from './rdap.ts';
import { createStoreDirectory } from './triage.ts';

export interface RouteSearch {
  route: SearchRoute;
  result: StoreSearchResult;
}

/**
 * A store's search requests in one lookup: robots.txt when this process has not read it yet, then
 * at most one request per route (UCP, platform or adapter, SearchAction, OpenSearch). The chain
 * stops at the first route that answers, so this caps the case where every route is tried.
 */
export const STORE_SEARCH_MAX_REQUESTS = 5;

/** At most this many stores a lookup names are searched ahead of the others. */
export const MAX_PREFERRED_STORES = 3;

/**
 * Statuses with no outcome kind of their own after which the store's UCP binding is simply not
 * there for this client: a redirect a catalog search never follows, a request or media type the
 * endpoint cannot take, an unprocessable request (UCP's refused agent profile). Any other such
 * status (Mod_Security's 406, 418, 451 and the like) looks like a refusal and is treated as one.
 */
const UCP_ABSENT_STATUS = /^HTTP_(?:3\d\d|400|405|415|422)$/;

/**
 * What a UCP answer means for the store's lookup (S§5.2: per-store UCP first).
 * - `answer`: results, even none, are the store's answer.
 * - `stop`: the host refused or could not be reached (a wall, a rate limit, an empty body, a
 *   network error, a refusal-looking status, the guard's host limit). The store's lookup ends
 *   and fails, as on every route, and is retried later.
 * - `retry`: a server error. The next route runs; when none answers, the store's lookup failed
 *   and is retried later.
 * - `absent`: UCP is not available here: no such binding or tool, an answer that cannot be used
 *   (malformed, a tool error, a refused agent profile, over the body cap), an absent-looking
 *   status, a login or payment requirement, or robots.txt disallowing the endpoint. The next
 *   route runs; when none applies, nothing applied, exactly as with no endpoint advertised.
 */
export type UcpVerdict = 'answer' | 'stop' | 'retry' | 'absent';

export function ucpVerdict(result: StoreSearchResult): UcpVerdict {
  if (result.kind === 'results') return 'answer';
  if (result.kind !== 'fetch_failed') return 'absent';
  const { outcome } = result;
  switch (outcome.kind) {
    case 'server_error':
      return 'retry';
    case 'login_required':
    case 'payment_required':
      return 'absent';
    case 'network_error':
      return UCP_ABSENT_STATUS.test(outcome.code) ? 'absent' : 'stop';
    case 'refused_by_policy':
      return outcome.reason === 'robots' || outcome.reason === 'body_size' ? 'absent' : 'stop';
    default:
      return 'stop';
  }
}

async function searchPlatform(
  input: StoreSearch,
  evidence: StoreFingerprint,
  context: ReaderContext,
): Promise<RouteSearch | null> {
  if (input.origin === amazonStorefront(input.market.country))
    return { route: 'adapter', result: await searchAmazon(input, context) };
  if (input.origin === 'https://www.bestbuy.ca' && input.market.country === 'CA')
    return { route: 'adapter', result: await searchBestBuyCanada(input, context) };
  switch (evidence.platform) {
    case 'shopify':
      if (evidence.predictiveSearch === false) return null;
      return { route: 'shopify_suggest', result: await searchShopify(input, context) };
    case 'woo':
      return { route: 'woo_store_api', result: await searchWoo(input, context) };
    case 'magento':
      return {
        route: 'magento_graphql',
        result: await searchMagento(
          { ...input, magentoGeneration: evidence.magentoGeneration },
          context,
        ),
      };
    default:
      return null;
  }
}

/**
 * Execute only the store's own routes, in S§5.2's order: the UCP catalog it advertises, then
 * platform search (or a hand-written adapter), then its declared SearchAction and OpenSearch
 * templates. UCP gives way as `ucpVerdict` says; platform search and a template give way only
 * when unsupported. A wall, timeout or rate limit ends this store's lookup. Null: no route applied.
 */
export async function searchStoreRoutes(
  input: StoreSearch,
  evidence: StoreFingerprint,
  context: ReaderContext,
): Promise<RouteSearch | null> {
  const endpoint = evidence.ucpCatalogEndpoint;
  const ucp: RouteSearch | null = endpoint
    ? { route: 'shopify_ucp', result: await searchUcp({ ...input, endpoint }, context) }
    : null;
  const verdict = ucp && ucpVerdict(ucp.result);
  if (ucp && (verdict === 'answer' || verdict === 'stop')) return ucp;
  const platform = await searchPlatform(input, evidence, context);
  if (platform && platform.result.kind !== 'unsupported') return platform;
  const seen = new Set<string>();
  for (const [route, template] of [
    ['search_action', evidence.searchAction],
    ['opensearch', evidence.openSearchTemplate],
  ] as const) {
    if (!template || seen.has(template)) continue;
    seen.add(template);
    const result = await searchDeclaredTemplate(input, template, context);
    if (result.kind !== 'unsupported') return { route, result };
  }
  // Nothing later answered. Only a UCP server error makes that a failure worth retrying; an
  // absent UCP leaves what platform search said (unsupported) or that no route applied.
  return ucp && verdict === 'retry' ? ucp : platform;
}

/**
 * Search eligible directory rows. Scheduled product reads supply the prices shown on a watch. The
 * stores a lookup names first (`preferStores`: the stores of the watch's gone listings, where the
 * product may have moved, S§5.8 "Gone listings") are searched first, whatever their country; the
 * other rows follow in the usual order, 15 stores in all. A result the lookup says it never adds
 * (`isBlocked`: a page blocked for the watch or confirmed gone) is dropped before a store's two
 * results are taken, so it takes no place.
 */
export function createDirectoryDiscovery(deps: {
  db: Database;
  fetcher: Fetcher;
  now: () => number;
}): Discover {
  const { db, fetcher, now } = deps;
  const directory = createStoreDirectory(deps);
  const registration = createRdapTrust(deps);
  const s = schema.store;
  return async ({ name, market, signal, preferStores = [], isBlocked }) => {
    const preferred: (typeof s.$inferSelect)[] = [];
    for (const p of preferStores.slice(0, MAX_PREFERRED_STORES)) {
      const row = db.orm
        .select()
        .from(s)
        .where(
          and(eq(s.host, p.host), eq(s.marketPrefix, p.marketPrefix), ne(s.trustTier, 'blocked')),
        )
        .get();
      if (row !== undefined && !preferred.some((r) => r.id === row.id)) preferred.push(row);
    }
    const rest = db.orm
      .select()
      .from(s)
      .where(
        and(
          ne(s.trustTier, 'blocked'),
          or(eq(s.country, market.country), isNull(s.country)),
          preferred.length > 0
            ? notInArray(
                s.id,
                preferred.map((r) => r.id),
              )
            : undefined,
        ),
      )
      .orderBy(
        desc(eq(s.country, market.country)),
        desc(eq(s.isShop, 'yes')),
        desc(s.lastOkAt),
        asc(s.id),
      )
      .limit(15 - preferred.length)
      .all();
    const rows = [...preferred, ...rest];
    const deadline = now() + 60_000;
    type Result = { candidates: DirectoryCandidate[]; state: 'failed' | 'answered' | 'skipped' };
    const searchStore = async (row: (typeof rows)[number]): Promise<Result> => {
      const skipped: Result = { state: 'skipped', candidates: [] };
      const fp = await directory.fingerprint({ storeId: row.id, market, signal, deadline });
      if (fp.kind !== 'fresh' && fp.kind !== 'cached') return skipped;
      if (fp.isShop !== 'yes') {
        const incomplete = fp.evidence.probes.some(
          (p) => p.outcome !== 'ok' && p.outcome !== 'not_found',
        );
        return { state: incomplete ? 'failed' : 'skipped', candidates: [] };
      }
      const context = {
        now,
        get: bindReaderGet(fetcher, {
          pageKind: 'search',
          deadline,
          signal,
          budget: createRequestBudget(STORE_SEARCH_MAX_REQUESTS),
        }),
      };
      const search = await searchStoreRoutes(
        { origin: `https://${row.host}`, marketPrefix: row.marketPrefix, market, query: name },
        fp.evidence,
        context,
      );
      if (!search || search.result.kind === 'unsupported') return skipped;
      if (search.result.kind !== 'results') return { state: 'failed', candidates: [] };
      await registration.enrich(row.id, { deadline, signal });
      const active = db.orm
        .update(s)
        .set({ searchRoute: search.route })
        .where(and(eq(s.id, row.id), ne(s.trustTier, 'blocked')))
        .returning({ id: s.id })
        .get();
      const kept = search.result.candidates.filter((c) => !isBlocked?.(c.url));
      return { state: 'answered', candidates: active ? kept.slice(0, 2) : [] };
    };
    const results: Result[] = [];
    // Preserve market priority when independent stores finish in a different order.
    for (let start = 0; start < rows.length && now() < deadline; start += 3) {
      signal.throwIfAborted();
      results.push(...(await Promise.all(rows.slice(start, start + 3).map(searchStore))));
    }
    signal.throwIfAborted();
    if (!results.some((r) => r.state === 'answered') && results.some((r) => r.state === 'failed'))
      throw new Error('Directory stores could not be read. Lookup will retry.');
    return results.flatMap((r) => r.candidates);
  };
}
