// The directory's search routes as the fast search uses them (S§5.2 "Search inside a known shop",
// S§5.6 step 2): the stores of the user's country first, at most 15, each searched through its own
// routes (directory/discover.ts `searchStoreRoutes`) after its fingerprint, with the run's guarded
// fetcher, deadline and signal. Unlike the watch lookup's `createDirectoryDiscovery`, it reports
// each store's outcome, so the coverage record can say which shops answered, failed or were not
// asked. It writes what the fingerprint writes (directory/triage.ts) and nothing else.
import { type Database, schema } from '@agentic-dasher/db';
import { bindReaderGet, createRequestBudget, type Fetcher } from '@agentic-dasher/fetch';
import type { StoreFingerprint } from '@agentic-dasher/sources';
import { and, asc, desc, eq, isNull, ne, or } from 'drizzle-orm';
import { STORE_SEARCH_MAX_REQUESTS, searchStoreRoutes } from '../directory/discover.ts';
import { createStoreDirectory } from '../directory/triage.ts';
import {
  DIRECTORY_STORES,
  type DirectorySearch,
  STORE_SEARCH_LINKS,
  type StoreSearchReport,
} from './types.ts';

/**
 * The probes of a fingerprint that did not settle: neither answered (`ok`, `not_found`) nor
 * refused for their own path (robots.txt, the body cap), as triage.ts `unexpired` counts them.
 */
function unsettled(evidence: StoreFingerprint): StoreFingerprint['probes'] {
  return evidence.probes.filter(
    (p) =>
      p.outcome !== 'ok' &&
      p.outcome !== 'not_found' &&
      !(p.outcome === 'refused_by_policy' && (p.reason === 'robots' || p.reason === 'body_size')),
  );
}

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
      // `attempted` is about requests made in this run: every request goes through `asked`.
      let requests = 0;
      const asked: Fetcher = {
        get: (request) => {
          requests += 1;
          return fetcher.get(request);
        },
      };
      const skipped = (): StoreSearchReport => ({ state: 'skipped', requests });
      const failed = (walled: boolean): StoreSearchReport => ({
        state: 'failed',
        walled,
        requests,
      });
      const answered = (urls: readonly string[]): StoreSearchReport => ({
        state: 'answered',
        urls,
        requests,
      });
      const directory = createStoreDirectory({ db, fetcher: asked, now });
      // Each outcome of the fingerprint, mapped on purpose (a throw passes to the pipeline, which
      // counts the store asked and failed):
      // - `missing` (the row went), `blocked` (trust): nothing asked, skipped;
      // - `cancelled` (the run was cut around it): failed if it had asked something, else skipped;
      // - `fresh` (asked now) and not a shop: settled, it answered (not a shop); unsettled, failed
      //   (walled for a wall);
      // - `cached` (asked nothing now) and not a shop: skipped, whatever its old probes say;
      // - a shop, fresh or cached: its own search routes, attempted by what they ask.
      const fp = await directory.fingerprint({ storeId: store.storeId, market, signal, deadline });
      switch (fp.kind) {
        case 'missing':
        case 'blocked':
          return skipped();
        case 'cancelled':
          return requests > 0 ? failed(false) : skipped();
        case 'fresh':
        case 'cached':
          break;
      }
      if (fp.isShop !== 'yes') {
        if (fp.kind === 'cached') return skipped();
        const open = unsettled(fp.evidence);
        if (open.length === 0) return answered([]);
        return failed(open.some((p) => p.outcome === 'wall'));
      }
      const found = await searchStoreRoutes(
        { origin: `https://${store.host}`, marketPrefix: store.marketPrefix, market, query },
        fp.evidence,
        {
          now,
          get: bindReaderGet(asked, {
            pageKind: 'search',
            deadline,
            signal,
            budget: createRequestBudget(STORE_SEARCH_MAX_REQUESTS),
          }),
        },
      );
      // Nothing asked in this run (a cached shop no route applies to): not attempted.
      if (requests === 0) return skipped();
      if (found === null || found.result.kind === 'unsupported') return answered([]);
      if (found.result.kind !== 'results') {
        const walled = found.result.kind === 'fetch_failed' && found.result.outcome.kind === 'wall';
        return failed(walled);
      }
      return answered(found.result.candidates.slice(0, STORE_SEARCH_LINKS).map((c) => c.url));
    },
  };
}
