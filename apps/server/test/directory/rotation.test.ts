// P2-F3 through the watch's lookup itself: which hosts ten and 35 daily lookups ask. Scripted hosts,
// no network. The fingerprint, its record and the order of the rows are the product's own.
import { schema } from '@agentic-dasher/db';
import type { Fetcher, FetcherResult } from '@agentic-dasher/fetch';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createDirectoryDiscovery } from '../../src/directory/discover.ts';
import { CA, Clock, insertStore, TempDb } from '../sweep/harness.ts';

const DAY = 86_400_000;
let tmp: TempDb;
beforeEach(() => {
  tmp = new TempDb();
});
afterEach(() => tmp.dispose());

type Kind = 'shop' | 'none' | 'walled' | 'unclear';

/**
 * `shop` answers Shopify's search, `none` is no shop, `walled` meets every request with a wall and
 * `unclear` answers its home page only in part, so that its kind stays unknown.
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

function addRow(host: string, shop: 'yes' | 'unknown', okAt: string | null = null): void {
  const id = insertStore(tmp.db, { host, platform: 'unknown' });
  tmp.db.orm
    .update(schema.store)
    .set({ isShop: shop, lastOkAt: okAt })
    .where(eq(schema.store.id, id))
    .run();
}

/** One lookup a day; the hosts each one asked. A lookup that failed asked its hosts all the same. */
async function daily(days: number, kindOf: (host: string) => Kind): Promise<Set<string>[]> {
  const clock = new Clock();
  const { asked, fetcher } = scripted(kindOf);
  const discover = createDirectoryDiscovery({ db: tmp.db, fetcher, now: clock.now });
  const lookups: Set<string>[] = [];
  for (let day = 0; day < days; day++) {
    asked.length = 0;
    await discover({ name: 'Acme', market: CA, signal: new AbortController().signal }).catch(
      () => [],
    );
    lookups.push(new Set(asked));
    clock.advance(DAY);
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
