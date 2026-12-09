// The bucket store and the query cache on their tables (migration 0010: `search_engine_bucket`,
// `search_query_cache`), through Drizzle. Instants are stored as UTC ISO strings with three
// fractional digits (S§4), so text order is time order.
import { type Database, schema } from '@agentic-dasher/db';
import { and, eq, lte } from 'drizzle-orm';
import { assertEngineKey, type BucketRow, type BucketStore } from './bucket.ts';
import {
  assertCacheKey,
  type CacheKey,
  isFresh,
  type QueryCache,
  SEARCH_CACHE_TTL_MS,
  storedEngines,
  storedHits,
} from './cache.ts';

const { searchEngineBucket, searchQueryCache } = schema;

const STORED_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Epoch ms as the tables store an instant; a fraction of a millisecond rounds up. */
function toStored(ms: number): string {
  if (!Number.isFinite(ms)) throw new RangeError('not an instant');
  const text = new Date(Math.ceil(ms)).toISOString();
  if (!STORED_INSTANT.test(text)) throw new RangeError('instant out of range');
  return text;
}

function fromStored(text: string): number {
  if (!STORED_INSTANT.test(text)) throw new RangeError('not a stored instant');
  return Date.parse(text);
}

/** `search_engine_bucket` rows in the app database. Each update is one BEGIN IMMEDIATE transaction. */
export function sqliteBucketStore(db: Database): BucketStore {
  const read = (engine: string): BucketRow | null => {
    const row = db.orm
      .select()
      .from(searchEngineBucket)
      .where(eq(searchEngineBucket.engine, engine))
      .get();
    if (row === undefined) return null;
    return {
      tokens: row.tokens,
      refilledAt: fromStored(row.refilledAt),
      backoffUntil: row.backoffUntil === null ? null : fromStored(row.backoffUntil),
    };
  };
  return {
    read,
    update(engine, fn) {
      assertEngineKey(engine);
      // Boxed, so Drizzle's check that a sync transaction returns no promise can see it does not.
      const box = db.orm.transaction(
        (tx) => {
          const before = tx
            .select()
            .from(searchEngineBucket)
            .where(eq(searchEngineBucket.engine, engine))
            .get();
          const { row, result } = fn(
            before === undefined
              ? null
              : {
                  tokens: before.tokens,
                  refilledAt: fromStored(before.refilledAt),
                  backoffUntil:
                    before.backoffUntil === null ? null : fromStored(before.backoffUntil),
                },
          );
          if (!Number.isSafeInteger(row.tokens) || row.tokens < 0 || row.tokens > 1_000_000) {
            throw new RangeError('a bucket level is a whole number from 0 to 1,000,000');
          }
          const values = {
            tokens: row.tokens,
            refilledAt: toStored(row.refilledAt),
            backoffUntil: row.backoffUntil === null ? null : toStored(row.backoffUntil),
          };
          tx.insert(searchEngineBucket)
            .values({ engine, ...values })
            .onConflictDoUpdate({ target: searchEngineBucket.engine, set: values })
            .run();
          return { result };
        },
        { behavior: 'immediate' },
      );
      return box.result;
    },
  };
}

/** `search_query_cache` rows in the app database. */
export function sqliteQueryCache(db: Database): QueryCache {
  const where = (key: CacheKey) =>
    and(
      eq(searchQueryCache.provider, key.provider),
      eq(searchQueryCache.queryKey, key.queryKey),
      eq(searchQueryCache.country, key.country),
      eq(searchQueryCache.language, key.language),
    );
  return {
    get(key, now) {
      assertCacheKey(key);
      const row = db.orm.select().from(searchQueryCache).where(where(key)).get();
      if (row === undefined) return null;
      const fetchedAt = fromStored(row.fetchedAt);
      if (!isFresh(fetchedAt, now)) return null;
      return { hits: storedHits(row.results), engines: storedEngines(row.engines), fetchedAt };
    },
    put(key, answer) {
      assertCacheKey(key);
      const values = {
        results: answer.hits.map(({ url, title, snippet, engine }) => ({
          url,
          title,
          snippet,
          engine,
        })),
        engines: [...answer.engines],
        fetchedAt: toStored(Math.floor(answer.fetchedAt)),
      };
      db.orm
        .insert(searchQueryCache)
        .values({ ...key, ...values })
        .onConflictDoUpdate({
          target: [
            searchQueryCache.provider,
            searchQueryCache.queryKey,
            searchQueryCache.country,
            searchQueryCache.language,
          ],
          set: values,
        })
        .run();
    },
    purgeExpired(now) {
      const result = db.orm
        .delete(searchQueryCache)
        .where(lte(searchQueryCache.fetchedAt, toStored(Math.floor(now - SEARCH_CACHE_TTL_MS))))
        .run();
      return result.changes;
    },
  };
}

/**
 * Deletes the cache entries 24 hours old or older at `now`, for a scheduled job; returns how many.
 */
export function purgeSearchCache(db: Database, now: number): number {
  return sqliteQueryCache(db).purgeExpired(now);
}
