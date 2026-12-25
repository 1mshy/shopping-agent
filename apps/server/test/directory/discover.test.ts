import { schema } from '@agentic-dasher/db';
import {
  CookieJars,
  classifyResponse,
  createFetcher,
  type Fetcher,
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
    storefrontTrust: null,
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
    storefrontTrust: null,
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
    // The real fetcher reads 402 as `payment_required` (page/status.ts); the fake does not.
    [
      'a payment requirement (402)',
      { status: 402, outcome: { kind: 'payment_required', rung: 'api' } },
    ],
    [
      'an answer over the catalog body cap',
      { outcome: { kind: 'refused_by_policy', rung: 'api', reason: 'body_size' } },
    ],
    ['a server error (503)', { status: 503 }],
    ['a redirect, which a catalog search never follows', { status: 307 }],
    ['a request the endpoint cannot take (400)', { status: 400 }],
    ['a media type the endpoint cannot take (415)', { status: 415 }],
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

  // A refusal the wall classifier does not name (Mod_Security answers 406) is still a refusal:
  // asking the same host's next route would only repeat it.
  it.each([406, 408, 418, 451, 499])(
    'ends the store’s lookup on a refusal-looking %i',
    async (status) => {
      const s = scripted({
        [ucp]: {
          status,
          contentType: 'text/html',
          body: '<html><title>Not Acceptable!</title><p>This error was generated by Mod_Security.</p></html>',
        },
      });
      expect(await searchStoreRoutes(input, evidence(), s.context)).toMatchObject({
        route: 'shopify_ucp',
        result: {
          kind: 'fetch_failed',
          outcome: { kind: 'network_error', code: `HTTP_${status}` },
        },
      });
      expect(s.urls()).toEqual([ucp]);
    },
  );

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

  const none = { platform: 'unknown', searchAction: null } as const;
  it('keeps a UCP server error as the store’s failure when no later route answers', async () => {
    const failed = scripted({ [ucp]: { status: 503 } });
    expect(await searchStoreRoutes(input, evidence(none), failed.context)).toMatchObject({
      route: 'shopify_ucp',
      result: { kind: 'fetch_failed', outcome: { kind: 'server_error' } },
    });
    expect(failed.urls()).toEqual([ucp]);
  });

  // Not available here, and nothing later applies: nothing applied, as with no endpoint at all.
  it.each<[string, Reply]>([
    ['no endpoint (404)', { status: 404 }],
    ['no search tool (-32601)', rpc({ error: { code: -32601 } })],
    ['a tool error', rpc({ result: { isError: true, content: [] } })],
    ['a profile rejection sent as HTTP 422', rpc({ error: { code: -32001 } }, 422)],
    ['a malformed answer', { body: 'not json' }],
    ['a login requirement (401)', { status: 401 }],
    [
      'a payment requirement (402)',
      { status: 402, outcome: { kind: 'payment_required', rung: 'api' } },
    ],
    ['a redirect, which a catalog search never follows', { status: 307 }],
    [
      'robots.txt disallowing the endpoint',
      { outcome: { kind: 'refused_by_policy', rung: 'api', reason: 'robots' } },
    ],
  ])('applies no route after %s when nothing later applies', async (_, reply) => {
    const s = scripted({ [ucp]: reply });
    expect(await searchStoreRoutes(input, evidence(none), s.context)).toBeNull();
    expect(s.urls()).toEqual([ucp]);
    const unsupported = scripted({ [ucp]: reply, [suggest]: { status: 417 } });
    expect(
      await searchStoreRoutes(input, evidence({ searchAction: null }), unsupported.context),
    ).toMatchObject({
      route: 'shopify_suggest',
      result: { kind: 'unsupported' },
    });
    expect(unsupported.urls()).toEqual([ucp, suggest]);
  });
});

// The review's case, end to end through the real fetcher: one store, UCP first, suggest.json 417,
// no template. A permanent condition must not leave the lookup retrying.
describe('a lookup whose only store has no working route', () => {
  const origin = 'https://lone.example.ca';
  const name = 'Acme ZX100';
  const ucpUrl = `${origin}/api/ucp/mcp`;
  const suggestUrl = `${origin}/search/suggest.json?${new URLSearchParams({
    q: name,
    'resources[type]': 'product',
    'resources[limit]': '10',
  })}`;
  const json = (body: unknown, status = 200): PageReply => ({
    status,
    headers: [['content-type', 'application/json']],
    body: [JSON.stringify(body)],
  });
  async function lookUp(ucpReply: PageReply, robots = 'User-agent: *\nAllow: /') {
    const clock = new Clock();
    const id = insertStore(tmp.db, { host: 'lone.example.ca' });
    const evidence: StoreFingerprint = {
      market: CA,
      platform: 'shopify',
      platformEvidence: 'home_markup',
      magentoGeneration: null,
      predictiveSearch: true,
      productMarkup: true,
      storefrontTrust: null,
      productSitemap: false,
      llmsTxt: false,
      ucpCatalogEndpoint: ucpUrl,
      searchAction: null,
      openSearchTemplate: null,
      wireRequests: 5,
      probes: [],
    };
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
    const net = scriptedNetwork({
      dns: { 'lone.example.ca': ['93.184.216.34'] },
      replies: {
        [`${origin}/robots.txt`]: {
          status: 200,
          headers: [['content-type', 'text/plain']],
          body: [robots],
        },
        [ucpUrl]: ucpReply,
        [suggestUrl]: { status: 417 },
      },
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
    const outcome = await discover({ name, market: CA, signal: new AbortController().signal }).then(
      (found) => ({ found }),
      (error: Error) => ({ error: error.message }),
    );
    const asked = net.hops.map((h) => new URL(h.url).pathname).filter((p) => p !== '/robots.txt');
    return { outcome, asked, route: tmp.db.orm.select().from(schema.store).get()?.searchRoute };
  }
  const retry = { error: 'Directory stores could not be read. Lookup will retry.' };

  it.each<[string, PageReply]>([
    ['a tool error', json({ jsonrpc: '2.0', id: 1, result: { isError: true, content: [] } })],
    [
      'a refused agent profile (422, -32001)',
      json(
        { jsonrpc: '2.0', id: 1, error: { code: -32001, data: { code: 'profile_malformed' } } },
        422,
      ),
    ],
    ['a login requirement (401)', { status: 401 }],
    ['a payment requirement (402)', { status: 402 }],
    [
      'a redirect it does not follow (307)',
      { status: 307, headers: [['location', 'https://elsewhere.example/api/ucp/mcp']] },
    ],
  ])('ends as nothing applied, not as a failure, after %s', async (_, reply) => {
    expect(await lookUp(reply)).toEqual({
      outcome: { found: [] },
      asked: ['/api/ucp/mcp', '/search/suggest.json'],
      route: null,
    });
  });

  it('ends as nothing applied when robots.txt disallows the endpoint', async () => {
    expect(await lookUp({ status: 500 }, 'User-agent: *\nDisallow: /api/ucp/')).toEqual({
      outcome: { found: [] },
      asked: ['/search/suggest.json'],
      route: null,
    });
  });

  it('retries the lookup after a UCP server error', async () => {
    const reply: PageReply = {
      status: 503,
      headers: [['content-type', 'text/plain']],
      body: ['Service Unavailable'],
    };
    expect(await lookUp(reply)).toEqual({
      outcome: retry,
      asked: ['/api/ucp/mcp', '/search/suggest.json'],
      route: null,
    });
  });

  it('stops at a Mod_Security 406 and retries the lookup later', async () => {
    const reply: PageReply = {
      status: 406,
      headers: [['content-type', 'text/html; charset=iso-8859-1']],
      body: [
        '<html><head><title>Not Acceptable!</title></head><body><h1>Not Acceptable!</h1><p>An appropriate representation of the requested resource could not be found on this server. This error was generated by Mod_Security.</p></body></html>',
      ],
    };
    expect(await lookUp(reply)).toEqual({ outcome: retry, asked: ['/api/ucp/mcp'], route: null });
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
    storefrontTrust: null,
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

// www.bmr.ca (2026-12-01): a Magento 2 shop whose GraphQL has no `url_rewrites`.
describe('a Magento shop whose GraphQL lacks a field the search asks for', () => {
  const origin = 'https://tools.example.ca';
  const name = 'Acme ZX100';
  const evidence = (searchAction: string | null): StoreFingerprint => ({
    market: CA,
    platform: 'magento',
    platformEvidence: 'magento_graphql',
    magentoGeneration: 2,
    predictiveSearch: null,
    productMarkup: true,
    storefrontTrust: null,
    productSitemap: false,
    llmsTxt: false,
    ucpCatalogEndpoint: null,
    searchAction,
    openSearchTemplate: null,
    wireRequests: 5,
    probes: [],
  });
  const lacking = JSON.stringify({
    errors: [{ message: 'Cannot query field "url_rewrites" on type "ProductInterface".' }],
  });

  it('gives its declared template a turn', async () => {
    const { context } = fakeContext({});
    const get: ReaderContext['get'] = (request) =>
      fakeContext({
        [request.url]: request.url.includes('/graphql')
          ? { body: lacking }
          : { contentType: 'text/html', body: '<a href="/product/zx100">Acme ZX100</a>' },
      }).context.get(request);
    const asked: string[] = [];
    const search = await searchStoreRoutes(
      { origin, marketPrefix: '', query: name, market: CA },
      evidence(`${origin}/find?q={q}`),
      {
        ...context,
        get: (request) => {
          asked.push(new URL(request.url).pathname);
          return get(request);
        },
      },
    );
    expect(search).toMatchObject({
      route: 'search_action',
      result: { kind: 'results', candidates: [{ url: `${origin}/product/zx100` }] },
    });
    expect(asked).toEqual(['/graphql', '/find']);
  });

  it('ends the lookup without a retry, and is asked again by the next one', async () => {
    const clock = new Clock();
    const id = insertStore(tmp.db, { host: 'tools.example.ca' });
    const key = JSON.stringify([origin, '', CA.country, CA.currency, CA.language]);
    tmp.db.orm
      .update(schema.store)
      .set({
        fingerprint: {
          confirmedShop: true,
          [key]: { version: 1, at: clock.now(), classification: 'yes', evidence: evidence(null) },
        },
      })
      .where(eq(schema.store.id, id))
      .run();
    const before = tmp.db.orm.select().from(schema.store).get();
    let body = lacking;
    const asked: string[] = [];
    const fetcher: Fetcher = {
      get: (request) => {
        asked.push(new URL(request.url).pathname);
        return fakeContext({
          [request.url]: request.url.startsWith(origin) ? { body } : { status: 404 },
        }).context.get(request) as ReturnType<Fetcher['get']>;
      },
    };
    const discover = createDirectoryDiscovery({ db: tmp.db, fetcher, now: clock.now });
    const lookUp = () => discover({ name, market: CA, signal: new AbortController().signal });
    expect(await lookUp()).toEqual([]);
    expect(asked).toEqual(['/graphql']);
    // Nothing about the shop is written: not its words, and not that it had no answer.
    expect(tmp.db.orm.select().from(schema.store).get()).toEqual(before);

    const items = [{ name, url_rewrites: [{ url: 'zx100.html' }] }];
    body = JSON.stringify({ data: { products: { items } } });
    expect(await lookUp()).toMatchObject([{ url: `${origin}/zx100.html`, title: name }]);
  });

  it('still retries the lookup after any other GraphQL error', async () => {
    const context = fakeContext({}).context;
    const get: ReaderContext['get'] = (request) =>
      fakeContext({
        [request.url]: { body: JSON.stringify({ errors: [{ message: 'Internal server error' }] }) },
      }).context.get(request);
    expect(
      await searchStoreRoutes(
        { origin, marketPrefix: '', query: name, market: CA },
        evidence(`${origin}/find?q={q}`),
        { ...context, get },
      ),
    ).toEqual({ route: 'magento_graphql', result: { kind: 'invalid_response' } });
  });
});

// S§5.8 "Gone listings": a lookup after a gone page searches that page's store first, whatever
// its country, and a result the watch never adds (blocked or gone) takes none of a store's two
// places.
describe('a lookup that names stores first and pages it never adds', () => {
  it('searches the named store ahead of the others and drops blocked results before taking two', async () => {
    const clock = new Clock();
    const name = 'Acme ZX100';
    const usual = 'https://watch.example.ca';
    const moved = 'https://moved.example.ca';
    insertStore(tmp.db, { host: 'watch.example.ca' });
    const movedId = insertStore(tmp.db, { host: 'moved.example.ca' });
    // Not in the user's market: only a lookup that names it searches it.
    tmp.db.orm
      .update(schema.store)
      .set({ country: 'US' })
      .where(eq(schema.store.id, movedId))
      .run();
    const json = (body: unknown): PageReply => ({
      status: 200,
      headers: [['content-type', 'application/json']],
      body: [JSON.stringify(body)],
    });
    const html: PageReply = {
      status: 200,
      headers: [['content-type', 'text/html']],
      body: [
        '<html><body><p>Welcome to our catalog of quality products. Browse accessories, apparel and hundreds of other great products.</p></body></html>',
      ],
    };
    const suggest = (origin: string, q: string, limit: number) =>
      `${origin}/search/suggest.json?${new URLSearchParams({ q, 'resources[type]': 'product', 'resources[limit]': String(limit) })}`;
    const products = (...handles: string[]) =>
      json({
        resources: {
          results: {
            products: handles.map((h) => ({ title: name, handle: h, url: `/products/${h}` })),
          },
        },
      });
    const replies: Record<string, PageReply> = {
      'https://rdap.org/robots.txt': { status: 404 },
      'https://rdap.org/domain/example.ca': {
        status: 200,
        headers: [['content-type', 'application/rdap+json']],
        body: [JSON.stringify({ objectClassName: 'domain', ldhName: 'example.ca', events: [] })],
      },
    };
    for (const origin of [usual, moved]) {
      replies[`${origin}/`] = html;
      for (const path of ['/.well-known/ucp', '/sitemap.xml', '/llms.txt', '/robots.txt'])
        replies[origin + path] = { status: 404 };
      replies[suggest(origin, 'a', 1)] = products('a');
    }
    replies[suggest(usual, name, 10)] = products('zx100');
    replies[suggest(moved, name, 10)] = products('zx100-gone', 'zx100-2027', 'zx100-bundle');
    const net = scriptedNetwork({
      dns: {
        'watch.example.ca': ['93.184.216.34'],
        'moved.example.ca': ['93.184.216.36'],
        'rdap.org': ['93.184.216.35'],
      },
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
    const found = await discover({
      name,
      market: CA,
      signal: new AbortController().signal,
      preferStores: [{ host: 'moved.example.ca', marketPrefix: '' }],
      isBlocked: (url) => url === `${moved}/products/zx100-gone`,
    });
    expect(found.map((c) => c.url)).toEqual([
      `${moved}/products/zx100-2027`,
      `${moved}/products/zx100-bundle`,
      `${usual}/products/zx100`,
    ]);
    // With nothing blocked, the gone page would have taken one of the store's two places.
    const unfiltered = await discover({
      name,
      market: CA,
      signal: new AbortController().signal,
      preferStores: [{ host: 'moved.example.ca', marketPrefix: '' }],
    });
    expect(unfiltered.map((c) => c.url)).toEqual([
      `${moved}/products/zx100-gone`,
      `${moved}/products/zx100-2027`,
      `${usual}/products/zx100`,
    ]);
    // Without a named store, the store outside the market is not searched.
    const plain = await discover({ name, market: CA, signal: new AbortController().signal });
    expect(plain.map((c) => c.url)).toEqual([`${usual}/products/zx100`]);
  });
});
