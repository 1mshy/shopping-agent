// A name watch pasted into the assembled app, looked up through the runtime's own fetcher (guard,
// robots respected, per-host pacing, the session drop) on a scripted network: the services are
// put together as src/index.ts puts them. Per store, S§5.2's order: the advertised UCP catalog,
// then platform search when UCP is unavailable, then the declared template when both are.
// No real network: every answer below is scripted, and the pacing waits run on fake timers.
import { schema } from '@agentic-dasher/db';
import type { WatchDetail } from '@agentic-dasher/shared';
import type { Context } from 'hono';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { type PageReply, scriptedNetwork } from '../../../../packages/fetch/test/page/net.ts';
import { createApp } from '../../src/app.ts';
import {
  type AppEnv,
  createAuthService,
  createLoginThrottle,
  sessionOf,
} from '../../src/auth/index.ts';
import { createDirectoryDiscovery } from '../../src/directory/discover.ts';
import { createChannelService, createNotifyRoutes } from '../../src/notify/index.ts';
import { createRuntime, type Runtime } from '../../src/runtime.ts';
import { createSearchRoutes } from '../../src/search/routes.ts';
import { createSecretBox } from '../../src/secrets/index.ts';
import { createSettingsService, userMarket } from '../../src/settings/index.ts';
import { createWatchRoutes, createWatchService } from '../../src/watches/index.ts';
import { CHEAP, call, PASSWORD, tokenOf } from '../auth/harness.ts';
import { insertStore, TempDb } from '../sweep/harness.ts';

const NAME = 'Acme Kettle K100';
const UCP_HOST = 'ucp.example.ca';
const PLATFORM_HOST = 'platform.example.ca';
const DECLARED_HOST = 'declared.example.ca';
const PROBE = '/search/suggest.json?q=a&resources%5Btype%5D=product&resources%5Blimit%5D=1';
const SEARCH = `/search/suggest.json?${new URLSearchParams({
  q: NAME,
  'resources[type]': 'product',
  'resources[limit]': '10',
})}`;
const TEMPLATE = '/find?name=Acme%20Kettle%20K100';
const FILLER =
  '<p>Kitchen equipment, small appliances and home essentials, shipped across Canada.</p>';

const json = (body: unknown, status = 200): PageReply => ({
  status,
  headers: [['content-type', 'application/json']],
  body: [JSON.stringify(body)],
});
const html = (body: string): PageReply => ({
  status: 200,
  headers: [['content-type', 'text/html; charset=utf-8']],
  body: [`<html><head>${body}</head><body>${FILLER}</body></html>`],
});
const rpc = (message: object) => json({ jsonrpc: '2.0', id: 1, ...message });
const products = (title: string, url: string) => ({
  resources: { results: { products: [{ title, handle: 'k100', url }] } },
});

/**
 * One Shopify storefront whose own /.well-known/ucp advertises the storefront catalog. As a real
 * Shopify store does, it names the binding under its myshopify.com host; Shopify documents the
 * same path on the store's domain, and only that is ever asked.
 */
function storefront(host: string, home: string, probe: PageReply, ucp: PageReply) {
  const origin = `https://${host}`;
  const shop = host.split('.')[0];
  return {
    [`${origin}/robots.txt`]: {
      status: 200,
      headers: [['content-type', 'text/plain']],
      body: ['User-agent: *\nAllow: /'],
    },
    [`${origin}/`]: html(`<meta name="generator" content="Shopify">${home}`),
    [origin + PROBE]: probe,
    [`${origin}/.well-known/ucp`]: json({
      ucp: {
        version: '2026-08-25',
        services: {
          'dev.ucp.shopping': [
            {
              version: '2026-08-25',
              transport: 'mcp',
              endpoint: `https://${shop}-store.myshopify.com/api/ucp/mcp`,
            },
            { version: '2026-08-25', transport: 'embedded' },
          ],
        },
        capabilities: {
          'dev.ucp.shopping.checkout': [{ version: '2026-08-25' }],
          'dev.ucp.shopping.catalog.search': [{ version: '2026-08-25' }],
        },
        payment_handlers: {},
      },
    }),
    [`${origin}/sitemap.xml`]: { status: 404 },
    [`${origin}/llms.txt`]: { status: 404 },
    [`${origin}/api/ucp/mcp`]: ucp,
  } satisfies Record<string, PageReply>;
}

const noProducts = json({ resources: { results: { products: [] } } });
const replies: Record<string, PageReply> = {
  // UCP answers: its result is the store's answer, and platform search is never asked.
  ...storefront(
    UCP_HOST,
    '',
    noProducts,
    rpc({
      result: {
        structuredContent: {
          products: [
            {
              title: NAME,
              url: `https://${UCP_HOST}/products/k100`,
              variants: [
                {
                  id: 'gid://shopify/ProductVariant/11',
                  sku: 'K100',
                  price: { amount: 4999, currency: 'CAD' },
                },
              ],
            },
          ],
        },
      },
    }),
  ),
  [`https://${UCP_HOST}${SEARCH}`]: json(products('Wrong route', '/products/not-asked')),
  // UCP has no search tool here: platform search answers.
  ...storefront(
    PLATFORM_HOST,
    '',
    noProducts,
    rpc({ error: { code: -32601, message: 'Method not found' } }),
  ),
  [`https://${PLATFORM_HOST}${SEARCH}`]: json(products(NAME, '/products/k100')),
  // No UCP endpoint, and predictive search refuses this buyer language (417): the template.
  ...storefront(
    DECLARED_HOST,
    '<script type="application/ld+json">{"@type":"WebSite","potentialAction":{"@type":"SearchAction","target":{"urlTemplate":"/find?name={search_term_string}"}}}</script>',
    { status: 417 },
    { status: 404 },
  ),
  [`https://${DECLARED_HOST}${TEMPLATE}`]: html(
    `</head><body><a href="/products/k100">${NAME}</a>`,
  ),
  'https://rdap.org/robots.txt': { status: 404 },
  'https://rdap.org/domain/example.ca': {
    status: 200,
    headers: [['content-type', 'application/rdap+json']],
    body: [
      JSON.stringify({
        objectClassName: 'domain',
        ldhName: 'example.ca',
        events: [{ eventAction: 'registration', eventDate: '2015-07-10T00:00:00Z' }],
      }),
    ],
  },
};

let tmp: TempDb;
let runtime: Runtime;
beforeEach(() => {
  tmp = new TempDb();
});
afterEach(async () => {
  vi.useRealTimers();
  await runtime?.stop();
  tmp.dispose();
});

it('looks a pasted name up UCP first, then platform search, then the declared template', async () => {
  const { db } = tmp;
  const now = () => Date.now();
  const net = scriptedNetwork({
    dns: {
      [UCP_HOST]: ['93.184.216.34'],
      [PLATFORM_HOST]: ['93.184.216.35'],
      [DECLARED_HOST]: ['93.184.216.36'],
      'rdap.org': ['93.184.216.37'],
    },
    replies,
  });
  const secrets = createSecretBox(new Uint8Array(32).fill(7));
  const settings = createSettingsService({
    db,
    secrets,
    env: {
      MARKET_COUNTRY: 'CA',
      MARKET_CURRENCY: 'CAD',
      MARKET_LANGUAGE: 'en',
      FETCH_ROBOTS: 'respect',
    },
  });
  // As src/index.ts: one runtime fetcher, and the directory discovery built on it.
  runtime = createRuntime({
    db,
    dataDir: tmp.dir,
    secrets,
    market: () => userMarket(settings),
    robotsMode: () => settings.get('fetch.robots'),
    now,
    network: net.network,
    scheduler: { probe: async () => true },
    onError: (error, context) => {
      throw new Error(`${context}: ${String(error)}`);
    },
  });
  let listingsDue = 0;
  const watches = createWatchService({
    db,
    now,
    market: () => userMarket(settings),
    discover: createDirectoryDiscovery({ db, now, fetcher: runtime.fetcher }),
    onListingsDue: () => {
      listingsDue++;
    },
  });
  const profileId = (c: Context) => sessionOf(c as Context<AppEnv>).profileId;
  const app = createApp({
    version: 'test',
    startedAt: now(),
    migrationLevel: 0,
    now,
    dbOk: () => db.ping(),
    rssBytes: () => 0,
    auth: createAuthService({ db, now, argon2: CHEAP, throttle: createLoginThrottle({ now }) }),
    settings,
    routes: {
      notify: createNotifyRoutes({
        channels: createChannelService({ db, secrets, now }),
        profileId,
      }),
      watches: createWatchRoutes({
        db,
        watches,
        refresh: () => ({ runId: 0, joined: false }),
        jobs: () => runtime.jobs(),
        now,
        profileId,
      }),
      search: createSearchRoutes({ db, search: runtime.search, now, profileId }),
    },
  });
  for (const host of [UCP_HOST, PLATFORM_HOST, DECLARED_HOST]) insertStore(db, { host });
  const token = tokenOf(await call(app, '/api/auth/setup', { body: { password: PASSWORD } }));

  // The route saves the watch, then runs its lookup before answering (S§2.9).
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const pending = Promise.resolve(
    call(app, '/api/watches', { body: { input: NAME }, cookie: token }),
  );
  let settled = false;
  pending.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  for (let step = 0; step < 240 && !settled; step++) await vi.advanceTimersByTimeAsync(500);
  const created = await pending;
  vi.useRealTimers();
  expect(created.status).toBe(201);
  const watchId = ((await created.json()) as { watch: { id: number } }).watch.id;
  expect(db.orm.select().from(schema.watch).get()).toMatchObject({
    lookupState: 'done',
    lookupError: null,
  });

  // Per host, in order: robots.txt and the fingerprint's probes, then the search routes it tried.
  const paths = (host: string) =>
    net.hops
      .map((h) => new URL(h.url))
      .filter((u) => u.hostname === host)
      .map((u) => u.pathname + u.search);
  const fingerprint = ['/robots.txt', '/', PROBE, '/.well-known/ucp', '/sitemap.xml', '/llms.txt'];
  expect(paths(UCP_HOST)).toEqual([...fingerprint, '/api/ucp/mcp']);
  expect(paths(PLATFORM_HOST)).toEqual([...fingerprint, '/api/ucp/mcp', SEARCH]);
  expect(paths(DECLARED_HOST)).toEqual([...fingerprint, '/api/ucp/mcp', TEMPLATE]);
  // The advertised myshopify.com host is never contacted, not even looked up.
  expect(net.lookups.filter((h) => h.endsWith('myshopify.com'))).toEqual([]);

  // Each catalog request was the fixed anonymous search with the user's market (S§2.3).
  const catalogHops = net.hops.filter((h) => new URL(h.url).pathname === '/api/ucp/mcp');
  for (const hop of catalogHops) {
    expect(hop.headers).toContainEqual(['content-type', 'application/json']);
    expect(hop.headers.some(([name]) => name === 'cookie')).toBe(false);
  }
  expect(net.contexts.flatMap((c) => (c.catalogSearch ? [c.catalogSearch] : []))).toEqual(
    Array.from({ length: 3 }, () => ({
      query: NAME,
      country: 'CA',
      currency: 'CAD',
      language: 'en',
    })),
  );

  const routes = Object.fromEntries(
    db.orm
      .select()
      .from(schema.store)
      .all()
      .map((s) => [s.host, s.searchRoute]),
  );
  expect(routes).toEqual({
    [UCP_HOST]: 'shopify_ucp',
    [PLATFORM_HOST]: 'shopify_suggest',
    [DECLARED_HOST]: 'search_action',
  });

  // The watch shows one lead per store. No price: only a direct read of a listing gives one.
  const detail = (await (
    await call(app, `/api/watches/${watchId}`, { cookie: token })
  ).json()) as WatchDetail;
  expect(detail.listings.map((l) => l.url).sort()).toEqual([
    `https://${DECLARED_HOST}/products/k100`,
    `https://${PLATFORM_HOST}/products/k100`,
    `https://${UCP_HOST}/products/k100?variant=11`,
  ]);
  for (const listing of detail.listings) expect(listing.price).toBeNull();
  expect(db.orm.select().from(schema.priceObservation).all()).toEqual([]);
  expect(listingsDue).toBeLessThanOrEqual(1);
});
