// The 24-hour query cache (S§5.3; migration 0010 `search_query_cache`), in memory and on SQLite.
import { schema } from '@agentic-dasher/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type CacheKey,
  memoryQueryCache,
  purgeSearchCache,
  type QueryCache,
  SEARCH_CACHE_TTL_MS,
  sqliteQueryCache,
} from '../../src/index.ts';
import { cacheQueryKey } from '../../src/search/cache.ts';
import { MAX_QUERY_CHARS } from '../../src/search/normalise.ts';
import { T0, type TempDatabase, tempDatabase } from './helpers.ts';

const KEY: CacheKey = {
  provider: 'searxng',
  queryKey: 'pi 5 8gb',
  country: 'CA',
  language: 'en-CA',
};
const HITS = [
  { url: 'https://shop.example/p/pi-5', title: 'Pi 5', snippet: 'In stock', engine: 'brave' },
];

describe('cacheQueryKey', () => {
  const NEW = ['duckduckgo', 'yahoo', 'bing'];

  it('differs by the engines configured and not by their order', () => {
    const key = cacheQueryKey('pi 5', 'searxng', NEW);
    expect(key).not.toBe(cacheQueryKey('pi 5', 'searxng', ['duckduckgo', 'brave']));
    expect(key).not.toBe(cacheQueryKey('pi 5', 'searxng', ['duckduckgo', 'yahoo']));
    expect(key).toBe(cacheQueryKey('pi 5', 'searxng', ['bing', 'duckduckgo', 'yahoo']));
    expect(NEW).toEqual(['duckduckgo', 'yahoo', 'bing']);
  });

  it('keeps the query readable, on a line no normalised query can hold', () => {
    expect(cacheQueryKey('pi 5', 'searxng', NEW)).toMatch(/^pi 5\n[0-9a-f]{16}$/);
  });

  it('is the query alone for a provider that is its own one engine', () => {
    expect(cacheQueryKey('pi 5', 'tavily', ['tavily'])).toBe('pi 5');
    expect(cacheQueryKey('pi 5', 'searxng', ['duckduckgo'])).not.toBe('pi 5');
    expect(cacheQueryKey('pi 5', 'tavily', ['tavily', 'exa'])).not.toBe('pi 5');
  });
});

function contract(name: string, make: () => QueryCache): void {
  describe(name, () => {
    it('answers within 24 hours and not from the 24th hour on', () => {
      const cache = make();
      expect(cache.get(KEY, T0)).toBeNull();
      cache.put(KEY, { hits: HITS, engines: ['brave'], fetchedAt: T0 });
      expect(cache.get(KEY, T0 + SEARCH_CACHE_TTL_MS - 1)).toEqual({
        hits: HITS,
        engines: ['brave'],
        fetchedAt: T0,
      });
      expect(cache.get(KEY, T0 + SEARCH_CACHE_TTL_MS)).toBeNull();
    });

    it('keys by provider, normalised query, country and language', () => {
      const cache = make();
      cache.put(KEY, { hits: HITS, engines: ['brave'], fetchedAt: T0 });
      expect(cache.get({ ...KEY, provider: 'tavily' }, T0)).toBeNull();
      expect(cache.get({ ...KEY, queryKey: 'pi 5' }, T0)).toBeNull();
      expect(cache.get({ ...KEY, country: 'US' }, T0)).toBeNull();
      expect(cache.get({ ...KEY, language: 'fr-CA' }, T0)).toBeNull();
    });

    it('replaces an entry with a newer answer', () => {
      const cache = make();
      cache.put(KEY, { hits: HITS, engines: ['brave'], fetchedAt: T0 });
      cache.put(KEY, { hits: [], engines: ['duckduckgo'], fetchedAt: T0 + 60_000 });
      expect(cache.get(KEY, T0 + 60_000)).toEqual({
        hits: [],
        engines: ['duckduckgo'],
        fetchedAt: T0 + 60_000,
      });
    });

    it('purges entries past their 24 hours and keeps the others', () => {
      const cache = make();
      cache.put(KEY, { hits: HITS, engines: ['brave'], fetchedAt: T0 });
      cache.put(
        { ...KEY, queryKey: 'later' },
        { hits: HITS, engines: ['brave'], fetchedAt: T0 + 1_000 },
      );
      expect(cache.purgeExpired(T0 + SEARCH_CACHE_TTL_MS)).toBe(1);
      expect(cache.get({ ...KEY, queryKey: 'later' }, T0 + SEARCH_CACHE_TTL_MS)).not.toBeNull();
      expect(cache.purgeExpired(T0 + SEARCH_CACHE_TTL_MS + 1_000)).toBe(1);
      expect(cache.purgeExpired(T0 + SEARCH_CACHE_TTL_MS + 1_000)).toBe(0);
    });

    it('refuses a Shopify Catalog provider: nothing from the Catalog is stored here', () => {
      const cache = make();
      for (const provider of [
        'catalog',
        'catalog-ucp',
        'shopify',
        'shopify_catalog',
        // Anything that is not a provider id at all, a disguised Catalog among them.
        ' catalog',
        '​catalog',
        'ｃatalog',
        'Catalog',
        'searxng ',
        '',
        'x'.repeat(49),
      ]) {
        const key = { ...KEY, provider };
        expect(
          () => cache.put(key, { hits: HITS, engines: ['x'], fetchedAt: T0 }),
          provider,
        ).toThrow(RangeError);
        expect(() => cache.get(key, T0), provider).toThrow(RangeError);
      }
    });

    it('does not use an entry stamped after now (a clock that went back)', () => {
      const cache = make();
      cache.put(KEY, { hits: HITS, engines: ['brave'], fetchedAt: T0 + 60_000 });
      expect(cache.get(KEY, T0)).toBeNull();
    });
  });
}

contract('memoryQueryCache', () => memoryQueryCache());

let temp: TempDatabase;
beforeEach(() => {
  temp = tempDatabase();
});
afterEach(() => {
  temp.dispose();
});

contract('sqliteQueryCache', () => sqliteQueryCache(temp.open()));

describe('sqliteQueryCache on the table', () => {
  it('writes the row the migration describes', () => {
    const db = temp.open();
    sqliteQueryCache(db).put(KEY, { hits: HITS, engines: ['brave'], fetchedAt: T0 });
    expect(db.orm.select().from(schema.searchQueryCache).all()).toEqual([
      {
        id: 1,
        provider: 'searxng',
        queryKey: 'pi 5 8gb',
        country: 'CA',
        language: 'en-CA',
        results: HITS,
        engines: ['brave'],
        fetchedAt: '2026-12-07T09:00:00.000Z',
      },
    ]);
  });

  it('holds the longest query with its engine list', () => {
    const cache = sqliteQueryCache(temp.open());
    // Outside the BMP: SQLite counts characters, JavaScript two units each.
    const query = '😀'.repeat(MAX_QUERY_CHARS);
    const key = { ...KEY, queryKey: cacheQueryKey(query, 'searxng', ['duckduckgo', 'yahoo']) };
    cache.put(key, { hits: HITS, engines: ['yahoo'], fetchedAt: T0 });
    expect(cache.get(key, T0)?.engines).toEqual(['yahoo']);
  });

  it('drops a stored hit that is not the shape it wrote, and the job purge works on the file', () => {
    const db = temp.open();
    db.exec(
      `INSERT INTO search_query_cache (provider, query_key, country, language, results_json, engines_json, fetched_at)
       VALUES ('searxng', 'pi 5 8gb', 'CA', 'en-CA', '[{"url":"https://a.example/p"},{"url":"https://b.example/p","title":"B","snippet":"","engine":"brave"}]', '["brave"]', '2026-12-07T09:00:00.000Z')`,
    );
    expect(sqliteQueryCache(db).get(KEY, T0)?.hits).toEqual([
      { url: 'https://b.example/p', title: 'B', snippet: '', engine: 'brave' },
    ]);
    expect(purgeSearchCache(db, T0 + SEARCH_CACHE_TTL_MS)).toBe(1);
    expect(db.orm.select().from(schema.searchQueryCache).all()).toEqual([]);
  });
});
