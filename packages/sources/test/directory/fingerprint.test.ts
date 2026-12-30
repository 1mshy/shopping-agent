import {
  CookieJars,
  classifyResponse,
  createFetcher,
  memoryPacingStore,
  memoryPlaybookStore,
  type RobotsMode,
} from '@agentic-dasher/fetch';
import { describe, expect, it } from 'vitest';
import { type PageReply, scriptedNetwork } from '../../../fetch/test/page/net.ts';
import { fingerprintStore, HOME_MAX_BODY_BYTES } from '../../src/directory/fingerprint.ts';

const origin = 'https://shop.example';
const market = { country: 'CA', currency: 'CAD', language: 'en' } as const;
const base = `${origin}/en-ca/`;
const html = `<html><head>
<meta name="generator" content="Shopify">
<link rel="search" type="application/opensearchdescription+xml" href="/os.xml">
<script type="application/ld+json">{"@type":"WebSite","potentialAction":{"@type":"SearchAction","target":{"urlTemplate":"/en-ca/search?q={search_term_string}"}}}</script>
</head><body><h2 itemscope itemtype="https://schema.org/Product">Synthetic kettle</h2></body></html>`;
const suggest = `${base}search/suggest.json?q=a&resources%5Btype%5D=product&resources%5Blimit%5D=1`;
const reply = (body: string, contentType = 'text/html'): PageReply => ({
  status: 200,
  body: [
    contentType === 'text/html'
      ? `${body}<p>Browse the catalog of kitchen equipment and home essentials from our example shop.</p>`
      : body,
  ],
  headers: [['content-type', contentType]],
});
const profile = {
  ucp: {
    version: '2026-08-25',
    capabilities: { 'dev.ucp.shopping.catalog.search': [{ version: '2026-08-25' }] },
    services: { 'dev.ucp.shopping': [{ transport: 'mcp', endpoint: `${origin}/api/ucp/mcp` }] },
  },
};
const records: Record<string, PageReply> = {
  [base]: reply(html),
  [suggest]: reply('{"resources":{"results":{"products":[]}}}', 'application/json'),
  [`${origin}/.well-known/ucp`]: reply(JSON.stringify(profile), 'application/json'),
  [`${origin}/os.xml`]: reply(
    '<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/"><Url type="text/html" template="/en-ca/os?q={searchTerms}"/></OpenSearchDescription>',
    'application/xml',
  ),
  [`${origin}/sitemap.xml`]: reply(
    '<sitemapindex><sitemap><loc>https://shop.example/sitemap_products_1.xml</loc></sitemap></sitemapindex>',
    'application/xml',
  ),
  [`${origin}/llms.txt`]: reply('An unrelated string used as document content', 'text/plain'),
};
async function run(replies = records, robots: RobotsMode = 'ignore') {
  let now = 100_000;
  const net = scriptedNetwork({ dns: { 'shop.example': ['93.184.216.34'] }, replies });
  const fetcher = createFetcher({
    network: net.network,
    classify: classifyResponse,
    jars: new CookieJars(),
    pacing: memoryPacingStore(),
    playbook: memoryPlaybookStore(),
    robotsMode: () => robots,
    now: () => now,
    random: () => 0.5,
    sleep: async (ms) => {
      now += ms;
    },
  });
  const result = await fingerprintStore({ origin, marketPrefix: '/en-ca', market }, fetcher, {
    deadline: now + 100_000,
    signal: new AbortController().signal,
  });
  return { result, urls: net.hops.map((h) => h.url) };
}

describe('fingerprintStore', () => {
  it('records typed evidence from one market in six guarded exchanges', async () => {
    const { result, urls } = await run();
    expect(urls).toEqual(Object.keys(records));
    expect(result).toMatchObject({
      market,
      platform: 'shopify',
      predictiveSearch: true,
      productMarkup: true,
      productSitemap: true,
      llmsTxt: true,
      ucpCatalogEndpoint: `${origin}/api/ucp/mcp`,
      searchAction: `${base}search?q={search_term_string}`,
      openSearchTemplate: `${base}os?q={searchTerms}`,
      wireRequests: 6,
    });
    expect(JSON.stringify(result)).not.toContain('unrelated string');
  });
  it('knows nothing from a home page past the parse bounds, rather than that it has no markup', async () => {
    const deep = html.replace('<body>', `<body>${'<div>'.repeat(600)}`);
    const { result } = await run({ ...records, [base]: reply(deep) });
    expect(result).toMatchObject({
      productMarkup: null,
      storefrontTrust: null,
      searchAction: null,
      openSearchTemplate: null,
    });
    expect(result.probes[0]).toEqual({ probe: 'home', outcome: 'ok' });
  });
  it('includes robots and redirected requests in the same six exchanges', async () => {
    const { result, urls } = await run(
      {
        ...records,
        [`${origin}/robots.txt`]: reply('User-agent: *\nAllow: /', 'text/plain'),
        [base]: { status: 302, headers: [['location', `${base}index`]] },
        [`${base}index`]: reply(html),
      },
      'respect',
    );
    expect(urls).toEqual([
      `${origin}/robots.txt`,
      base,
      `${base}index`,
      suggest,
      `${origin}/.well-known/ucp`,
      `${origin}/os.xml`,
    ]);
    expect(result).toMatchObject({
      platform: 'shopify',
      llmsTxt: null,
      productSitemap: null,
      wireRequests: 6,
    });
  });
  it('does not attribute a different market’s page or predictive-search response to this storefront', async () => {
    const foreign = `${origin}/en-us/`;
    const { result } = await run({
      ...records,
      [base]: { status: 302, headers: [['location', foreign]] },
      [foreign]: reply(html),
      [suggest]: { status: 302, headers: [['location', `${foreign}search/suggest.json`]] },
      [`${foreign}search/suggest.json`]: reply(
        '{"resources":{"results":{"products":[]}}}',
        'application/json',
      ),
    });
    expect(result).toMatchObject({
      platform: 'unknown',
      predictiveSearch: null,
      searchAction: null,
      productMarkup: null,
      wireRequests: 6,
    });
    expect(result.probes.slice(0, 2)).toEqual([
      { probe: 'home', outcome: 'other_storefront' },
      { probe: 'platform', outcome: 'other_storefront' },
    ]);
  });
  it('stops after a rate limit, leaving absent evidence unknown', async () => {
    const { result, urls } = await run({ [base]: { status: 429 } });
    expect(urls).toEqual([base]);
    expect(result).toMatchObject({
      platform: 'unknown',
      predictiveSearch: null,
      productMarkup: null,
      productSitemap: null,
      llmsTxt: null,
      wireRequests: 1,
    });
  });
  // One refused probe is that probe's outcome, not the end of the fingerprint. The two robots.txt
  // rules are the ones two approved stores served on 2026-12-02 (alternate.de, cdw.ca; trimmed to
  // the rule that refused the platform probe; cdw.ca's `/search/` is put under this storefront's
  // `/en-ca` prefix), against a home page with no platform markup.
  it.each([
    ['Disallow: *.json', 'a refused JSON path'],
    ['Disallow: /en-ca/search/', 'a refused search path'],
  ])('runs the other probes past %s (%s), recording the refusal and its reason', async (rule) => {
    const plain = '<html><head><title>Electronics</title></head><body></body></html>';
    const { result, urls } = await run(
      {
        ...records,
        [`${origin}/robots.txt`]: reply(`User-agent: *\n${rule}\n`, 'text/plain'),
        [base]: reply(plain),
      },
      'respect',
    );
    expect(result.probes).toEqual([
      { probe: 'home', outcome: 'ok' },
      { probe: 'platform', outcome: 'refused_by_policy', reason: 'robots' },
      { probe: 'ucp', outcome: 'ok' },
      { probe: 'sitemap', outcome: 'ok' },
      { probe: 'llms', outcome: 'ok' },
    ]);
    expect(result).toMatchObject({
      platform: 'unknown',
      ucpCatalogEndpoint: `${origin}/api/ucp/mcp`,
      productSitemap: true,
    });
    expect(urls).toEqual([
      `${origin}/robots.txt`,
      base,
      `${origin}/.well-known/ucp`,
      `${origin}/sitemap.xml`,
      `${origin}/llms.txt`,
    ]);
  });
  // Six approved stores' home pages were over 512 KiB on 2026-12-02 (each read stopped past the old
  // cap at 528,384 bytes). The home page has its own cap, HOME_MAX_BODY_BYTES (2 MiB).
  it('reads a home page over 512 KiB, up to the home page cap', async () => {
    const big = html.replace('<body>', `<body>${'<p>A catalogue line.</p>'.repeat(30_000)}`);
    expect(big.length).toBeGreaterThan(600 * 1024);
    expect(big.length).toBeLessThan(HOME_MAX_BODY_BYTES);
    const { result } = await run({ ...records, [base]: reply(big) });
    expect(result.probes[0]).toEqual({ probe: 'home', outcome: 'ok' });
    expect(result).toMatchObject({ platform: 'shopify', productMarkup: true, wireRequests: 6 });
  });
  it('records a home page just over 2 MiB as refused and still runs the other probes', async () => {
    const huge = `${html}${' '.repeat(HOME_MAX_BODY_BYTES + 1 - html.length)}`;
    expect(huge.length).toBe(HOME_MAX_BODY_BYTES + 1);
    const { result, urls } = await run({
      ...records,
      [base]: { status: 200, headers: [['content-type', 'text/html']], body: [huge] },
    });
    expect(result.probes).toEqual([
      { probe: 'home', outcome: 'refused_by_policy', reason: 'body_size' },
      { probe: 'platform', outcome: 'ok' },
      { probe: 'ucp', outcome: 'ok' },
      { probe: 'sitemap', outcome: 'ok' },
      { probe: 'llms', outcome: 'ok' },
    ]);
    expect(result).toMatchObject({
      platform: 'shopify',
      platformEvidence: 'shopify_suggest',
      productMarkup: null,
      productSitemap: true,
      llmsTxt: true,
    });
    expect(urls).toContain(`${origin}/llms.txt`);
  });
  // The review of PR 58: a 2 MiB home page can hold more elements than a parse keeps
  // (PARSE_LIMITS.treeSize). Such a page was not read; what it holds is not absent.
  it('knows nothing from a home page past the element limit, rather than that it has no markup', async () => {
    const product =
      '<script type="application/ld+json">{"@type":"Product","name":"Kettle"}</script>';
    const crowded = `<html><head><title>Shop</title></head><body>${'<br>'.repeat(510_000)}${product}</body></html>`;
    expect(crowded.length).toBeLessThan(HOME_MAX_BODY_BYTES);
    const gone = { status: 404 };
    const { result } = await run({
      [base]: reply(crowded),
      [suggest]: gone,
      [`${origin}/.well-known/ucp`]: gone,
      [`${origin}/sitemap.xml`]: gone,
      [`${origin}/llms.txt`]: gone,
    });
    expect(result.probes[0]).toEqual({ probe: 'home', outcome: 'ok' });
    expect(result).toMatchObject({
      productMarkup: null,
      storefrontTrust: null,
      searchAction: null,
      productSitemap: false,
    });
  });
  it('stops at a refusal of the whole host, saying why', async () => {
    let now = 100_000;
    const net = scriptedNetwork({ dns: { 'shop.example': ['10.0.0.7'] }, replies: records });
    const fetcher = createFetcher({
      network: net.network,
      classify: classifyResponse,
      jars: new CookieJars(),
      pacing: memoryPacingStore(),
      playbook: memoryPlaybookStore(),
      robotsMode: () => 'ignore',
      now: () => now,
      random: () => 0.5,
      sleep: async (ms) => {
        now += ms;
      },
    });
    const result = await fingerprintStore({ origin, marketPrefix: '/en-ca', market }, fetcher, {
      deadline: now + 100_000,
      signal: new AbortController().signal,
    });
    expect(result.probes).toEqual([
      { probe: 'home', outcome: 'refused_by_policy', reason: 'private_address' },
    ]);
    expect(net.hops).toEqual([]);
  });
  it.each([
    {
      markup: '<link rel="stylesheet" href="/skin/frontend/base/theme/main.css">',
      generation: 1,
      probes: 4,
    },
    { markup: '<script type="text/x-magento-init">{}</script>', generation: 2, probes: 5 },
  ])('records Magento $generation generation evidence', async ({ markup, generation, probes }) => {
    const gql = new URL('graphql', base);
    gql.searchParams.set('query', '{storeConfig{store_code}}');
    const { result, urls } = await run({
      ...records,
      [base]: reply(markup),
      [gql.href]: reply('{"data":{"storeConfig":{"store_code":"en_ca"}}}', 'application/json'),
    });
    expect(result).toMatchObject({
      platform: 'magento',
      magentoGeneration: generation,
      wireRequests: probes,
    });
    expect(urls.includes(gql.href)).toBe(generation === 2);
  });
  it('recognises Woo only after the WordPress shop endpoint gives a product response', async () => {
    const woo = `${base}wp-json/wc/store/v1/products?per_page=1`;
    const wp = reply('<meta name="generator" content="WordPress 7">');
    const { result } = await run({
      ...records,
      [base]: wp,
      [woo]: reply(
        '[{"name":"Kettle","permalink":"https://shop.example/en-ca/p/kettle","prices":{"currency_code":"CAD"}}]',
        'application/json',
      ),
    });
    expect(result).toMatchObject({
      platform: 'woo',
      platformEvidence: 'woo_store_api',
      wireRequests: 5,
    });
    const empty = await run({ ...records, [base]: wp, [woo]: reply('[]', 'application/json') });
    expect(empty.result.platform).toBe('unknown');
  });
  // The shape a Shopify store serves at its own /.well-known/ucp (seen 2026-11-29 on a store of the
  // approved sample): the MCP binding is named under the shop's myshopify.com host, while Shopify
  // documents the storefront catalog as `POST https://{storedomain}/api/ucp/mcp`.
  const shopifyProfile = (endpoint: string, capability = 'dev.ucp.shopping.catalog.search') => ({
    ucp: {
      version: '2026-08-25',
      services: {
        'dev.ucp.shopping': [
          { version: '2026-08-25', transport: 'embedded' },
          { version: '2026-08-25', transport: 'mcp', endpoint },
        ],
        'dev.ucp.common': [{ version: '2026-08-25', transport: 'mcp', endpoint }],
      },
      capabilities: {
        'dev.ucp.shopping.checkout': [{ version: '2026-08-25' }],
        [capability]: [{ version: '2026-08-25' }],
      },
      payment_handlers: {},
    },
  });
  it.each([
    ['https://example-shop.myshopify.com/api/ucp/mcp', `${origin}/api/ucp/mcp`],
    ['https://EXAMPLE-shop.myshopify.com./api/ucp/mcp', `${origin}/api/ucp/mcp`],
    [`${origin}/api/ucp/mcp`, `${origin}/api/ucp/mcp`],
    ['https://example-shop.myshopify.com/api/mcp', null],
    ['https://example-shop.myshopify.com/api/ucp/mcp?session=1', null],
    ['https://user@example-shop.myshopify.com/api/ucp/mcp', null],
    ['http://example-shop.myshopify.com/api/ucp/mcp', null],
    ['https://myshopify.com/api/ucp/mcp', null],
    ['https://example-shop.myshopify.com.evil.example/api/ucp/mcp', null],
    ['https://other.example/api/ucp/mcp', null],
  ])(
    'reads the advertised binding %s as %s, contacting only the store',
    async (endpoint, expected) => {
      const { result, urls } = await run({
        ...records,
        [`${origin}/.well-known/ucp`]: reply(
          JSON.stringify(shopifyProfile(endpoint)),
          'application/json',
        ),
      });
      expect(result.ucpCatalogEndpoint).toBe(expected);
      expect(urls.every((u) => new URL(u).origin === origin)).toBe(true);
    },
  );
  // Only the fixed binding `searchUcp` can ask counts; anything else would be no route at all,
  // yet would still stand as evidence of a shop and hide a valid binding listed after it.
  it.each([
    `${origin}/catalog`,
    `${origin}/mcp`,
    `${origin}/api/ucp/mcp/`,
    `${origin}/en-ca/api/ucp/mcp`,
    `${origin}/api/ucp/mcp?session=1`,
    `${origin}/api/ucp/mcp#top`,
  ])('records no binding for the same-origin endpoint %s', async (endpoint) => {
    const { result } = await run({
      ...records,
      [`${origin}/.well-known/ucp`]: reply(
        JSON.stringify(shopifyProfile(endpoint)),
        'application/json',
      ),
    });
    expect(result.ucpCatalogEndpoint).toBeNull();
  });
  it('keeps looking past an unusable binding for a valid one', async () => {
    const listed = shopifyProfile(`${origin}/en-ca/api/ucp/mcp`);
    listed.ucp.services['dev.ucp.shopping'].push({
      version: '2026-08-25',
      transport: 'mcp',
      endpoint: 'https://example-shop.myshopify.com/api/ucp/mcp',
    });
    const { result } = await run({
      ...records,
      [`${origin}/.well-known/ucp`]: reply(JSON.stringify(listed), 'application/json'),
    });
    expect(result.ucpCatalogEndpoint).toBe(`${origin}/api/ucp/mcp`);
  });
  it('needs the catalog search capability beside a Shopify binding', async () => {
    const profile = shopifyProfile(
      'https://example-shop.myshopify.com/api/ucp/mcp',
      'dev.ucp.shopping.catalog.lookup',
    );
    const { result } = await run({
      ...records,
      [`${origin}/.well-known/ucp`]: reply(JSON.stringify(profile), 'application/json'),
    });
    expect(result.ucpCatalogEndpoint).toBeNull();
  });
  it('leaves off-site templates alone and respects an explicit negative predictive-search flag', async () => {
    const markup = `<script id="shopify-features" type="application/json">{"predictiveSearch":false}</script>
      <link rel="search" type="application/opensearchdescription+xml" href="https://elsewhere.example/os.xml">
      <script type="application/ld+json">{"@type":"SearchAction","target":"https://elsewhere.example/search?q={query}"}</script>`;
    const { result, urls } = await run({ ...records, [base]: reply(markup) });
    expect(result).toMatchObject({
      platform: 'shopify',
      predictiveSearch: false,
      searchAction: null,
      openSearchTemplate: null,
      wireRequests: 4,
    });
    expect(urls.every((u) => new URL(u).origin === origin)).toBe(true);
  });
});
