import { expect, it } from 'vitest';
import { searchMagento } from '../../src/directory/search.ts';
import { fakeContext, MARKET_CA } from '../platform/fake.ts';

const input = {
  origin: 'https://shop.example',
  marketPrefix: '/ca',
  query: 'test "jacket"',
  market: MARKET_CA,
  magentoGeneration: 2 as const,
};

it('uses one scoped GraphQL GET and a returned store rewrite', async () => {
  const items = [
    {
      name: 'Test Jacket',
      sku: 'TJ02',
      url_rewrites: [{ url: 'https://other.example/x' }, { url: 'test-jacket.p' }],
    },
    { name: 'Key alone', url_key: 'no-suffix-given' },
    { name: 'Outside market', url_rewrites: [{ url: '/other/item' }] },
  ];
  const result = await searchMagento(input, {
    now: Date.now,
    get(request) {
      const url = new URL(request.url);
      expect(request.rung).toBe('api');
      expect(url.origin + url.pathname).toBe(input.origin + '/ca/graphql');
      expect(JSON.parse(url.searchParams.get('variables') ?? '')).toEqual({ term: input.query });
      expect(url.searchParams.get('query')).toContain('products(search: $term');
      return fakeContext({
        [request.url]: { body: JSON.stringify({ data: { products: { items } } }) },
      }).context.get(request);
    },
  });
  expect(result).toEqual({
    kind: 'results',
    candidates: [
      {
        url: 'https://shop.example/ca/test-jacket.p',
        storeHost: 'shop.example',
        marketPrefix: '/ca',
        title: 'Test Jacket',
        sku: 'TJ02',
        brand: null,
        gtin: null,
        mpn: null,
        variant: {},
      },
    ],
  });
});

it('skips Magento 1 and preserves a typed HTTP failure', async () => {
  const { context, sent } = fakeContext({});
  expect(await searchMagento({ ...input, magentoGeneration: 1 }, context)).toEqual({
    kind: 'unsupported',
  });
  expect(sent).toHaveLength(0);
  expect(
    await searchMagento(input, {
      now: Date.now,
      get(request) {
        return fakeContext({ [request.url]: { status: 429 } }).context.get(request);
      },
    }),
  ).toEqual({
    kind: 'fetch_failed',
    outcome: { kind: 'rate_limited', rung: 'api', retryAfterMs: 30000 },
  });
});

it.each([
  ['Anker <b>737</b> Power Bank', 'Anker 737 Power Bank'],
  ['Anker &lt;b&gt;737&lt;/b&gt;', 'Anker &lt;b&gt;737&lt;/b&gt;'],
])('gives the title %s as the reader does', async (name, text) => {
  const items = [{ name, url_rewrites: [{ url: 'anker-737.html' }] }];
  const body = JSON.stringify({ data: { products: { items } } });
  expect(
    await searchMagento(input, {
      now: Date.now,
      get: (request) => fakeContext({ [request.url]: { body } }).context.get(request),
    }),
  ).toMatchObject({ candidates: [{ title: text }] });
});

// www.bmr.ca, HTTP 200: `url_rewrites` in all six searches of 2026-12-01, `url_key` on 2026-12-24.
const noField = (field: string, type = 'ProductInterface') => ({
  message: `Cannot query field "${field}" on type "${type}".`,
  locations: [{ line: 1, column: 106 }],
});
/** What the search makes of one GraphQL answer, and how many requests it sent. */
async function answered(body: unknown) {
  let requests = 0;
  const result = await searchMagento(input, {
    now: Date.now,
    get(request) {
      requests += 1;
      return fakeContext({ [request.url]: { body: JSON.stringify(body) } }).context.get(request);
    },
  });
  return { result, requests };
}

it.each<[string, unknown]>([
  ['url_rewrites', { errors: [noField('url_rewrites')] }],
  ['url_key', { errors: [noField('url_key')] }],
  ['every field it lacks', { errors: [noField('sku'), noField('url_rewrites')] }],
])('is unsupported when the shop has no field %s, after one request', async (_, body) => {
  expect(await answered(body)).toEqual({ result: { kind: 'unsupported' }, requests: 1 });
});

it('reads an answer that lists its products beside an empty list of errors', async () => {
  const items = [{ name: 'Drill', url_rewrites: [{ url: 'drill.html' }] }];
  expect(await answered({ errors: [], data: { products: { items } } })).toMatchObject({
    result: { kind: 'results', candidates: [{ url: 'https://shop.example/ca/drill.html' }] },
    requests: 1,
  });
});

const rewrites = noField('url_rewrites');
const long = 'x'.repeat(65);
it.each<[string, unknown]>([
  ['another error', [{ message: 'Internal server error' }]],
  ['another error after a missing field', [rewrites, { message: 'Internal server error' }]],
  ['another error before a missing field', [{ message: 'Internal server error' }, rewrites]],
  ['an error with no message', [rewrites, {}]],
  ['an error that is not an object', [rewrites, 'Cannot query field']],
  ['words before the sentence', [{ message: `Debug: ${rewrites.message}` }]],
  ['words after the sentence', [{ message: `${rewrites.message} Did you mean "url"?` }]],
  ['a line after the sentence', [{ message: `${rewrites.message}\n` }]],
  ['a field that is no name', [noField('url rewrites')]],
  ['a field name over 64 characters', [noField(long)]],
  ['a field missing from another type', [noField('products', 'Query')]],
])('stays an invalid response on %s', async (_, errors) => {
  expect(await answered({ errors })).toEqual({
    result: { kind: 'invalid_response' },
    requests: 1,
  });
});

it.each<[string, unknown]>([
  ['products', { products: { items: [{ name: 'Drill', url_rewrites: [{ url: 'drill.html' }] }] } }],
  ['an empty list', { products: { items: [] } }],
  ['no list', { products: null }],
  ['nothing in it', null],
])('stays an invalid response when data with %s comes with the errors', async (_, data) => {
  const { result } = await answered({ errors: [rewrites], data });
  expect(result).toEqual({ kind: 'invalid_response' });
});
