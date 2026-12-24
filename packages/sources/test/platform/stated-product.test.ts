// What a platform's product endpoint says of the product it answered with (`StatedProduct`, S§5.8
// "Another product at the listing's address"): the platform's own product id, its variants' ids and
// SKUs, its title and its address, with every outcome that follows a product, read or not.
import { describe, expect, it } from 'vitest';
import { magentoReader, magentoRequestUrl } from '../../src/platform/magento.ts';
import { shopifyReader } from '../../src/platform/shopify.ts';
import { WOO_STORE_API, wooReader } from '../../src/platform/woo.ts';
import type { ReaderOutcome, StoreHints } from '../../src/read/contract.ts';
import { fakeContext, request } from './fake.ts';

const HOST = 'https://shop.example.com';
const store = (platform: StoreHints['platform'], marketPrefix = ''): StoreHints => ({
  platform,
  marketPrefix,
  country: 'CA',
  baseCurrency: 'CAD',
  locale: null,
});
const productOf = (outcome: ReaderOutcome) =>
  outcome.kind === 'not_applicable' ? 'not_applicable' : outcome.product;

describe('Shopify', () => {
  const body = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
      id: 8800,
      handle: 'widget',
      title: ' Widget  Pro ',
      options: ['Size'],
      variants: [
        { id: 11, sku: 'W-1', title: 'S', option1: 'S', price: 5000, available: true },
        { id: 12, sku: '', title: 'M', option1: 'M', price: 6000, available: true },
      ],
      ...over,
    });
  const CAD = ['cart_currency=CAD; path=/'];
  const PRODUCT = {
    id: '8800',
    variantIds: ['11', '12'],
    skus: ['W-1'],
    title: 'Widget Pro',
    url: `${HOST}/products/widget`,
  };
  const read = (
    reply: Parameters<typeof fakeContext>[0][string],
    url = `${HOST}/products/widget`,
  ) =>
    shopifyReader.read(
      request(url, { store: store('shopify') }),
      fakeContext({ [`${HOST}/products/widget.js`]: reply }).context,
    );

  it('states the product with a read and with a refusal', async () => {
    const priced = await read({ body: body(), setCookies: CAD });
    expect(priced.kind).toBe('read');
    expect(productOf(priced)).toEqual(PRODUCT);
    const refused = await read(
      { body: body(), setCookies: CAD },
      `${HOST}/products/widget?variant=99`,
    );
    expect(refused).toMatchObject({ kind: 'no_read', reason: 'variant_not_found' });
    expect(productOf(refused)).toEqual(PRODUCT);
  });

  it('states where the answer came from, by the handle the product states', async () => {
    const moved = { finalUrl: `${HOST}/products/gadget.js`, setCookies: CAD };
    expect(productOf(await read({ ...moved, body: body({ handle: 'gadget' }) }))).toMatchObject({
      url: `${HOST}/products/gadget`,
    });
    // With no handle in the answer, the address it came from.
    expect(productOf(await read({ ...moved, body: body({ handle: undefined }) }))).toMatchObject({
      url: `${HOST}/products/gadget`,
    });
    const market = await read({
      body: body(),
      setCookies: CAD,
      finalUrl: `${HOST}/en-us/products/widget.js`,
    });
    expect(market).toMatchObject({ kind: 'no_read', reason: 'converted_currency' });
    expect(productOf(market)).toMatchObject({ id: '8800', url: `${HOST}/en-us/products/widget` });
  });

  it('states no id where the answer has none, and no product where it states none', async () => {
    const reply = (text: string) => read({ body: text, setCookies: CAD });
    expect(productOf(await reply(body({ id: undefined })))).toMatchObject({ id: null });
    for (const none of ['<!doctype html><p>Hello', '{}', body({ variants: [] })])
      expect(productOf(await reply(none)), none).toBe('not_applicable');
  });

  it('keeps it through steering, taken or failed', async () => {
    const js = `${HOST}/products/widget.js`;
    const usd = { body: body(), setCookies: ['cart_currency=USD; path=/'] };
    const asked = request(`${HOST}/products/widget?variant=11`, {
      store: store('shopify'),
      listingCurrency: 'CAD',
    });
    const steered = await shopifyReader.read(
      asked,
      fakeContext({ [js]: usd, [`${js}?currency=CAD`]: { body: body(), setCookies: CAD } }).context,
    );
    expect(steered).toMatchObject({ kind: 'read', read: { currency: 'CAD' } });
    expect(productOf(steered)).toEqual(PRODUCT);
    const failed = await shopifyReader.read(
      asked,
      fakeContext({ [js]: usd, [`${js}?currency=CAD`]: { status: 503 } }).context,
    );
    expect(failed).toMatchObject({ kind: 'no_read', reason: 'fetch_failed', final: true });
    expect(productOf(failed)).toEqual(PRODUCT);
  });
});

describe('WooCommerce', () => {
  const item = (over: Record<string, unknown> = {}) => ({
    id: 40,
    name: 'Tent',
    slug: 'tent',
    type: 'simple',
    sku: 'T-1',
    is_in_stock: true,
    is_purchasable: true,
    prices: {
      price: '5000',
      regular_price: '5000',
      currency_code: 'CAD',
      currency_minor_unit: 2,
    },
    ...over,
  });
  const read = (url: string, api: string, answer: unknown) =>
    wooReader.read(
      request(url, { store: store('woo') }),
      fakeContext({ [`${HOST}${WOO_STORE_API}${api}`]: { body: JSON.stringify(answer) } }).context,
    );
  const TENT = `${HOST}/product/tent/`;

  it('states the post, and its variations as its variants', async () => {
    expect(productOf(await read(TENT, '?slug=tent', [item()]))).toEqual({
      id: '40',
      variantIds: [],
      skus: ['T-1'],
      title: 'Tent',
      url: TENT,
    });
    const variable = item({
      type: 'variable',
      variations: [
        { id: 41, attributes: [{ name: 'Size', value: 's' }] },
        { id: 42, attributes: [{ name: 'Size', value: 'm' }] },
      ],
    });
    const outcome = await read(TENT, '?slug=tent', [variable]);
    expect(outcome).toMatchObject({ kind: 'no_read', reason: 'variant_not_found' });
    expect(productOf(outcome)).toMatchObject({ id: '40', variantIds: ['41', '42'] });
  });

  it("states a variation asked for by its own id as its parent's", async () => {
    const variation = item({ id: 41, parent: 40, type: 'variation' });
    expect(productOf(await read(`${HOST}/?p=41`, '/41', variation))).toMatchObject({
      id: '40',
      variantIds: ['41'],
    });
    // A product of its own states the parent 0.
    expect(
      productOf(await read(`${HOST}/?p=40`, '/40', item({ parent: 0, type: 'simple' }))),
    ).toMatchObject({ id: '40', variantIds: [] });
  });

  it('states none where the store knows none by the slug', async () => {
    expect(productOf(await read(TENT, '?slug=tent', []))).toBe('not_applicable');
  });
});

describe('Magento', () => {
  const price = {
    regular_price: { value: 50, currency: 'CAD' },
    final_price: { value: 50, currency: 'CAD' },
  };
  const variant = (id: number, label: string) => ({
    attributes: [{ code: 'size', label }],
    product: {
      id,
      sku: `T-${label}`,
      stock_status: 'IN_STOCK',
      price_range: { minimum_price: price },
    },
  });
  const read = (over: Record<string, unknown>) =>
    magentoReader.read(
      request(`${HOST}/tent.html`, { store: store('magento') }),
      fakeContext({
        [magentoRequestUrl(HOST, { urlKey: 'tent' })]: {
          body: JSON.stringify({
            data: {
              products: {
                items: [
                  {
                    __typename: 'SimpleProduct',
                    id: 60,
                    name: 'Tent',
                    sku: 'T',
                    url_key: 'tent',
                    stock_status: 'IN_STOCK',
                    price_range: { minimum_price: price, maximum_price: price },
                    ...over,
                  },
                ],
              },
              currency: { base_currency_code: 'CAD' },
            },
          }),
        },
      }).context,
    );

  it("states the entity, and a configurable product's variants", async () => {
    const simple = await read({});
    expect(simple.kind).toBe('read');
    expect(productOf(simple)).toEqual({
      id: '60',
      variantIds: [],
      skus: ['T'],
      title: 'Tent',
      url: `${HOST}/tent.html`,
    });
    const configurable = await read({
      __typename: 'ConfigurableProduct',
      configurable_options: [{ attribute_code: 'size', label: 'Size' }],
      variants: [variant(61, 'S'), variant(62, 'M')],
    });
    expect(configurable).toMatchObject({
      kind: 'read',
      read: { identifiers: { externalId: '61' } },
    });
    expect(productOf(configurable)).toMatchObject({
      id: '60',
      variantIds: ['61', '62'],
      skus: ['T', 'T-S', 'T-M'],
    });
  });
});
