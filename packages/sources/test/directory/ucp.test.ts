import { expect, it } from 'vitest';
import { searchUcp } from '../../src/index.ts';
import { fakeContext, MARKET_CA } from '../platform/fake.ts';

const origin = 'https://merchant.example';
const endpoint = `${origin}/api/ucp/mcp`;
const input = { origin, endpoint, marketPrefix: '/en-ca', query: 'whole bean', market: MARKET_CA };
const product = {
  title: 'Coffee Beans',
  url: `${origin}/products/beans`,
  variants: [
    {
      id: 'gid://shopify/ProductVariant/123',
      sku: 'FT-12OZ',
      price: { amount: 1850, currency: 'CAD' },
      options: [{ name: 'Bag size', label: '12 oz' }],
    },
  ],
};
const rpc = (products: unknown[]) => ({
  jsonrpc: '2.0',
  id: 1,
  result: { structuredContent: { products } },
});
const reply = (body: string, contentType = 'application/json') =>
  fakeContext({ [endpoint]: { body, contentType } }).context;
const candidate = {
  url: `${origin}/en-ca/products/beans?variant=123`,
  storeHost: 'merchant.example',
  marketPrefix: '/en-ca',
  title: 'Coffee Beans',
  sku: 'FT-12OZ',
  gtin: null,
  mpn: null,
  brand: null,
  variant: { 'Bag size': '12 oz' },
};

it('reads a documented product permalink and variant GID, keeps the selected SKU, and emits no price', async () => {
  expect(await searchUcp(input, reply(JSON.stringify(rpc([product]))))).toEqual({
    kind: 'results',
    candidates: [candidate],
  });
});

it('reads a correlated JSON-RPC event with a text content payload', async () => {
  const event = {
    jsonrpc: '2.0',
    id: 1,
    result: { content: [{ type: 'text', text: JSON.stringify({ products: [product] }) }] },
  };
  const body =
    'event: message\ndata: ' +
    JSON.stringify(event) +
    '\r\n\r\ndata: ' +
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress' }) +
    '\n\n';
  expect(await searchUcp(input, reply(body, 'text/event-stream'))).toEqual({
    kind: 'results',
    candidates: [candidate],
  });
});

it('drops foreign currency, foreign origin, different locale, and checkout-only records', async () => {
  const products = [
    { ...product, variants: [{ ...product.variants[0], price: { amount: 12, currency: 'USD' } }] },
    { ...product, url: 'https://other.example/products/beans' },
    { ...product, url: `${origin}/en-us/products/beans` },
    { ...product, url: `${origin}/checkout` },
  ];
  expect(await searchUcp(input, reply(JSON.stringify(rpc(products))))).toEqual({
    kind: 'results',
    candidates: [],
  });
});

it.each([
  `${origin}/other`,
  'https://other.example/api/ucp/mcp',
  `${origin}/api/ucp/mcp?session=1`,
  'https://catalog.shopify.com/api/ucp/mcp',
])('declines unsupported binding %s without a request', async (endpoint) => {
  const f = fakeContext({});
  expect(await searchUcp({ ...input, endpoint }, f.context)).toEqual({ kind: 'unsupported' });
  expect(f.sent).toHaveLength(0);
});
it('does not accept the global Shopify binding as a storefront', async () => {
  const f = fakeContext({});
  expect(
    await searchUcp(
      {
        ...input,
        origin: 'https://catalog.shopify.com',
        endpoint: 'https://catalog.shopify.com/api/ucp/mcp',
      },
      f.context,
    ),
  ).toEqual({ kind: 'unsupported' });
  expect(f.sent).toHaveLength(0);
});
it('preserves the typed fetch outcome and identifies an unsupported tool', async () => {
  expect(
    await searchUcp(input, fakeContext({ [endpoint]: { status: 429 } }).context),
  ).toMatchObject({ kind: 'fetch_failed', outcome: { kind: 'rate_limited' } });
  expect(
    await searchUcp(
      input,
      reply(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          error: { code: -32601, message: 'Method not found' },
        }),
      ),
    ),
  ).toEqual({ kind: 'unsupported' });
});
it.each([
  { ...rpc([product]), id: 2 },
  { ...rpc([product]), result: { isError: true, structuredContent: { products: [product] } } },
  {
    ...rpc([product]),
    result: { structuredContent: { ucp: { status: 'error' }, products: [product] } },
  },
])('rejects mismatching or failed responses', async (envelope) => {
  expect(await searchUcp(input, reply(JSON.stringify(envelope)))).toEqual({
    kind: 'invalid_response',
  });
});

it('preserves official product attribution and rejects conflicting variant selectors', async () => {
  const variants = [
    {
      ...product.variants[0],
      url: `${origin}/products/beans?variant=123&_gsid=abc&utm_source=shopify`,
    },
    { ...product.variants[0], url: `${origin}/products/beans?variant=999` },
    { ...product.variants[0], url: `${origin}/products/beans?variant=123&variant=999` },
  ];
  const url = `${origin}/en-ca/products/beans?variant=123&_gsid=abc&utm_source=shopify`;
  expect(await searchUcp(input, reply(JSON.stringify(rpc([{ ...product, variants }]))))).toEqual({
    kind: 'results',
    candidates: [{ ...candidate, url }],
  });
});

it('bounds returned candidates and reads only the first catalog page', async () => {
  const variants = Array.from({ length: 30 }, (_, i) => ({
    ...product.variants[0],
    id: `gid://shopify/ProductVariant/${123 + i}`,
  }));
  const f = fakeContext({ [endpoint]: { body: JSON.stringify(rpc([{ ...product, variants }])) } });
  const result = await searchUcp(input, f.context);
  expect(result.kind === 'results' && result.candidates.length).toBe(10);
  expect(f.sent).toHaveLength(1);
});

it('takes a product link of up to 2,048 characters, and none that is longer', async () => {
  const link = (length: number) => `${origin}/products/beans?ref=`.padEnd(length, 'x');
  const urls = async (url: string, own?: string) => {
    const variants = [{ ...product.variants[0], ...(own === undefined ? {} : { url: own }) }];
    const result = await searchUcp(
      input,
      reply(JSON.stringify(rpc([{ ...product, url, variants }]))),
    );
    return result.kind === 'results' ? result.candidates.map((c) => c.url) : result.kind;
  };
  expect(await urls(link(2048))).toHaveLength(1);
  expect(await urls(link(2049))).toEqual([]);
  expect(await urls(link(2049), product.url)).toEqual([candidate.url]);
  expect(await urls(product.url, link(2049))).toEqual([]);
});

it('reads many variants that share the link of their product in time in proportion to them', async () => {
  const row = product.variants[0];
  const variants = [...Array.from({ length: 40_000 }, () => ({})), row, row];
  const url = `${origin}/products/beans?ref=`.padEnd(2048, 'é');
  const context = reply(JSON.stringify(rpc([{ ...product, url, variants }])));
  const spent = process.threadCpuUsage();
  const result = await searchUcp(input, context);
  const { user, system } = process.threadCpuUsage(spent);
  expect((user + system) / 1_000).toBeLessThan(1_000);
  const plain = new URL(url.replace('/products/', '/en-ca/products/')).href;
  expect(result).toMatchObject({
    kind: 'results',
    candidates: [
      { url: plain, sku: null, variant: {} },
      { url: `${plain}&variant=123`, sku: 'FT-12OZ', variant: { 'Bag size': '12 oz' } },
    ],
  });
});

it.each([
  ['Anker <b>737</b> Power Bank', 'Anker 737 Power Bank'],
  ['Anker &lt;b&gt;737&lt;/b&gt;', 'Anker &lt;b&gt;737&lt;/b&gt;'],
])('gives the title %s as the reader does', async (title, text) => {
  const answer = JSON.stringify(rpc([{ ...product, title }]));
  expect(await searchUcp(input, reply(answer))).toMatchObject({ candidates: [{ title: text }] });
});
