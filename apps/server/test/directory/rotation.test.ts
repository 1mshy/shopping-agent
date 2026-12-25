// P2-F3 through the watch's lookup itself: which hosts ten and 35 daily lookups ask. Scripted hosts,
// no network. The fingerprint, its record and the order of the rows are the product's own.
import { schema } from '@agentic-dasher/db';
import type { Fetcher, FetcherResult } from '@agentic-dasher/fetch';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createDirectoryDiscovery } from '../../src/directory/discover.ts';
import { createDirectorySearch } from '../../src/search/index.ts';
import { CA, Clock, insertStore, TempDb } from '../sweep/harness.ts';

const DAY = 86_400_000;
let tmp: TempDb;
beforeEach(() => {
  tmp = new TempDb();
});
afterEach(() => tmp.dispose());

type Kind = 'shop' | 'none' | 'walled' | 'unclear' | 'down' | 'declared' | 'declared-cut';

/**
 * `shop` answers Shopify's search, `none` is no shop, `walled` meets every request with a wall and
 * `unclear` answers its home page only in part, so that its kind stays unknown. `down` answers
 * nothing. `declared` declares its search on its home page and only its sitemap says that it is a
 * shop; for `declared-cut` that sitemap fails.
 */
function scripted(kindOf: (host: string) => Kind) {
  const asked: string[] = [];
  const fetcher: Fetcher = {
    get: async (request) => {
      const url = new URL(request.url);
      const answer = (outcome: FetcherResult['outcome'], status: number, text = '', type = '') => ({
        outcome,
        response: {
          status,
          finalUrl: request.url,
          headers: { 'content-type': type },
          setCookies: [],
          contentType: type,
          body: new TextEncoder().encode(text),
          text,
        },
        robots: null,
        closedUntil: null,
      });
      const { rung } = request;
      if (url.host === 'rdap.org') return answer({ kind: 'not_found', rung }, 404);
      asked.push(url.host);
      const kind = kindOf(url.host);
      if (kind === 'walled')
        return answer({ kind: 'wall', rung, vendor: null, mode: 'access_denied' }, 403);
      if (kind === 'down')
        return {
          outcome: { kind: 'network_error', rung, code: 'ECONNREFUSED' },
          response: null,
          robots: null,
          closedUntil: null,
        };
      if (kind === 'declared' || kind === 'declared-cut') {
        const { origin, pathname } = url;
        if (pathname === '/')
          return answer(
            { kind: 'ok', rung },
            200,
            `<html><head><script type="application/ld+json">{"@type":"WebSite","potentialAction":{"@type":"SearchAction","target":"${origin}/find?q={q}"}}</script></head><body><p>Welcome</p></body></html>`,
            'text/html',
          );
        if (pathname === '/find')
          return answer(
            { kind: 'ok', rung },
            200,
            '<html><body><a href="/product/x">X</a></body></html>',
            'text/html',
          );
        if (pathname === '/sitemap.xml')
          return kind === 'declared'
            ? answer(
                { kind: 'ok', rung },
                200,
                `<urlset><url><loc>${origin}/products/x</loc></url></urlset>`,
                'application/xml',
              )
            : answer({ kind: 'server_error', rung }, 503);
      }
      if (url.pathname === '/')
        return answer(
          { kind: 'ok', rung },
          200,
          '<html><body><p>Welcome</p></body></html>',
          kind === 'unclear' ? 'text/plain' : 'text/html',
        );
      if (kind === 'shop' && url.pathname === '/search/suggest.json')
        return answer(
          { kind: 'ok', rung },
          200,
          JSON.stringify({
            resources: { results: { products: [{ title: 'X', handle: 'x', url: '/products/x' }] } },
          }),
          'application/json',
        );
      return answer({ kind: 'not_found', rung }, 404);
    },
  };
  return { asked, fetcher };
}

/** `read`: what the sweep's first priced read of a shop leaves (sweep/check.ts). */
function addRow(
  host: string,
  shop: 'yes' | 'unknown',
  okAt: string | null = null,
  read = false,
): void {
  const id = insertStore(tmp.db, { host, platform: 'unknown' });
  tmp.db.orm
    .update(schema.store)
    .set({ isShop: shop, lastOkAt: okAt, ...(read && { fingerprint: { confirmedShop: true } }) })
    .where(eq(schema.store.id, id))
    .run();
}

/** A lookup a day, or `every` so long; the hosts each one asked, also where the lookup failed. */
async function daily(
  days: number,
  kindOf: (host: string) => Kind,
  begins: (day: number) => void = () => {},
  every = DAY,
): Promise<Set<string>[]> {
  const clock = new Clock();
  const { asked, fetcher } = scripted(kindOf);
  const discover = createDirectoryDiscovery({ db: tmp.db, fetcher, now: clock.now });
  const lookups: Set<string>[] = [];
  for (let day = 0; day < days; day++) {
    begins(day);
    asked.length = 0;
    await discover({ name: 'Acme', market: CA, signal: new AbortController().signal }).catch(
      () => [],
    );
    lookups.push(new Set(asked));
    clock.advance(every);
  }
  return lookups;
}

it('asks 15 new hosts at each lookup where none is a shop, and none twice', async () => {
  for (let i = 0; i < 160; i++) addRow(`h${i}.example${i}.ca`, 'unknown');
  const lookups = await daily(10, () => 'none');
  expect(lookups.map((l) => l.size)).toEqual(Array(10).fill(15));
  expect(new Set(lookups.flatMap((l) => [...l])).size).toBe(150);
});

it('asks no host without a route twice in 30 days, over 35 days', async () => {
  const kinds = ['none', 'walled', 'unclear', 'none', 'shop'] as const;
  const kindOf = (host: string): Kind => {
    const i = Number(/^h(\d+)\./.exec(host)?.[1]);
    // Few enough shops that the rotation is still going at the end.
    return i % 50 === 4 ? 'shop' : (kinds[i % 4] as Kind);
  };
  for (let i = 0; i < 560; i++) addRow(`h${i}.example${i}.ca`, 'unknown');
  const lookups = await daily(35, kindOf);
  const last = new Map<string, number>();
  let again = 0;
  const before = new Set<string>();
  for (const [day, hosts] of lookups.entries()) {
    expect(
      [...hosts].some((h) => !before.has(h)),
      `day ${day} asks a new host`,
    ).toBe(true);
    for (const host of hosts) {
      const at = last.get(host);
      if (at !== undefined && day - at < 30 && kindOf(host) !== 'shop') again += 1;
      last.set(host, day);
      before.add(host);
    }
  }
  expect(again).toBe(0);
});

it('counts the stores a lookup names among its 15, and asks them once', async () => {
  for (let i = 0; i < 30; i++) addRow(`h${i}.example${i}.ca`, 'unknown');
  const clock = new Clock();
  const { asked, fetcher } = scripted(() => 'none');
  const homes: string[] = [];
  const discover = createDirectoryDiscovery({
    db: tmp.db,
    now: clock.now,
    fetcher: {
      get: (request) => {
        if (new URL(request.url).pathname === '/') homes.push(new URL(request.url).host);
        return fetcher.get(request);
      },
    },
  });
  const named = ['h3.example3.ca', 'h20.example20.ca'];
  await discover({
    name: 'Acme',
    market: CA,
    signal: new AbortController().signal,
    preferStores: named.map((host) => ({ host, marketPrefix: '' })),
  });
  expect(homes.slice(0, 2)).toEqual(named);
  expect(new Set(asked).size).toBe(15);
  expect(homes).toHaveLength(15);
});

it('goes on finding a shop that a look for another market told to be one', async () => {
  addRow('x.example.ca', 'unknown');
  for (let i = 0; i < 90; i++) addRow(`h${i}.example${i}.ca`, 'unknown');
  const clock = new Clock();
  let sitemapFails = true;
  const { fetcher } = scripted((h) =>
    h !== 'x.example.ca' ? 'none' : sitemapFails ? 'declared-cut' : 'declared',
  );
  const { signal } = new AbortController();
  const FR = { ...CA, language: 'fr' } as const;
  const discover = createDirectoryDiscovery({ db: tmp.db, fetcher, now: clock.now });
  const french = async () =>
    (await discover({ name: 'Acme', market: FR, signal })).map((c) => c.storeHost);
  // This look leaves a record with the shop's search, and does not know it for a shop.
  await expect(french()).rejects.toThrow('Directory stores could not be read');
  sitemapFails = false;
  clock.advance(5 * 60_000);
  const fast = createDirectorySearch({ db: tmp.db, now: clock.now });
  const x = fast.stores(CA).find((r) => r.host === 'x.example.ca');
  if (x === undefined) throw new Error('the fast search has no such shop');
  await fast.search(x, 'Acme', CA, signal, clock.now() + 40_000, fetcher);
  for (let day = 0; day < 4; day++) {
    clock.advance(DAY);
    expect(await french(), `day ${day}`).toEqual(['x.example.ca']);
  }
});

it('finds a confirmed shop that was down at its first look, beside 14 that are walled', async () => {
  const at = Date.parse('2026-11-01');
  for (let i = 0; i < 14; i++)
    addRow(`w${i}.walled${i}.ca`, 'yes', new Date(at - i * 60_000).toISOString(), true);
  addRow('good.example.ca', 'yes', new Date(at - DAY).toISOString(), true);
  for (let i = 0; i < 60; i++) addRow(`h${i}.example${i}.ca`, 'unknown');
  const clock = new Clock();
  let down = true;
  const { fetcher } = scripted((h) =>
    h.startsWith('w') ? 'walled' : h !== 'good.example.ca' ? 'none' : down ? 'down' : 'shop',
  );
  const discover = createDirectoryDiscovery({ db: tmp.db, fetcher, now: clock.now });
  const found: boolean[] = [];
  for (let day = 0; day < 12; day++) {
    const got = await discover({
      name: 'Acme',
      market: CA,
      signal: new AbortController().signal,
    }).catch(() => []);
    found.push(got.some((c) => c.storeHost === 'good.example.ca'));
    down = false;
    clock.advance(DAY);
  }
  expect(found.indexOf(true)).toBeGreaterThan(0);
  expect(found.indexOf(true)).toBeLessThanOrEqual(3);
  expect(found.slice(found.indexOf(true))).not.toContain(false);
});

it('finds a confirmed shop that was down at its first look, beside 14 that keep their places', async () => {
  const at = Date.parse('2026-11-01');
  for (let i = 0; i < 14; i++)
    addRow(`s${i}.shop${i}.ca`, 'yes', new Date(at - i * 60_000).toISOString(), true);
  addRow('good.example.ca', 'yes', new Date(at - DAY).toISOString(), true);
  for (let i = 0; i < 60; i++) addRow(`h${i}.example${i}.ca`, 'unknown');
  let day = 0;
  const kindOf = (h: string): Kind =>
    h.startsWith('h') ? 'none' : h === 'good.example.ca' && day === 0 ? 'down' : 'shop';
  const lookups = await daily(12, kindOf, (d) => {
    day = d;
  });
  const asked = lookups.map((l) => l.has('good.example.ca'));
  // Its first look, then a new host each day until its turn; found then, it keeps its place.
  expect(asked).toEqual([true, ...Array(6).fill(false), ...Array(5).fill(true)]);
  for (const [d, hosts] of lookups.entries())
    expect([...hosts].filter((h) => h.startsWith('h')).length, `day ${d}`).toBe(
      d >= 1 && d <= 6 ? 1 : 0,
    );
});

it('goes on to new hosts beside 14 shops and a walled one, also where lookups are 10 days apart', async () => {
  for (let i = 0; i < 14; i++) addRow(`s${i}.shop${i}.ca`, 'yes', '2026-11-01T00:00:00.000Z', true);
  addRow('w.walled.ca', 'yes', '2026-10-31T00:00:00.000Z', true);
  for (let i = 0; i < 30; i++) addRow(`h${i}.example${i}.ca`, 'unknown');
  const kindOf = (h: string): Kind => (h[0] === 'h' ? 'none' : h[0] === 'w' ? 'walled' : 'shop');
  const lookups = await daily(8, kindOf, undefined, 10 * DAY);
  expect(lookups.map((l) => [...l].find((h) => !h.startsWith('s')))).toEqual(
    [0, 1, 2, 3].flatMap((i) => ['w.walled.ca', `h${i}.example${i}.ca`]),
  );
});

it('asks the shops it knows before any new host', async () => {
  for (let i = 0; i < 20; i++) addRow(`h${i}.example${i}.ca`, 'unknown');
  const known = Array.from({ length: 4 }, (_, i) => `k${i}.known${i}.ca`);
  for (const host of known) addRow(host, 'yes');
  const { asked, fetcher } = scripted((h) => (h.startsWith('k') ? 'shop' : 'none'));
  const discover = createDirectoryDiscovery({ db: tmp.db, fetcher, now: new Clock().now });
  await discover({ name: 'Acme', market: CA, signal: new AbortController().signal });
  expect([...new Set(asked)].slice(0, 5)).toEqual([...known, 'h0.example0.ca']);
});

it('goes on to new hosts though 20 confirmed shops can never be looked at', async () => {
  for (let i = 0; i < 20; i++)
    addRow(`w${i}.walled${i}.ca`, 'yes', new Date(Date.parse('2026-11-01') + i).toISOString());
  for (let i = 0; i < 30; i++) addRow(`h${i}.example${i}.ca`, 'unknown');
  const lookups = await daily(10, (h) => (h.startsWith('w') ? 'walled' : 'none'));
  const seen = new Set<string>();
  // The first two lookups look at the 20 shops, which were never asked either.
  for (const [day, hosts] of lookups.entries()) {
    expect(
      [...hosts].some((h) => !seen.has(h)),
      `day ${day}`,
    ).toBe(true);
    for (const h of hosts) seen.add(h);
  }
});
