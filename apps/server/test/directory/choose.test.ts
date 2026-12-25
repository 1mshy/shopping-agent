// P2-F3: which rows a watch's lookup asks, and in which order (src/directory/choose.ts). Known shops
// with a route keep their places, hosts never asked get what is left, known shops without a route
// come last. The fast search's list is not touched, which the last test holds.
import { schema } from '@agentic-dasher/db';
import type { ReaderContext, StoreFingerprint } from '@agentic-dasher/sources';
import { and, asc, desc, eq, isNull, ne, notInArray, or } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chooseStores, hasSearchRoute } from '../../src/directory/choose.ts';
import { searchStoreRoutes } from '../../src/directory/discover.ts';
import { createDirectorySearch } from '../../src/search/index.ts';
import { CA, insertStore, T0, TempDb } from '../sweep/harness.ts';

const DAY = 86_400_000;
const s = schema.store;
type Row = typeof s.$inferSelect;
type Probes = StoreFingerprint['probes'];

let tmp: TempDb;
beforeEach(() => {
  tmp = new TempDb();
});
afterEach(() => tmp.dispose());

const ENDED: Probes = [
  { probe: 'home', outcome: 'ok' },
  { probe: 'platform', outcome: 'not_found' },
];
/** robots.txt refused one path: the record lasts 24 hours, and the look did end. */
const REFUSED: Probes = [
  { probe: 'home', outcome: 'ok' },
  { probe: 'platform', outcome: 'refused_by_policy', reason: 'robots' },
];
const WALLED: Probes = [{ probe: 'home', outcome: 'wall' }];

function evidenceOf(change: Partial<StoreFingerprint> = {}): StoreFingerprint {
  return {
    market: CA,
    platform: 'unknown',
    platformEvidence: null,
    magentoGeneration: null,
    predictiveSearch: null,
    productMarkup: true,
    storefrontTrust: null,
    productSitemap: null,
    llmsTxt: null,
    ucpCatalogEndpoint: null,
    searchAction: null,
    openSearchTemplate: null,
    wireRequests: 2,
    probes: ENDED,
    ...change,
  };
}

interface Look {
  readonly daysAgo?: number;
  readonly route?: boolean;
  readonly probes?: Probes;
  readonly class?: 'yes' | 'no' | 'unknown';
  readonly confirmed?: boolean;
  readonly language?: 'en' | 'fr';
}

/** One row; without `look` it was never asked. Returns its id. */
function add(
  host: string,
  options: {
    shop?: 'yes' | 'no' | 'unknown';
    country?: string | null;
    okDaysAgo?: number;
    searchRoute?: 'shopify_suggest';
    trustTier?: 'known' | 'blocked';
    look?: Look;
  } = {},
): number {
  const id = insertStore(tmp.db, {
    host,
    platform: 'unknown',
    trustTier: options.trustTier ?? 'known',
  });
  const { look } = options;
  // Whole milliseconds: a record with any other time does not parse, and counts as no look at all.
  const at = Math.floor(T0 - (look?.daysAgo ?? 1) * DAY);
  const language = look?.language ?? 'en';
  tmp.db.orm
    .update(s)
    .set({
      isShop: options.shop ?? 'unknown',
      country: options.country === undefined ? 'CA' : options.country,
      searchRoute: options.searchRoute ?? null,
      lastOkAt:
        options.okDaysAgo === undefined
          ? null
          : new Date(T0 - options.okDaysAgo * DAY).toISOString(),
      ...(look && {
        fingerprintedAt: new Date(at).toISOString(),
        fingerprint: {
          confirmedShop: look.confirmed ?? false,
          [JSON.stringify([`https://${host}`, '', 'CA', 'CAD', language])]: {
            version: 1,
            at,
            classification: look.class ?? 'yes',
            evidence: evidenceOf({
              market: { ...CA, language },
              probes: look.probes ?? ENDED,
              searchAction: look.route ? `https://${host}/find?q={q}` : null,
            }),
          },
        },
      }),
    })
    .where(eq(s.id, id))
    .run();
  return id;
}

const choose = (limit = 15, exclude: number[] = []): Row[] =>
  chooseStores({ db: tmp.db, now: T0, market: CA, limit, exclude });
const hosts = (rows: readonly Row[]) => rows.map((r) => r.host);
const many = (n: number, prefix: string, options?: Parameters<typeof add>[1]) =>
  Array.from({ length: n }, (_, i) => {
    add(`${prefix}${i}.example.ca`, options);
    return `${prefix}${i}.example.ca`;
  });

/** The order main had for the lookup, and has for the fast search. */
function todays(limit: number, exclude: number[] = []): Row[] {
  return tmp.db.orm
    .select()
    .from(s)
    .where(
      and(
        ne(s.trustTier, 'blocked'),
        or(eq(s.country, 'CA'), isNull(s.country)),
        exclude.length > 0 ? notInArray(s.id, exclude) : undefined,
      ),
    )
    .orderBy(desc(eq(s.country, 'CA')), desc(eq(s.isShop, 'yes')), desc(s.lastOkAt), asc(s.id))
    .limit(limit)
    .all();
}

describe('the rows a lookup asks', () => {
  it('gives the places known shops leave to hosts never asked, and none to a host asked before', () => {
    const asked = many(20, 'asked', { shop: 'no', look: { class: 'no' } });
    const shops = many(3, 'shop', { shop: 'yes', look: { route: true } });
    const fresh = many(20, 'fresh');
    expect(hosts(choose())).toEqual([...shops, ...fresh.slice(0, 12)]);
    expect(hosts(todays(15))).toEqual([...shops, ...asked.slice(0, 12)]);
  });

  it('looks for no new host once 15 shops with a route are known', () => {
    many(5, 'fresh');
    const shops = many(15, 'shop', { shop: 'yes', look: { route: true } });
    expect(hosts(choose())).toEqual(shops);
  });

  it('keeps a known shop without a country ahead of rows of the country not asked yet', () => {
    // Way 2 dropped the last one here (ruling, line i).
    const shops = many(12, 'shop', { shop: 'yes', look: { route: true } });
    const fresh = many(3, 'fresh');
    add('elsewhere.example.ca', {
      shop: 'yes',
      country: null,
      okDaysAgo: 1,
      look: { route: true, confirmed: true },
    });
    expect(hosts(choose())).toEqual([...shops, 'elsewhere.example.ca', ...fresh.slice(0, 2)]);
  });

  it('puts known shops without a route behind hosts never asked, and still takes them for places left', () => {
    const bare = many(4, 'bare', { shop: 'yes', okDaysAgo: 1, look: { confirmed: true } });
    const fresh = many(3, 'fresh');
    expect(hosts(choose(5))).toEqual([...fresh, ...bare.slice(0, 2)]);
    // Among the rows for places left, a shop still comes before a host that is none.
    const none = many(2, 'none', { shop: 'no', look: { class: 'no', daysAgo: 20 } });
    expect(hosts(choose(9))).toEqual([...fresh, ...bare, ...none]);
  });

  it.each<[string, Probes, 'yes' | 'unknown', boolean]>([
    ['whose record robots.txt cut to a day', REFUSED, 'yes', true],
    ['that a wall stopped, no read having confirmed it', WALLED, 'yes', false],
    ['whose kind could not be told', ENDED, 'unknown', false],
  ])(
    'does not ask a host without a route again for 30 days: one %s',
    (_, probes, kind, confirmed) => {
      const looked = (daysAgo: number): Look => ({ daysAgo, probes, class: kind, confirmed });
      many(15, 'recent', { shop: kind, look: looked(29) });
      const fresh = many(2, 'fresh');
      expect(hosts(choose(2))).toEqual(fresh);
      const old = many(1, 'old', { shop: kind, look: looked(31) });
      expect(hosts(choose(3)).sort()).toEqual([...fresh, ...old].sort());
    },
  );

  it('looks again at confirmed shops whose look was cut, but leaves one place to a new host', () => {
    const cut = many(15, 'cut', {
      shop: 'yes',
      okDaysAgo: 1,
      look: { probes: WALLED, confirmed: true },
    });
    expect(hosts(choose())).toEqual(cut);
    add('blocked.example.ca', { trustTier: 'blocked' });
    add('abroad.example.com', { country: 'US' });
    expect(hosts(choose())).toEqual(cut);
    // Asked before, however long ago: not a new host.
    many(2, 'long-ago', { shop: 'no', look: { class: 'no', daysAgo: 40 } });
    expect(hosts(choose())).toEqual(cut);
    const fresh = many(3, 'fresh');
    expect(hosts(choose())).toEqual([...cut.slice(0, 14), fresh[0]]);
  });

  it('takes the shops that share that one place by turns, the one looked at longest ago first', () => {
    const cut = [3, 1, 2].map((daysAgo) => {
      const id = add(`cut${daysAgo}.example.ca`, {
        shop: 'yes',
        look: { probes: WALLED, confirmed: true, daysAgo },
      });
      // A look for another market since then is not one for this market.
      tmp.db.orm
        .update(s)
        .set({ fingerprintedAt: new Date(T0 - (4 - daysAgo) * 3_600_000).toISOString() })
        .where(eq(s.id, id))
        .run();
      return `cut${daysAgo}.example.ca`;
    });
    const fresh = many(1, 'fresh');
    expect(hosts(choose(3))).toEqual([cut[0], cut[2], fresh[0]]);
  });

  it('gives a single place left to such a shop and to a host never asked by turns, 7 days apart', () => {
    const shops = many(14, 'shop', { shop: 'yes', okDaysAgo: 1, look: { route: true } });
    const cut = (daysAgo: number) =>
      add(`cut${daysAgo}.example.ca`, {
        shop: 'yes',
        look: { probes: WALLED, confirmed: true, daysAgo },
      });
    const recent = cut(6);
    cut(7);
    cut(9);
    const [fresh] = many(2, 'fresh');
    many(1, 'before', { look: { class: 'no', daysAgo: 8 } });
    // Looked at since the last of them was: it proved to be a shop without a route.
    const since = add('since.example.ca', { shop: 'yes', look: { daysAgo: 5 } });
    expect(hosts(choose())).toEqual([...shops, fresh]);
    const drop = (id: number) => tmp.db.orm.delete(s).where(eq(s.id, id)).run();
    drop(recent);
    // Now none of them was looked at for 7 days.
    expect(hosts(choose())).toEqual([...shops, 'cut9.example.ca']);
    // With a second place both are served at every lookup.
    expect(hosts(choose(16))).toEqual([...shops, 'cut9.example.ca', fresh]);
    // No other host was looked at since the last of them was.
    drop(since);
    expect(hosts(choose())).toEqual([...shops, fresh]);
  });

  it('keeps the place of a shop its row knows, whatever its last look took it for', () => {
    many(3, 'fresh');
    const rows = [true, false].flatMap((confirmed) =>
      (['no', 'unknown'] as const).map((kind) => {
        const host = `${kind}-${confirmed}.example.ca`;
        add(host, { shop: 'yes', look: { class: kind, route: true, confirmed } });
        return host;
      }),
    );
    expect(hosts(choose(4))).toEqual(rows);
  });

  it('never takes that one place from a shop with a route, or one not looked at yet', () => {
    const shops = many(14, 'shop', { shop: 'yes', okDaysAgo: 2, look: { route: true } });
    add('new-to-us.example.ca', { shop: 'yes' });
    many(3, 'fresh');
    expect(hosts(choose())).toEqual([...shops, 'new-to-us.example.ca']);
  });

  it('keeps the place of a shop a read confirmed before any look at it', () => {
    many(3, 'fresh');
    const id = add('read.example.ca', { shop: 'yes', country: null, okDaysAgo: 1 });
    // What the sweep's first priced read leaves (sweep/check.ts).
    tmp.db.orm
      .update(s)
      .set({ fingerprint: { confirmedShop: true } })
      .where(eq(s.id, id))
      .run();
    expect(hosts(choose(1))).toEqual(['read.example.ca']);
  });

  it('keeps the place of a shop whose route is known from a record that has run out', () => {
    many(20, 'fresh');
    add('old-record.example.ca', { shop: 'yes', look: { route: true, daysAgo: 45 } });
    // It answered a search before; its last look met a wall, and that look overwrote the record.
    add('outage.example.ca', {
      shop: 'unknown',
      searchRoute: 'shopify_suggest',
      look: { probes: WALLED, class: 'unknown' },
    });
    // It answered before too, and its last look ended without finding a route.
    add('closed.example.ca', {
      shop: 'no',
      searchRoute: 'shopify_suggest',
      look: { class: 'no' },
    });
    expect(hosts(choose(4))).toEqual([
      'old-record.example.ca',
      'outage.example.ca',
      'fresh0.example.ca',
      'fresh1.example.ca',
    ]);
  });

  it('asks a host never asked before one asked long ago, whatever their countries', () => {
    many(15, 'long-ago', { shop: 'no', look: { class: 'no', daysAgo: 40 } });
    add('never.example.com', { country: null });
    expect(hosts(choose())[0]).toBe('never.example.com');
  });

  it('reads the record of the market asked for', () => {
    // A look for another market since then said that it is no shop there.
    add('here.example.ca', { shop: 'no', look: { route: true } });
    expect(hosts(choose(1))).toEqual(['here.example.ca']);
    many(1, 'before');
    expect(hosts(choose(1))).toEqual(['here.example.ca']);
    tmp.db.orm.delete(s).run();
    add('french.example.ca', { shop: 'yes', look: { route: false, language: 'fr' } });
    const fresh = many(3, 'fresh');
    // Never looked at in English, so nothing is known against it.
    expect(hosts(choose(2))).toEqual(['french.example.ca', fresh[0]]);
  });

  it('leaves out the rows named, blocked ones and other countries', () => {
    const named = add('named.example.ca', { shop: 'yes', look: { route: true } });
    add('blocked.example.ca', { shop: 'yes', trustTier: 'blocked', look: { route: true } });
    add('abroad.example.com', { shop: 'yes', country: 'US', look: { route: true } });
    const fresh = many(2, 'fresh');
    expect(hosts(choose(14, [named]))).toEqual(fresh);
    expect(choose(0)).toEqual([]);
  });
});

/** mulberry32: the same directories at every run. */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('over generated directories', () => {
  const rnd = random(20261225);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;

  it('leaves out no known shop with a route that the old list held, and leaves the fast search its list', () => {
    let held = 0;
    for (let k = 0; k < 60; k++) {
      tmp.db.orm.delete(s).run();
      const routed = new Set<string>();
      const fresh = new Set<string>();
      const n = Math.floor(rnd() * 45);
      const shops = rnd();
      for (let i = 0; i < n; i++) {
        const host = `d${k}-${i}.example.ca`;
        const shop = rnd() < shops ? 'yes' : pick(['no', 'unknown'] as const);
        const route = rnd() < 0.5;
        const looked = rnd() < 0.7;
        // Another market's look can say otherwise than this market's record.
        const kind = rnd() < 0.8 ? shop : pick(['yes', 'no', 'unknown'] as const);
        add(host, {
          shop,
          country: pick(['CA', 'CA', null]),
          ...(rnd() < 0.5 && { okDaysAgo: rnd() * 40 }),
          ...(looked && {
            look: {
              route,
              class: kind,
              daysAgo: rnd() * 40,
              probes: pick([ENDED, REFUSED, WALLED]),
              confirmed: shop === 'yes' && rnd() < 0.5,
            },
          }),
        });
        if (looked ? route && (shop === 'yes' || kind === 'yes') : shop === 'yes') routed.add(host);
        if (!looked) fresh.add(host);
      }
      const old = hosts(todays(15));
      const now = hosts(choose());
      for (const host of old.filter((h) => routed.has(h))) {
        held += 1;
        expect(now, `directory ${k}`).toContain(host);
      }
      expect(now).toHaveLength(Math.min(15, n));
      expect(new Set(now).size).toBe(now.length);
      // With 14 of them the one place left can be the turn of a shop whose look was cut.
      if (routed.size < 14 && fresh.size > 0)
        expect(
          now.some((h) => fresh.has(h)),
          `directory ${k}`,
        ).toBe(true);
      const fast = createDirectorySearch({ db: tmp.db, now: () => T0 }).stores(CA);
      expect(fast.map((r) => r.host)).toEqual(old);
    }
    expect(held).toBeGreaterThan(100);
  });

  it('gives the old list, row for row, where every row is a shop with a route or not looked at', () => {
    for (let k = 0; k < 40; k++) {
      tmp.db.orm.delete(s).run();
      const n = Math.floor(rnd() * 40);
      for (let i = 0; i < n; i++)
        add(`e${k}-${i}.example.ca`, {
          shop: 'yes',
          country: pick(['CA', null]),
          ...(rnd() < 0.6 && { okDaysAgo: rnd() * 40 }),
          ...(rnd() < 0.7 && { look: { route: true, daysAgo: rnd() * 40 } }),
        });
      expect(choose().map((r) => r.id)).toEqual(todays(15).map((r) => r.id));
    }
  });
});

it('calls a route what a store’s search would in fact ask', async () => {
  const cases: Partial<StoreFingerprint>[] = [
    {},
    { ucpCatalogEndpoint: 'https://www.shop.example/api/ucp/mcp' },
    { searchAction: 'https://www.shop.example/find?q={q}' },
    { openSearchTemplate: 'https://www.shop.example/os?q={searchTerms}' },
    { platform: 'woo' },
    { platform: 'wix' },
    ...[true, false, null].map((predictiveSearch) => ({
      platform: 'shopify' as const,
      predictiveSearch,
    })),
    ...([1, 2, null] as const).map((magentoGeneration) => ({
      platform: 'magento' as const,
      magentoGeneration,
    })),
  ];
  for (const host of ['www.shop.example', 'www.amazon.ca', 'www.bestbuy.ca'])
    for (const change of cases) {
      const evidence = evidenceOf(
        JSON.parse(JSON.stringify(change).replaceAll('www.shop.example', host)),
      );
      let asked = 0;
      const context: ReaderContext = {
        now: () => T0,
        get: async () => {
          asked += 1;
          return { outcome: { kind: 'not_found', rung: 'api' }, response: null };
        },
      };
      const origin = `https://${host}`;
      await searchStoreRoutes(
        { origin, marketPrefix: '', query: 'x', market: CA },
        evidence,
        context,
      );
      expect(hasSearchRoute(origin, CA, evidence), `${host} ${JSON.stringify(change)}`).toBe(
        asked > 0,
      );
    }
});
