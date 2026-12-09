// The directory's search routes as the fast search uses them (S§5.2 "Search inside a known shop",
// S§5.6 step 2): the stores of the user's country first, at most 15, each searched through its own
// routes (directory/discover.ts `searchStoreRoutes`) after its fingerprint, with the run's guarded
// fetcher, deadline and signal. Unlike the watch lookup's `createDirectoryDiscovery`, it reports
// each store's outcome, so the coverage record can say which shops answered, failed or were
// skipped. It writes what the fingerprint writes (directory/triage.ts) and nothing else.
import { type Database, schema } from '@agentic-dasher/db';
import { bindReaderGet, createRequestBudget, type Fetcher } from '@agentic-dasher/fetch';
import { and, asc, desc, eq, isNull, ne, or } from 'drizzle-orm';
import { STORE_SEARCH_MAX_REQUESTS, searchStoreRoutes } from '../directory/discover.ts';
import { createStoreDirectory } from '../directory/triage.ts';
import { DIRECTORY_STORES, type DirectorySearch, STORE_SEARCH_LINKS } from './types.ts';

export function createDirectorySearch(deps: {
  readonly db: Database;
  readonly now: () => number;
}): DirectorySearch {
  const { db, now } = deps;
  const s = schema.store;
  return {
    stores(market) {
      return db.orm
        .select({ storeId: s.id, host: s.host, marketPrefix: s.marketPrefix })
        .from(s)
        .where(
          and(ne(s.trustTier, 'blocked'), or(eq(s.country, market.country), isNull(s.country))),
        )
        .orderBy(
          desc(eq(s.country, market.country)),
          desc(eq(s.isShop, 'yes')),
          desc(s.lastOkAt),
          asc(s.id),
        )
        .limit(DIRECTORY_STORES)
        .all();
    },
    async search(store, query, market, signal, deadline, fetcher: Fetcher) {
      const directory = createStoreDirectory({ db, fetcher, now });
      const fp = await directory.fingerprint({ storeId: store.storeId, market, signal, deadline });
      if (fp.kind === 'cancelled') return { state: 'failed', walled: false };
      if (fp.kind !== 'fresh' && fp.kind !== 'cached') return { state: 'skipped' };
      if (fp.isShop !== 'yes') {
        const incomplete = fp.evidence.probes.some(
          (p) => p.outcome !== 'ok' && p.outcome !== 'not_found',
        );
        return incomplete ? { state: 'failed', walled: false } : { state: 'skipped' };
      }
      const found = await searchStoreRoutes(
        { origin: `https://${store.host}`, marketPrefix: store.marketPrefix, market, query },
        fp.evidence,
        {
          now,
          get: bindReaderGet(fetcher, {
            pageKind: 'search',
            deadline,
            signal,
            budget: createRequestBudget(STORE_SEARCH_MAX_REQUESTS),
          }),
        },
      );
      if (found === null || found.result.kind === 'unsupported') return { state: 'skipped' };
      if (found.result.kind !== 'results') {
        const walled = found.result.kind === 'fetch_failed' && found.result.outcome.kind === 'wall';
        return { state: 'failed', walled };
      }
      return {
        state: 'answered',
        urls: found.result.candidates.slice(0, STORE_SEARCH_LINKS).map((c) => c.url),
      };
    },
  };
}
