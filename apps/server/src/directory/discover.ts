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
import { and, asc, desc, eq, isNull, ne, or } from 'drizzle-orm';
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

/**
 * Whether a UCP answer leaves the store's next route worth asking (S§5.2: per-store UCP first).
 * Yes when the store answered without refusing the client: no such binding or tool, an answer
 * that cannot be used (malformed, a tool error, a refused agent profile), a status with no kind
 * of its own (a redirect a catalog search never follows, a 4xx), a login or payment requirement,
 * a server error, or robots.txt disallowing the endpoint. No when the host refused or could not
 * be reached (a wall, a rate limit, an empty body, a network error, the guard's host limit):
 * those end the store's lookup, as they do for every route. Results, even none, are the answer.
 */
export function ucpUnavailable(result: StoreSearchResult): boolean {
  if (result.kind !== 'fetch_failed') return result.kind !== 'results';
  const { outcome } = result;
  switch (outcome.kind) {
    case 'login_required':
    case 'payment_required':
    case 'server_error':
      return true;
    case 'network_error':
      return /^HTTP_\d{3}$/.test(outcome.code);
    case 'refused_by_policy':
      return outcome.reason === 'robots' || outcome.reason === 'body_size';
    default:
      return false;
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
 * templates. UCP gives way as `ucpUnavailable` says; platform search and a template give way only
 * when unsupported. A wall, timeout or rate limit ends this store's lookup.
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
  if (ucp && !ucpUnavailable(ucp.result)) return ucp;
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
  // Nothing later answered: a failed UCP request is the store's failure, else nothing applied.
  return ucp && ucp.result.kind !== 'unsupported' ? ucp : (platform ?? ucp);
}

/** Search eligible directory rows. Scheduled product reads supply the prices shown on a watch. */
export function createDirectoryDiscovery(deps: {
  db: Database;
  fetcher: Fetcher;
  now: () => number;
}): Discover {
  const { db, fetcher, now } = deps;
  const directory = createStoreDirectory(deps);
  const registration = createRdapTrust(deps);
  const s = schema.store;
  return async ({ name, market, signal }) => {
    const rows = db.orm
      .select()
      .from(s)
      .where(and(ne(s.trustTier, 'blocked'), or(eq(s.country, market.country), isNull(s.country))))
      .orderBy(
        desc(eq(s.country, market.country)),
        desc(eq(s.isShop, 'yes')),
        desc(s.lastOkAt),
        asc(s.id),
      )
      .limit(15)
      .all();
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
      return { state: 'answered', candidates: active ? search.result.candidates.slice(0, 2) : [] };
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
