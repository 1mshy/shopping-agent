// The Catalog's in-memory cache, within Shopify's limits (lab/catalog/SOURCES.md §5 "Caching
// limits"): price and availability at most `CATALOG_PRICE_HOLD_MS` (10 minutes), other product
// metadata at most `CATALOG_METADATA_HOLD_MS` (24 hours). Keyed by the whole request (query,
// market, limit, profile). Nothing here is written anywhere but this process's memory. Ages are
// read on the source's monotonic clock, so setting the wall clock back extends nothing; an entry
// whose clock reads earlier than when it was stored is dropped.
//
// A search whose answer is at most 10 minutes old is served whole, with no request. One between
// 10 minutes and 24 hours old is served without the Catalog's price and availability (the leads
// are re-read at the shop anyway), also with no request: Shopify asks for no more data than
// needed, and keyless access is limited per IP address. Past 24 hours the entry is gone. The leads
// arrays are frozen going in and coming out, so no caller can change what another one is served.
import { CATALOG_METADATA_HOLD_MS, CATALOG_PRICE_HOLD_MS, type CatalogLead } from './lead.ts';
import type { CatalogDropCounts } from './wire.ts';

/** How much the Catalog returned (P2-V3): counts, for the coverage record. */
export interface CatalogReturned {
  /** The products in the answer, before any was dropped. */
  readonly products: number;
  /** How many it said it has for the query; null when it did not say. */
  readonly total: number | null;
}

/** Searches held at once; the oldest goes first. */
export const CATALOG_CACHE_MAX_ENTRIES = 200;

interface Entry {
  /** When it was stored, on the monotonic clock. */
  readonly since: number;
  leads: readonly CatalogLead[];
  priced: boolean;
  readonly dropped: CatalogDropCounts;
  readonly returned: CatalogReturned;
}

export interface CachedSearch {
  /** A frozen array. */
  readonly leads: readonly CatalogLead[];
  /** False once the Catalog's price and availability are past their 10 minutes. */
  readonly priced: boolean;
  readonly dropped: CatalogDropCounts;
  readonly returned: CatalogReturned;
}

export interface CatalogCache {
  get(key: string): CachedSearch | null;
  /** Stores a copy of `leads`, frozen, as fetched now. */
  set(
    key: string,
    leads: readonly CatalogLead[],
    dropped: CatalogDropCounts,
    returned: CatalogReturned,
  ): void;
  readonly size: number;
}

/** `monotonic`: the source's clock in milliseconds, which never goes back. */
export function createCatalogCache(
  monotonic: () => number,
  maxEntries = CATALOG_CACHE_MAX_ENTRIES,
): CatalogCache {
  const entries = new Map<string, Entry>();

  /** Forgets what is past its lifetime: prices after 10 minutes, the rest after 24 hours. */
  function expire(tick: number): void {
    for (const [key, entry] of entries) {
      const age = tick - entry.since;
      if (!(age >= 0 && age <= CATALOG_METADATA_HOLD_MS)) entries.delete(key);
      else if (entry.priced && age > CATALOG_PRICE_HOLD_MS) {
        entry.leads = Object.freeze(entry.leads.map((lead) => lead.withoutPrice()));
        entry.priced = false;
      }
    }
  }

  return {
    get(key) {
      expire(monotonic());
      const entry = entries.get(key);
      if (entry === undefined) return null;
      const { leads, priced, dropped, returned } = entry;
      return { leads, priced, dropped, returned };
    },
    set(key, leads, dropped, returned) {
      const tick = monotonic();
      expire(tick);
      entries.delete(key);
      const held = Object.freeze([...leads]);
      entries.set(key, { since: tick, leads: held, priced: true, dropped, returned });
      for (const oldest of entries.keys()) {
        if (entries.size <= maxEntries) break;
        entries.delete(oldest);
      }
    },
    get size() {
      return entries.size;
    },
  };
}
