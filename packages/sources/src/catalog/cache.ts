// The Catalog's in-memory cache, within Shopify's limits (lab/catalog/SOURCES.md §5 "Caching
// limits"): price and availability at most `CATALOG_PRICE_HOLD_MS` (10 minutes), other product
// metadata at most `CATALOG_METADATA_HOLD_MS` (24 hours). Keyed by the whole request (query,
// market, limit, profile). Nothing here is written anywhere but this process's memory, and the
// clock is the caller's.
//
// A search whose answer is at most 10 minutes old is served whole, with no request. One between
// 10 minutes and 24 hours old is served without the Catalog's price and availability (the leads
// are re-read at the shop anyway), also with no request: Shopify asks for no more data than
// needed, and keyless access is limited per IP address. Past 24 hours the entry is gone.
import { CATALOG_METADATA_HOLD_MS, CATALOG_PRICE_HOLD_MS, type CatalogLead } from './lead.ts';
import type { CatalogDropCounts } from './wire.ts';

/** Searches held at once; the oldest goes first. */
export const CATALOG_CACHE_MAX_ENTRIES = 200;

interface Entry {
  readonly fetchedAt: number;
  leads: readonly CatalogLead[];
  priced: boolean;
  readonly dropped: CatalogDropCounts;
}

export interface CachedSearch {
  readonly fetchedAt: number;
  readonly leads: readonly CatalogLead[];
  /** False once the Catalog's price and availability are past their 10 minutes. */
  readonly priced: boolean;
  readonly dropped: CatalogDropCounts;
}

export interface CatalogCache {
  get(key: string): CachedSearch | null;
  set(
    key: string,
    fetchedAt: number,
    leads: readonly CatalogLead[],
    dropped: CatalogDropCounts,
  ): void;
  readonly size: number;
}

export function createCatalogCache(
  now: () => number,
  maxEntries = CATALOG_CACHE_MAX_ENTRIES,
): CatalogCache {
  const entries = new Map<string, Entry>();

  /** Forgets what is past its lifetime at `at`: prices after 10 minutes, the rest after 24 hours. */
  function expire(at: number): void {
    for (const [key, entry] of entries) {
      const age = at - entry.fetchedAt;
      if (age > CATALOG_METADATA_HOLD_MS) entries.delete(key);
      else if (entry.priced && age > CATALOG_PRICE_HOLD_MS) {
        entry.leads = entry.leads.map((lead) => lead.withoutPrice());
        entry.priced = false;
      }
    }
  }

  return {
    get(key) {
      expire(now());
      const entry = entries.get(key);
      return entry === undefined ? null : { ...entry };
    },
    set(key, fetchedAt, leads, dropped) {
      expire(now());
      entries.delete(key);
      entries.set(key, { fetchedAt, leads, priced: true, dropped });
      for (const oldest of entries.keys()) {
        if (entries.size <= maxEntries) break;
        entries.delete(oldest);
      }
      expire(now());
    },
    get size() {
      return entries.size;
    },
  };
}
