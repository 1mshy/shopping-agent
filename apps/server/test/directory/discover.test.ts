import { schema } from '@agentic-dasher/db';
import {
  CookieJars,
  classifyResponse,
  createFetcher,
  memoryPacingStore,
  memoryPlaybookStore,
  type ReaderGetRequest,
} from '@agentic-dasher/fetch';
import type { ReaderContext, StoreFingerprint } from '@agentic-dasher/sources';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type PageReply, scriptedNetwork } from '../../../../packages/fetch/test/page/net.ts';
import { fakeContext, type Reply } from '../../../../packages/sources/test/platform/fake.ts';
import { createDirectoryDiscovery, searchStoreRoutes } from '../../src/directory/discover.ts';
import { CA, Clock, insertStore, TempDb } from '../sweep/harness.ts';

let tmp: TempDb;
beforeEach(() => {
  tmp = new TempDb();
});
afterEach(() => tmp.dispose());

it('searches an eligible shop through the guarded directory and preserves a wall as a failed lookup', async () => {
  const origin = 'https://watch.example.ca';
  const clock = new Clock();
  insertStore(tmp.db, { host: 'watch.example.ca' });
  insertStore(tmp.db, { host: 'blocked.example.ca', trustTier: 'blocked' });
  const reply = (body: string, mime = 'application/json'): PageReply => ({
    status: 200,
    headers: [['content-type', mime]],
    body: [body],
  });
  const search = (q: string, limit: number) =>
    origin +
    '/search/suggest.json?' +
    new URLSearchParams({ q, 'resources[type]': 'product', 'resources[limit]': String(limit) });
  const name = 'Acme ZX100';
  const product = { title: name, handle: 'zx100', url: '/products/zx100', price: '1.00' };
  const response = reply(JSON.stringify({ resources: { results: { products: [product] } } }));
  const replies: Record<string, PageReply> = {
    [origin + '/']: reply(
      '<html><body><p>Welcome to our catalog of quality products. Browse accessories, apparel and hundreds of other great products.</p></body></html>',
      'text/html',
    ),
    [search('a', 1)]: response,
    [search(name, 10)]: response,
  };
  for (const path of ['/.well-known/ucp', '/sitemap.xml', '/llms.txt'])
    replies[origin + path] = { status: 404 };
  replies['https://rdap.org/robots.txt'] = { status: 404 };
  replies['https://rdap.org/domain/example.ca'] = reply(
    JSON.stringify({
      objectClassName: 'domain',
      ldhName: 'example.ca',
      events: [{ eventAction: 'registration', eventDate: '2015-07-10T00:00:00Z' }],
    }),
    'application/rdap+json',
  );
  const net = scriptedNetwork({
    dns: { 'watch.example.ca': ['93.184.216.34'], 'rdap.org': ['93.184.216.35'] },
    replies,
  });
  const fetcher = createFetcher({
    network: net.network,
    classify: classifyResponse,
    jars: new CookieJars(),
    pacing: memoryPacingStore(),
    playbook: memoryPlaybookStore(),
    robotsMode: () => 'respect',
    now: clock.now,
    random: () => 0.5,
    sleep: async (ms) => clock.advance(ms),
  });
  replies[origin + '/robots.txt'] = { status: 404 };
  const discover = createDirectoryDiscovery({ db: tmp.db, fetcher, now: clock.now });
  const request = { name, market: CA, signal: new AbortController().signal };
  const found = await discover(request);
  expect(found).toHaveLength(1);
  expect(found[0]).toMatchObject({ url: origin + '/products/zx100', title: name });
  expect(found[0]).not.toHaveProperty('price');
  expect(tmp.db.orm.select().from(schema.store).all()[0]?.searchRoute).toBe('shopify_suggest');
  expect(net.lookups).not.toContain('blocked.example.ca');
  expect(tmp.db.orm.select().from(schema.store).all()[0]?.trustReasons).toContain(
    'RDAP lists example.ca as registered on 2015-07-10 (UTC)',
  );
  replies[search(name, 10)] = { status: 429 };
  await expect(discover(request)).rejects.toThrow('Directory stores could not be read');
});

it('uses a declared fallback after unsupported Shopify search, and stops on a wall', async () => {
  const { searchStoreRoutes } = await import('../../src/directory/discover.ts');
  const { fakeContext } = await import('../../../../packages/sources/test/platform/fake.ts');
  const origin = 'https://shop.example';
  const input = { origin, marketPrefix: '', query: 'kettle', market: CA };
  const evidence = {
    market: CA,
    platform: 'shopify' as const,
    platformEvidence: 'home_markup' as const,
    magentoGeneration: null,
    predictiveSearch: true,
    productMarkup: true,
    productSitemap: null,
    llmsTxt: null,
    ucpCatalogEndpoint: null,
    searchAction: origin + '/find?name={searchTerms}',
    openSearchTemplate: null,
    wireRequests: 1,
    probes: [],
  };
  const endpoint =
    origin + '/search/suggest.json?q=kettle&resources%5Btype%5D=product&resources%5Blimit%5D=10';
  const html = origin + '/find?name=kettle';
  const replies = {
    [endpoint]: { status: 417 },
    [html]: { contentType: 'text/html', body: '<a href="/product/kettle">Kettle</a>' },
  };
  const { context, sent } = fakeContext(replies);
  expect(await searchStoreRoutes(input, evidence, context)).toMatchObject({
    route: 'search_action',
    result: { kind: 'results', candidates: [{ title: 'Kettle' }] },
  });
  expect(sent.map((r) => r.url)).toEqual([endpoint, html]);
  const wall = fakeContext({ ...replies, [endpoint]: { status: 429 } });
  expect(await searchStoreRoutes(input, evidence, wall.context)).toMatchObject({
    result: { kind: 'fetch_failed', outcome: { kind: 'rate_limited' } },
  });
  expect(wall.sent).toHaveLength(1);
});

// S§5.2 "Search inside a known shop": per-store UCP, then platform search, then the store's
// declared templates. A later route runs only when the earlier one is unavailable for this store.
describe('route order inside one store', () => {
  const shop = 'https://shop.example';
  const ucp = `${shop}/api/ucp/mcp`;
  const suggest = `${shop}/search/suggest.json?q=kettle&resources%5Btype%5D=product&resources%5Blimit%5D=10`;
  const declared = `${shop}/find?name=kettle`;
  const input = { origin: shop, marketPrefix: '', query: 'kettle', market: CA };
  const evidence = (change: Partial<StoreFingerprint> = {}): StoreFingerprint => ({
    market: CA,
    platform: 'shopify',
    platformEvidence: 'home_markup',
    magentoGeneration: null,
    predictiveSearch: true,
    productMarkup: true,
    productSitemap: null,
    llmsTxt: null,
    ucpCatalogEndpoint: ucp,
    searchAction: `${shop}/find?name={searchTerms}`,
    openSearchTemplate: null,
    wireRequests: 4,
    probes: [],
    ...change,
  });
  const rpc = (message: object, status = 200): Reply => ({
    status,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...message }),
  });
  const kettle = {
    title: 'Kettle',
    url: `${shop}/products/kettle`,
    variants: [
      {
        id: 'gid://shopify/ProductVariant/7',
        sku: 'K-1',
        price: { amount: 4999, currency: 'CAD' },
      },
    ],
  };
  const replies: Record<string, Reply> = {
    [ucp]: rpc({ result: { structuredContent: { products: [kettle] } } }),
    [suggest]: {
      body: JSON.stringify({
        resources: { results: { products: [{ title: 'Suggested kettle', url: '/products/s' }] } },
      }),
    },
    [declared]: { contentType: 'text/html', body: '<a href="/product/d">Declared kettle</a>' },
  };
  /** The scripted context, recording each request's URL and its catalog arguments. */
  function scripted(change: Record<string, Reply> = {}) {
    const fake = fakeContext({ ...replies, ...change });
    const searches: ReaderGetRequest['catalogSearch'][] = [];
    const context: ReaderContext = {
      now: fake.context.now,
      get(request) {
        searches.push(request.catalogSearch);
        return fake.context.get(request);
      },
    };
    return { context, urls: () => fake.sent.map((r) => r.url), searches };
  }

  it('asks the advertised UCP catalog first, with the market, and stops at its answer', async () => {
    const s = scripted();
    const search = await searchStoreRoutes(input, evidence(), s.context);
    expect(search).toEqual({
      route: 'shopify_ucp',
      result: {
        kind: 'results',
        candidates: [
          expect.objectContaining({ url: `${shop}/products/kettle?variant=7`, sku: 'K-1' }),
        ],
      },
    });
    expect(s.urls()).toEqual([ucp]);
    expect(s.searches).toEqual([
      { query: 'kettle', country: 'CA', currency: 'CAD', language: 'en' },
    ]);
    // Identity evidence only: the catalog's price is not carried into the candidate.
    expect(JSON.stringify(search)).not.toContain('4999');
  });

  it('takes an empty UCP answer as the store’s answer', async () => {
    const s = scripted({ [ucp]: rpc({ result: { structuredContent: { products: [] } } }) });
    expect(await searchStoreRoutes(input, evidence(), s.context)).toEqual({
      route: 'shopify_ucp',
      result: { kind: 'results', candidates: [] },
    });
    expect(s.urls()).toEqual([ucp]);
  });

  it.each<[string, Reply]>([
    ['no endpoint (404)', { status: 404 }],
    ['no search tool (-32601)', rpc({ error: { code: -32601, message: 'Method not found' } })],
    ['a profile rejection', rpc({ error: { code: -32001, data: { code: 'profile_malformed' } } })],
    ['a profile rejection sent as HTTP 422', rpc({ error: { code: -32001 } }, 422)],
    ['a tool error', rpc({ result: { isError: true, content: [] } })],
    ['a malformed answer', { body: 'not json' }],
    ['a login requirement (401)', { status: 401 }],
    ['a payment requirement (402)', { status: 402 }],
    [
      'an answer over the catalog body cap',
      { outcome: { kind: 'refused_by_policy', rung: 'api', reason: 'body_size' } },
    ],
    ['a server error (503)', { status: 503 }],
    ['a redirect, which a catalog search never follows', { status: 307 }],
    [
      'robots.txt disallowing the endpoint',
      { outcome: { kind: 'refused_by_policy', rung: 'api', reason: 'robots' } },
    ],
  ])('runs platform search after %s', async (_, reply) => {
    const s = scripted({ [ucp]: reply });
    expect(await searchStoreRoutes(input, evidence(), s.context)).toMatchObject({
      route: 'shopify_suggest',
      result: { kind: 'results', candidates: [{ title: 'Suggested kettle' }] },
    });
    expect(s.urls()).toEqual([ucp, suggest]);
  });

  it.each<[string, Reply]>([
    ['a rate limit', { status: 429 }],
    ['a wall', { outcome: { kind: 'wall', rung: 'api', vendor: 'cloudflare', mode: 'challenge' } }],
    ['a timeout', { outcome: { kind: 'network_error', rung: 'api', code: 'ETIMEDOUT' } }],
    ['an empty body', { outcome: { kind: 'empty', rung: 'api' } }],
    [
      'a host still backing off',
      { outcome: { kind: 'refused_by_policy', rung: 'api', reason: 'host_limit' } },
    ],
  ])('ends the store’s lookup on %s, as the other routes do', async (_, reply) => {
    const s = scripted({ [ucp]: reply });
    expect(await searchStoreRoutes(input, evidence(), s.context)).toMatchObject({
      route: 'shopify_ucp',
      result: { kind: 'fetch_failed', outcome: reply.outcome ?? { kind: 'rate_limited' } },
    });
    expect(s.urls()).toEqual([ucp]);
  });

  it.each([null, `${shop}/catalog`, 'https://other.example/api/ucp/mcp'])(
    'sends no catalog request for the advertised endpoint %s',
    async (endpoint) => {
      const s = scripted();
      expect(
        await searchStoreRoutes(input, evidence({ ucpCatalogEndpoint: endpoint }), s.context),
      ).toMatchObject({ route: 'shopify_suggest' });
      expect(s.urls()).toEqual([suggest]);
    },
  );

  it('reaches the declared template only after UCP and platform search are unsupported', async () => {
    const s = scripted({ [ucp]: { status: 404 }, [suggest]: { status: 417 } });
    expect(await searchStoreRoutes(input, evidence(), s.context)).toMatchObject({
      route: 'search_action',
      result: { kind: 'results', candidates: [{ title: 'Declared kettle' }] },
    });
    expect(s.urls()).toEqual([ucp, suggest, declared]);
    // Platform search known to be unavailable from the fingerprint: UCP, then the template.
    const known = scripted({ [ucp]: rpc({ error: { code: -32601 } }) });
    expect(
      await searchStoreRoutes(input, evidence({ predictiveSearch: false }), known.context),
    ).toMatchObject({ route: 'search_action' });
    expect(known.urls()).toEqual([ucp, declared]);
  });

  it('keeps a UCP failure as the store’s result when no later route answers', async () => {
    const none = { platform: 'unknown', searchAction: null } as const;
    const failed = scripted({ [ucp]: { status: 503 } });
    expect(await searchStoreRoutes(input, evidence(none), failed.context)).toMatchObject({
      route: 'shopify_ucp',
      result: { kind: 'fetch_failed', outcome: { kind: 'server_error' } },
    });
    const absent = scripted({ [ucp]: { status: 404 } });
    expect(await searchStoreRoutes(input, evidence(none), absent.context)).toMatchObject({
      result: { kind: 'unsupported' },
    });
    expect([...failed.urls(), ...absent.urls()]).toEqual([ucp, ucp]);
  });
});

it('keeps all three routes within the store’s request budget when robots.txt is read again', async () => {
  const origin = 'https://budget.example.ca';
  const clock = new Clock();
  const id = insertStore(tmp.db, { host: 'budget.example.ca' });
  const name = 'Acme ZX100';
  const evidence: StoreFingerprint = {
    market: CA,
    platform: 'shopify',
    platformEvidence: 'home_markup',
    magentoGeneration: null,
    predictiveSearch: true,
    productMarkup: true,
    productSitemap: false,
    llmsTxt: false,
    ucpCatalogEndpoint: `${origin}/api/ucp/mcp`,
    searchAction: `${origin}/find?q={searchTerms}`,
    openSearchTemplate: null,
    wireRequests: 5,
    probes: [],
  };
  // A fingerprint cached by an earlier run: this run's fetcher has not read robots.txt yet.
  const key = JSON.stringify([origin, '', CA.country, CA.currency, CA.language]);
  tmp.db.orm
    .update(schema.store)
    .set({
      fingerprint: {
        confirmedShop: true,
        [key]: { version: 1, at: clock.now(), classification: 'yes', evidence },
      },
    })
    .where(eq(schema.store.id, id))
    .run();
  const suggest =
    origin +
    '/search/suggest.json?' +
    new URLSearchParams({ q: name, 'resources[type]': 'product', 'resources[limit]': '10' });
  const declared = `${origin}/find?q=Acme%20ZX100`;
  const replies: Record<string, PageReply> = {
    [`${origin}/robots.txt`]: {
      status: 200,
      headers: [['content-type', 'text/plain']],
      body: ['User-agent: *\nAllow: /'],
    },
    [`${origin}/api/ucp/mcp`]: { status: 404 },
    [suggest]: { status: 417 },
    [declared]: {
      status: 200,
      headers: [['content-type', 'text/html']],
      body: [
        '<html><body><h1>Search results</h1><p>One product in our catalog matches the words you entered.</p>' +
          '<a href="/products/zx100">Acme ZX100</a></body></html>',
      ],
    },
    'https://rdap.org/robots.txt': { status: 404 },
    'https://rdap.org/domain/example.ca': { status: 404 },
  };
  const net = scriptedNetwork({
    dns: { 'budget.example.ca': ['93.184.216.34'], 'rdap.org': ['93.184.216.35'] },
    replies,
  });
  const fetcher = createFetcher({
    network: net.network,
    classify: classifyResponse,
    jars: new CookieJars(),
    pacing: memoryPacingStore(),
    playbook: memoryPlaybookStore(),
    robotsMode: () => 'respect',
    now: clock.now,
    random: () => 0.5,
    sleep: async (ms) => clock.advance(ms),
  });
  const discover = createDirectoryDiscovery({ db: tmp.db, fetcher, now: clock.now });
  const found = await discover({ name, market: CA, signal: new AbortController().signal });
  expect(found).toMatchObject([{ url: `${origin}/products/zx100`, title: name }]);
  expect(net.hops.map((h) => h.url).filter((u) => u.startsWith(origin))).toEqual([
    `${origin}/robots.txt`,
    `${origin}/api/ucp/mcp`,
    suggest,
    declared,
  ]);
  expect(tmp.db.orm.select().from(schema.store).all()[0]?.searchRoute).toBe('search_action');
});
