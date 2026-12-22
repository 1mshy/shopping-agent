// The 24-hour web-search cache (S§5.3; migration 0010 `search_query_cache`): one entry per
// provider, normalised query (normalise.ts) with the engines the provider is configured with
// (cacheQueryKey), and market. Only an answer with hits is written (an empty answer from free
// engines is too often a quiet failure to keep for a day). An entry is used while it is younger
// than 24 hours, never from its 24th hour on, and `purgeExpired` deletes it.
// Nothing schedules the purge yet: the unit that wires the server's jobs (P2-6a) is to call
// `purgeSearchCache` (sqlite.ts) on a schedule, hourly or at least daily; an expired entry is never
// used meanwhile, so a late purge only costs disk. A hit is cleaned again when it is read
// (search.ts), and an entry with no valid hit left is a miss. In memory here; SQLite in sqlite.ts.

import { createHash } from 'node:crypto';
import { PROVIDER_ID } from './types.ts';

/** An entry is used while younger than this. */
export const SEARCH_CACHE_TTL_MS = 86_400_000;

export interface CacheKey {
  readonly provider: string;
  /** The normalised query, with the provider's engine list (cacheQueryKey). */
  readonly queryKey: string;
  readonly country: string;
  readonly language: string;
}

/**
 * The `queryKey` of a provider's entry: the normalised query and, on a second line, a digest of the
 * engines the provider is configured with, so an answer is not used after that list changes. The
 * order of the list does not count, and the engines one call asked (those with a token) never do. A
 * provider that is its own one engine (Tavily, Exa) has no list: its key is the query. A normalised
 * query holds no line break, so the two parts cannot be confused; the digest keeps the key inside
 * the table's 512 characters whatever the list.
 */
export function cacheQueryKey(query: string, provider: string, engines: readonly string[]): string {
  if (engines.length === 1 && engines[0] === provider) return query;
  const list = JSON.stringify([...engines].sort());
  return `${query}\n${createHash('sha256').update(list).digest('hex').slice(0, 16)}`;
}

/** One stored hit; `engine` is the provider's own engine name. */
export interface StoredHit {
  readonly url: string;
  readonly title: string;
  readonly snippet: string;
  readonly engine: string;
}

export interface CachedAnswer {
  readonly hits: readonly StoredHit[];
  /** The provider's engines that answered. */
  readonly engines: readonly string[];
  /** Epoch ms. */
  readonly fetchedAt: number;
}

export interface QueryCache {
  /** The entry if it is fresh at `now` (fetched at or before now, less than 24 hours ago). */
  get(key: CacheKey, now: number): CachedAnswer | null;
  /** Writes or replaces the entry. */
  put(key: CacheKey, answer: CachedAnswer): void;
  /** Deletes every entry 24 hours old or older at `now`; returns how many. */
  purgeExpired(now: number): number;
}

/**
 * True for a provider id this cache must never key: one that starts with `catalog` or `shopify`.
 * Nothing from the Shopify Global Catalog may be stored (S§5.3: "no Catalog payload written to the
 * product database"; its prices are held at most 10 minutes), so the cache refuses such an id, and
 * createWebSearch refuses such a provider.
 */
export function isCatalogProviderId(provider: string): boolean {
  return typeof provider !== 'string' || /^(catalog|shopify)/i.test(provider);
}

/**
 * Throws a RangeError for a key whose provider is not a provider id (PROVIDER_ID, the rule
 * createWebSearch enforces: so no space, invisible or fullwidth letter can disguise one), or is
 * one this cache must never store (isCatalogProviderId).
 */
export function assertCacheKey(key: CacheKey): void {
  if (typeof key?.provider !== 'string' || !PROVIDER_ID.test(key.provider)) {
    throw new RangeError('not a provider id');
  }
  if (isCatalogProviderId(key.provider)) {
    throw new RangeError('the search cache stores nothing from the Shopify Catalog');
  }
}

/** True while an entry fetched at `fetchedAt` may answer at `now`. */
export function isFresh(fetchedAt: number, now: number): boolean {
  return fetchedAt <= now && now - fetchedAt < SEARCH_CACHE_TTL_MS;
}

/** The stored hits that have the shape this module writes; anything else is dropped. */
export function storedHits(value: unknown): StoredHit[] {
  if (!Array.isArray(value)) return [];
  const hits: StoredHit[] = [];
  for (const item of value) {
    if (typeof item !== 'object' || item === null) continue;
    const { url, title, snippet, engine } = item as Record<string, unknown>;
    if (
      typeof url === 'string' &&
      typeof title === 'string' &&
      typeof snippet === 'string' &&
      typeof engine === 'string'
    ) {
      hits.push({ url, title, snippet, engine });
    }
  }
  return hits;
}

/** The engine names of a stored list; anything else is dropped. */
export function storedEngines(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((e): e is string => typeof e === 'string') : [];
}

function keyOf(key: CacheKey): string {
  return JSON.stringify([key.provider, key.queryKey, key.country, key.language]);
}

/** A QueryCache in process memory. */
export function memoryQueryCache(): QueryCache {
  const entries = new Map<string, CachedAnswer>();
  return {
    get(key, now) {
      assertCacheKey(key);
      const entry = entries.get(keyOf(key));
      return entry !== undefined && isFresh(entry.fetchedAt, now) ? entry : null;
    },
    put(key, answer) {
      assertCacheKey(key);
      entries.set(keyOf(key), {
        hits: answer.hits.map((h) => ({ ...h })),
        engines: [...answer.engines],
        fetchedAt: Math.floor(answer.fetchedAt),
      });
    },
    purgeExpired(now) {
      let count = 0;
      for (const [k, entry] of entries) {
        if (now - entry.fetchedAt >= SEARCH_CACHE_TTL_MS) {
          entries.delete(k);
          count++;
        }
      }
      return count;
    },
  };
}
