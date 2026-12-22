// The Shopify platform reader: `/products/<handle>.js` under the storefront's market prefix, the
// selected variant's price only, and a currency the platform itself states (S§2.2, S§2.3, S§5.2).
import { describe, expect, it } from 'vitest';
import { parseShopifyProductUrl, shopifyReader } from '../../src/platform/shopify.ts';
import type { StoreHints } from '../../src/read/contract.ts';
import {
  fakeContext as answering,
  expectNoRead,
  expectRead,
  expectValidOutcome,
  fixture,
  type Reply,
  request,
} from './fake.ts';

/**
 * These tests are about reading, not steering (shopify-steering.test.ts): their store ignores
 * Shopify's `?currency=`, so an unscripted URL with it answers as the same URL without it, and a
 * read in another currency than the market's keeps it (steering ends definitive).
 */
function fakeContext(routes: Readonly<Record<string, Reply>>) {
  const unsteered = (key: string): string | null => {
    const url = URL.parse(key);
    if (url === null || !url.searchParams.has('currency')) return null;
    url.searchParams.delete('currency');
    return Object.hasOwn(routes, url.href) ? url.href : null;
  };
  return answering(
    new Proxy(routes, {
      getOwnPropertyDescriptor(target, key) {
        const own = Reflect.getOwnPropertyDescriptor(target, key);
        if (own !== undefined || typeof key !== 'string') return own;
        const base = unsteered(key);
        return base === null
          ? undefined
          : { value: target[base], writable: false, enumerable: true, configurable: true };
      },
      get(target, key, receiver) {
        if (typeof key === 'string' && !Object.hasOwn(target, key)) {
          const base = unsteered(key);
          if (base !== null) return target[base];
        }
        return Reflect.get(target, key, receiver);
      },
    }),
  );
}

const SHOP = 'https://shop.example.com';
const PLA = fixture('shopify/pla-pro.js.json');
const SSD = fixture('shopify/ssd-capacity.js.json');
const SINGLE = fixture('shopify/single-variant.js.json');

function cookie(code: string): string {
  return `cart_currency=${code}; path=/; expires=Wed, 09 Dec 2026 12:00:00 GMT; SameSite=Lax`;
}

function js(body: string, currency: string | null = 'CAD'): Reply {
  return {
    body,
    contentType: 'text/javascript; charset=utf-8',
    setCookies: currency === null ? [] : [cookie(currency)],
  };
}

const cart = (currency: string): Reply => ({
  body: JSON.stringify({ note: null, item_count: 0, items: [], total_price: 0, currency }),
});

function hints(extra: Partial<StoreHints> = {}): StoreHints {
  return {
    platform: 'shopify',
    marketPrefix: '',
    country: null,
    baseCurrency: 'unknown',
    locale: null,
    ...extra,
  };
}

describe('parseShopifyProductUrl', () => {
  it.each([
    [`${SHOP}/products/pla-pro`, '', 'pla-pro', null],
    [`${SHOP}/en-ca/products/pla-pro?variant=2`, '/en-ca', 'pla-pro', '2'],
    [`${SHOP}/collections/filament/products/pla-pro`, '', 'pla-pro', null],
    [`${SHOP}/fr-ca/collections/filament/products/pla-pro/`, '/fr-ca', 'pla-pro', null],
    [`${SHOP}/de/products/pla-pro`, '/de', 'pla-pro', null],
  ])('reads %s', (url, prefix, handle, variant) => {
    const parsed = parseShopifyProductUrl(url);
    expect(parsed?.localePrefix).toBe(prefix);
    expect(parsed?.handle).toBe(handle);
    expect(parsed?.urlVariant ?? null).toBe(variant);
  });

  it.each([
    `${SHOP}/collections/filament`,
    `${SHOP}/products/`,
    `${SHOP}/pages/products/pla-pro`,
    `${SHOP}/products/pla-pro/reviews`,
    'ftp://shop.example.com/products/pla-pro',
    'not a url',
  ])('is not a product path: %s', (url) => {
    expect(parseShopifyProductUrl(url)).toBeNull();
  });
});

describe('shopifyReader.applies', () => {
  it('applies to a product path on a Shopify store, with or without market and collection prefixes', () => {
    for (const path of ['/products/x', '/en-ca/products/x', '/collections/c/products/x']) {
      expect(shopifyReader.applies(request(SHOP + path, { store: hints() }))).toBe(true);
    }
    expect(shopifyReader.applies(request(`${SHOP}/collections/c`, { store: hints() }))).toBe(false);
  });

  it('applies on a product path when the platform is unknown: the probe is one request', () => {
    expect(shopifyReader.applies(request(`${SHOP}/products/x`))).toBe(true);
    expect(
      shopifyReader.applies(
        request(`${SHOP}/products/x`, { store: hints({ platform: 'unknown' }) }),
      ),
    ).toBe(true);
  });

  it('does not apply when the directory names another platform', () => {
    for (const platform of ['woo', 'magento', 'bigcommerce', 'wix', 'other'] as const) {
      expect(
        shopifyReader.applies(request(`${SHOP}/products/x`, { store: hints({ platform }) })),
      ).toBe(false);
    }
  });
});

describe('shopifyReader.read: variants', () => {
  it('prices the variant the URL selects, with the currency from the response cookie', async () => {
    const { context, sent } = fakeContext({ [`${SHOP}/products/pla-pro.js`]: js(PLA) });
    const read = expectRead(
      await shopifyReader.read(request(`${SHOP}/products/pla-pro?variant=2`), context),
    );
    expect(read.currency).toBe('CAD');
    expect(read.sticker).toBe(3499);
    expect(read.availability).toBe('out');
    expect(read.identifiers).toEqual({
      brand: null,
      gtin: null,
      mpn: null,
      sku: 'PLA-RD',
      externalId: '2',
    });
    expect(read.variant).toEqual({ Color: 'Red' });
    expect(read.referenceClaimed).toBeNull();
    // The cookie on the product response answered the currency: no /cart.js request.
    expect(sent.map((s) => s.url)).toEqual([`${SHOP}/products/pla-pro.js`]);
    expect(sent[0]?.rung).toBe('api');
  });

  it('with several variants and none selected, the cheapest is taken by default and says so', async () => {
    // Known failure of the predecessor: it quoted the cheapest available variant for any request.
    // The owner's ruling of 2026-11-29 makes the cheapest the plain product's price only when
    // nothing names a variant, and the read says it was chosen by default (S§5.2).
    // In stock wins over a cheaper sold-out variant with no restock date (owner, 2026-11-29).
    const { context, sent } = fakeContext({ [`${SHOP}/products/pla-pro.js`]: js(PLA) });
    const read = expectRead(await shopifyReader.read(request(`${SHOP}/products/pla-pro`), context));
    expect(read.sticker).toBe(3699);
    expect(read.variants?.byDefault).toBe(true);
    expect(read.variants?.chosen?.selector).toEqual({ variantId: '1' });
    expect(sent).toHaveLength(1);
    // A URL that names a variant the product lacks is still refused, never the cheapest.
    const asked = fakeContext({ [`${SHOP}/products/pla-pro.js`]: js(PLA) });
    const outcome = expectNoRead(
      await shopifyReader.read(request(`${SHOP}/products/pla-pro?id=9`), asked.context),
    );
    expect(outcome.reason).toBe('variant_not_found');
    expect(outcome.fetch).toBeNull();
    expect(outcome.candidates.map((c) => c.value).join(' | ')).toContain('3699');
    expect(outcome.candidates.map((c) => c.value).join(' | ')).toContain('3499');
  });

  it('prices the requested higher-capacity variant, not the cheapest option', async () => {
    const { context } = fakeContext({ [`${SHOP}/products/example-nvme-ssd.js`]: js(SSD, 'USD') });
    const read = expectRead(
      await shopifyReader.read(
        request(`${SHOP}/products/example-nvme-ssd`, {
          variant: { options: { capacity: '2tb', Heatsink: 'No' } },
        }),
        context,
      ),
    );
    expect(read.currency).toBe('USD');
    expect(read.sticker).toBe(15999);
    expect(read.variant).toEqual({ Capacity: '2TB', Heatsink: 'No' });
    expect(read.identifiers.externalId).toBe('44000000000002');
    // compare_at_price equal to the price is no claim of a reduction.
    expect(read.referenceClaimed).toBeNull();
  });

  it('selects by SKU and by variant id', async () => {
    const routes = { [`${SHOP}/products/example-nvme-ssd.js`]: js(SSD, 'USD') };
    const bySku = expectRead(
      await shopifyReader.read(
        request(`${SHOP}/products/example-nvme-ssd`, { variant: { sku: 'ssd-2t-hs' } }),
        fakeContext(routes).context,
      ),
    );
    expect(bySku.sticker).toBe(17999);
    const byId = expectRead(
      await shopifyReader.read(
        request(`${SHOP}/products/example-nvme-ssd`, { variant: { variantId: '44000000000001' } }),
        fakeContext(routes).context,
      ),
    );
    expect(byId.sticker).toBe(9999);
    expect(byId.referenceClaimed).toBe(11999);
  });

  it('refuses a selector that matches several variants or none', async () => {
    const routes = { [`${SHOP}/products/example-nvme-ssd.js`]: js(SSD, 'USD') };
    const partial = expectNoRead(
      await shopifyReader.read(
        request(`${SHOP}/products/example-nvme-ssd`, { variant: { options: { Capacity: '2TB' } } }),
        fakeContext(routes).context,
      ),
    );
    expect(partial.reason).toBe('variant_not_found');
    const none = expectNoRead(
      await shopifyReader.read(
        request(`${SHOP}/products/example-nvme-ssd`, { variant: { options: { Capacity: '8TB' } } }),
        fakeContext(routes).context,
      ),
    );
    expect(none.reason).toBe('variant_not_found');
    const unknownOption = expectNoRead(
      await shopifyReader.read(
        request(`${SHOP}/products/example-nvme-ssd`, {
          variant: { options: { Capacity: '2TB', Heatsink: 'No', Colour: 'Black' } },
        }),
        fakeContext(routes).context,
      ),
    );
    expect(unknownOption.reason).toBe('variant_not_found');
  });

  it('the selector wins over the URL variant', async () => {
    const { context } = fakeContext({ [`${SHOP}/products/pla-pro.js`]: js(PLA) });
    const read = expectRead(
      await shopifyReader.read(
        request(`${SHOP}/products/pla-pro?variant=2`, { variant: { sku: 'PLA-BK' } }),
        context,
      ),
    );
    expect(read.sticker).toBe(3699);
  });

  it('refuses a URL variant that is not in the product', async () => {
    const { context } = fakeContext({ [`${SHOP}/products/pla-pro.js`]: js(PLA) });
    const outcome = expectNoRead(
      await shopifyReader.read(request(`${SHOP}/products/pla-pro?variant=999`), context),
    );
    expect(outcome.reason).toBe('variant_not_found');
  });

  it('reads a single-variant product with no selector, and no options for Default Title', async () => {
    const { context } = fakeContext({ [`${SHOP}/products/red-rain-coat.js`]: js(SINGLE, 'USD') });
    const read = expectRead(
      await shopifyReader.read(request(`${SHOP}/products/red-rain-coat`), context),
    );
    expect(read.sticker).toBe(12900);
    expect(read.variant).toEqual({});
    expect(read.title).toBe('Red Rain Coat');
    expect(read.identifiers.sku).toBeNull();
    expect(read.availability).toBe('in');
  });

  it('keeps compare_at_price above the price as a claim, and its barcode as a GTIN', async () => {
    const { context } = fakeContext({ [`${SHOP}/products/pla-pro.js`]: js(PLA) });
    const read = expectRead(
      await shopifyReader.read(request(`${SHOP}/products/pla-pro?variant=1`), context),
    );
    expect(read.sticker).toBe(3699);
    expect(read.referenceClaimed).toBe(4299);
    expect(read.identifiers.gtin).toBe('0012345678905');
    const values = read.candidates.map((c) => c.value);
    expect(values.some((v) => v.includes('3699'))).toBe(true);
    expect(values.some((v) => v.includes('4299'))).toBe(true);
  });

  it('bounds the work on a product with 10,000 variants', async () => {
    const variants = Array.from({ length: 10_000 }, (_, i) => ({
      id: i + 1,
      title: `V${i + 1}`,
      option1: `V${i + 1}`,
      sku: `SKU-${i + 1}`,
      available: true,
      price: 1000 + i,
    }));
    const body = JSON.stringify({
      id: 1,
      title: 'Many',
      handle: 'many',
      options: ['Size'],
      variants,
    });
    const { context } = fakeContext({ [`${SHOP}/products/many.js`]: js(body, 'USD') });
    const started = performance.now();
    const read = expectRead(
      await shopifyReader.read(request(`${SHOP}/products/many?variant=9999`), context),
    );
    expect(read.sticker).toBe(1000 + 9998);
    expect(read.variants?.seen.length).toBe(100);
    // None selected: the cheapest of the 10,000 by default, the list of variants seen bounded.
    const none = expectRead(await shopifyReader.read(request(`${SHOP}/products/many`), context));
    expect(none.sticker).toBe(1000);
    expect(none.variants?.seen.length).toBe(100);
    expect(none.candidates.length).toBeLessThanOrEqual(20);
    const unknown = expectNoRead(
      await shopifyReader.read(request(`${SHOP}/products/many?variant=0`), context),
    );
    expect(unknown.reason).toBe('variant_not_found');
    expect(unknown.candidates.length).toBeLessThanOrEqual(20);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe('shopifyReader.read: currency', () => {
  const REAL_JS = fixture('shopify/real-jpy.js.json');
  const REAL_JSON = fixture('shopify/real-jpy.json.json');
  const AVIOT = 'https://shop.aviot.jp/products/te-v1r-ad2';

  it('reads a real zero-decimal answer: .js 2288000 is ¥22,880 (real answer, 2026-11-24)', async () => {
    const { context, sent } = fakeContext({ [`${AVIOT}.js`]: js(REAL_JS, 'JPY') });
    const read = expectRead(await shopifyReader.read(request(AVIOT), context));
    expect(read.currency).toBe('JPY');
    expect(read.sticker).toBe(22880);
    expect(read.variant).toEqual({});
    expect(read.identifiers.sku).toBe('TE-V1R-AD2');
    // The cookie answered the currency: no follow-up. The one more request is the steering to the
    // market's CAD (S§5.2 "Currency steering"), which this store does not answer: JPY stands.
    expect(sent.map((s) => s.url)).toEqual([`${AVIOT}.js`, `${AVIOT}.js?currency=CAD`]);
    expect(read.steering).toMatchObject({ target: 'CAD', stated: 'JPY', outcome: 'failed' });
  });

  it('with no cookie, the .json view states the currency beside a price that agrees with .js', async () => {
    // The same session's real .json answer: "22880" JPY for the variant whose .js says 2288000.
    const { context, sent } = fakeContext({
      [`${AVIOT}.js`]: js(REAL_JS, null),
      [`${AVIOT}.json`]: { body: REAL_JSON },
    });
    const read = expectRead(await shopifyReader.read(request(AVIOT), context));
    expect(read.currency).toBe('JPY');
    expect(read.sticker).toBe(22880);
    // Then the steering to CAD, unanswered here (S§5.2 "Currency steering").
    expect(sent.map((s) => s.url)).toEqual([
      `${AVIOT}.js`,
      `${AVIOT}.json`,
      `${AVIOT}.js?currency=CAD`,
      `${AVIOT}.json?currency=CAD`,
    ]);
    expect(read.steering?.outcome).toBe('failed');
  });

  it('a .json view whose price disagrees with .js is not believed, and /cart.js is not asked', async () => {
    const { context, sent } = fakeContext({
      [`${AVIOT}.js`]: js(REAL_JS, null),
      [`${AVIOT}.json`]: { body: REAL_JSON.replace('"22880"', '"23000"') },
      'https://shop.aviot.jp/cart.js': cart('JPY'),
    });
    const read = expectRead(await shopifyReader.read(request(AVIOT), context));
    expect(read.currency).toBe('unknown');
    expect(read.sticker).toBeNull();
    expect(sent).toHaveLength(2);
  });

  // A one-variant product read under the /en-ca market, for the follow-up cases below.
  const COFFEE = `${SHOP}/en-ca/products/coffee`;
  const product = (variant: object) =>
    JSON.stringify({
      id: 1,
      title: 'Coffee',
      handle: 'coffee',
      variants: [{ id: 123, available: true, ...variant }],
    });
  const viewOf = (variant: object, extra: Partial<Reply> = {}): Reply => ({
    body: JSON.stringify({ product: { variants: [{ id: 123, ...variant }] } }),
    ...extra,
  });
  const ca = () =>
    request(COFFEE, {
      store: hints({ marketPrefix: '/en-ca', country: 'CA', baseCurrency: 'CAD' }),
    });

  describe('a .json view with nothing to compare confirms no currency (S§5.2)', () => {
    // Found by the review of 2026-11-27: a .json variant stating price_currency and no price was
    // believed. The view's price "must agree with the .js figure"; with no figure on one side
    // there is no agreement, so the view is no evidence and the next source, /cart.js, is asked.
    it('a view variant with a currency and no price: /cart.js decides, and without it the currency stays unknown', async () => {
      const routes = {
        [`${COFFEE}.js`]: js(product({ price: 5000 }), null),
        [`${COFFEE}.json`]: viewOf({ price_currency: 'USD' }),
      };
      const alone = fakeContext(routes);
      const read = expectRead(await shopifyReader.read(ca(), alone.context));
      expect(read.currency).toBe('unknown');
      expect(read.sticker).toBeNull();
      expect(alone.sent.map((s) => s.url)).toEqual([
        `${COFFEE}.js`,
        `${COFFEE}.json`,
        `${SHOP}/en-ca/cart.js`,
      ]);

      const withCart = fakeContext({ ...routes, [`${SHOP}/en-ca/cart.js`]: cart('CAD') });
      const fromCart = expectRead(await shopifyReader.read(ca(), withCart.context));
      expect(fromCart.currency).toBe('CAD');
      expect(fromCart.sticker).toBe(5000);
    });

    it('a sold-out .js variant with no price asks neither the view nor /cart.js: its currency stays unknown', async () => {
      // Review of PR 49: /cart.js is a fallback only (Shopify's robots disallow it for agents,
      // S§5.2), and a currency gained for a read with no figure could become the listing's.
      const { context, sent } = fakeContext({
        [`${COFFEE}.js`]: js(product({ available: false }), null),
        [`${COFFEE}.json`]: viewOf({ price: '50.00', price_currency: 'USD' }),
        [`${SHOP}/en-ca/cart.js`]: cart('CAD'),
      });
      const read = expectRead(await shopifyReader.read(ca(), context));
      expect(read).toMatchObject({ currency: 'unknown', sticker: null, availability: 'out' });
      expect(sent.map((s) => s.url)).toEqual([`${COFFEE}.js`]);
    });

    it('a sold-out .js variant with no price keeps the currency the .js response’s own cookie states', async () => {
      const { context, sent } = fakeContext({
        [`${COFFEE}.js`]: js(product({ available: false }), 'CAD'),
      });
      const read = expectRead(await shopifyReader.read(ca(), context));
      expect(read).toMatchObject({ currency: 'CAD', sticker: null, availability: 'out' });
      expect(sent.map((s) => s.url)).toEqual([`${COFFEE}.js`]);
    });
  });

  describe('a follow-up answered from another market settles no currency (S§2.3, S§5.2)', () => {
    // Found by the review of 2026-11-27: the /en-ca listing's .json request was redirected to
    // /en-us/products/coffee.json, and that market's USD was taken for the /en-ca price. The
    // follow-ups count only when they answer from the same host and market prefix they asked.
    const agreeing = { price: '50.00', price_currency: 'USD' };

    it.each([
      ['another market', `${SHOP}/en-us/products/coffee.json`],
      ['the default market (no prefix)', `${SHOP}/products/coffee.json`],
      ['another host', 'https://shop.example.us/en-ca/products/coffee.json'],
    ])('a .json view redirected to %s is no evidence; /cart.js is asked', async (_name, final) => {
      const routes = {
        [`${COFFEE}.js`]: js(product({ price: 5000 }), null),
        [`${COFFEE}.json`]: viewOf(agreeing, { finalUrl: final }),
      };
      const alone = fakeContext(routes);
      const read = expectRead(await shopifyReader.read(ca(), alone.context));
      expect(read).toMatchObject({ currency: 'unknown', sticker: null });
      expect(alone.sent.map((s) => s.url)).toEqual([
        `${COFFEE}.js`,
        `${COFFEE}.json`,
        `${SHOP}/en-ca/cart.js`,
      ]);

      const withCart = fakeContext({ ...routes, [`${SHOP}/en-ca/cart.js`]: cart('CAD') });
      const fromCart = expectRead(await shopifyReader.read(ca(), withCart.context));
      expect(fromCart).toMatchObject({ currency: 'CAD', sticker: 5000 });
    });

    it('a /cart.js redirected to another market is no evidence either', async () => {
      const { context } = fakeContext({
        [`${COFFEE}.js`]: js(product({ price: 5000 }), null),
        [`${SHOP}/en-ca/cart.js`]: { ...cart('USD'), finalUrl: `${SHOP}/en-us/cart.js` },
      });
      const read = expectRead(await shopifyReader.read(ca(), context));
      expect(read).toMatchObject({ currency: 'unknown', sticker: null });
    });

    it.each([
      ['to www', COFFEE, `${SHOP.replace('://', '://www.')}/en-ca/products/coffee.json`],
      [
        'from www',
        `${SHOP.replace('://', '://www.')}/en-ca/products/coffee`,
        `${SHOP}/en-ca/products/coffee.json`,
      ],
    ])('a .json view redirected %s on the same store still counts', async (_name, url, final) => {
      // Review of PR 49: a store moving between its bare and its www host is the same store and
      // market; refusing it left stores without a cart_currency cookie unknown on every read.
      const { context, sent } = fakeContext({
        [`${url}.js`]: js(product({ price: 5000 }), null),
        [`${url}.json`]: viewOf({ price: '50.00', price_currency: 'CAD' }, { finalUrl: final }),
      });
      const read = expectRead(
        await shopifyReader.read(
          request(url, {
            store: hints({ marketPrefix: '/en-ca', country: 'CA', baseCurrency: 'CAD' }),
          }),
          context,
        ),
      );
      expect(read).toMatchObject({ currency: 'CAD', sticker: 5000 });
      expect(sent.map((s) => s.url)).toEqual([`${url}.js`, `${url}.json`]);
    });

    it('an http → https redirect of the .js and the .json is the same store and market', async () => {
      const plain = COFFEE.replace('https://', 'http://');
      const { context } = fakeContext({
        [`${plain}.js`]: { ...js(product({ price: 5000 }), null), finalUrl: `${COFFEE}.js` },
        [`${plain}.json`]: viewOf(
          { price: '50.00', price_currency: 'CAD' },
          { finalUrl: `${COFFEE}.json` },
        ),
      });
      const read = expectRead(
        await shopifyReader.read(
          request(plain, { store: hints({ marketPrefix: '/en-ca' }) }),
          context,
        ),
      );
      expect(read).toMatchObject({ currency: 'CAD', sticker: 5000 });
    });

    it('another subdomain of the store is another host: its answer is no evidence', async () => {
      const { context } = fakeContext({
        [`${COFFEE}.js`]: js(product({ price: 5000 }), null),
        [`${COFFEE}.json`]: viewOf(
          { price: '50.00', price_currency: 'USD' },
          { finalUrl: 'https://us.shop.example.com/en-ca/products/coffee.json' },
        ),
      });
      const read = expectRead(await shopifyReader.read(ca(), context));
      expect(read).toMatchObject({ currency: 'unknown', sticker: null });
    });

    it('a redirect within the same market prefix (a renamed handle) still counts', async () => {
      const { context } = fakeContext({
        [`${COFFEE}.js`]: js(product({ price: 5000 }), null),
        [`${COFFEE}.json`]: viewOf(
          { price: '50.00', price_currency: 'CAD' },
          { finalUrl: `${SHOP}/en-ca/products/coffee-beans.json` },
        ),
      });
      const read = expectRead(await shopifyReader.read(ca(), context));
      expect(read).toMatchObject({ currency: 'CAD', sticker: 5000 });
    });
  });

  describe('a .js answered from another market is refused (S§2.3)', () => {
    // Review of PR 49: only the follow-ups were checked. A product redirect /en-ca → /en-us sends
    // the .js (and the .json) to /en-us, while /en-ca/cart.js stays put and answers CAD: the
    // /en-us figure was stored as CAD 50.00. With the cookie the .js answer itself carries, the
    // /en-us price was stored as a USD read of the /en-ca listing. That figure is another
    // market's price list: the read is refused and the page is not asked to answer instead.
    const US_JS = `${SHOP}/en-us/products/coffee.js`;

    it('A: .js and .json redirected to /en-us, /en-ca/cart.js answering CAD: no read, no follow-up', async () => {
      const { context, sent } = fakeContext({
        [`${COFFEE}.js`]: { ...js(product({ price: 5000 }), null), finalUrl: US_JS },
        [`${COFFEE}.json`]: viewOf(
          { price: '50.00', price_currency: 'USD' },
          { finalUrl: `${SHOP}/en-us/products/coffee.json` },
        ),
        [`${SHOP}/en-ca/cart.js`]: cart('CAD'),
      });
      const outcome = expectNoRead(await shopifyReader.read(ca(), context));
      expect(outcome.reason).toBe('converted_currency');
      expect(outcome.detail).toContain('/en-us');
      expect(outcome.candidates.some((c) => c.value.includes('5000'))).toBe(true);
      expect(sent.map((s) => s.url)).toEqual([`${COFFEE}.js`]);
    });

    it('B: .js redirected to /en-us with its own cart_currency=USD cookie: no read', async () => {
      const { context, sent } = fakeContext({
        [`${COFFEE}.js`]: { ...js(product({ price: 5000 }), 'USD'), finalUrl: US_JS },
      });
      const outcome = expectNoRead(await shopifyReader.read(ca(), context));
      expect(outcome.reason).toBe('converted_currency');
      expect(sent.map((s) => s.url)).toEqual([`${COFFEE}.js`]);
    });

    it.each([
      ['the default market (no prefix)', `${SHOP}/products/coffee.js`],
      ['another host', 'https://shop.example.us/en-ca/products/coffee.js'],
    ])('a .js redirected to %s is refused the same way', async (_name, final) => {
      const { context } = fakeContext({
        [`${COFFEE}.js`]: { ...js(product({ price: 5000 }), 'CAD'), finalUrl: final },
      });
      expect(expectNoRead(await shopifyReader.read(ca(), context)).reason).toBe(
        'converted_currency',
      );
    });

    it('a .js redirected to the www host of the same store and market is read', async () => {
      const { context } = fakeContext({
        [`${COFFEE}.js`]: {
          ...js(product({ price: 5000 }), 'CAD'),
          finalUrl: `${SHOP.replace('://', '://www.')}/en-ca/products/coffee.js`,
        },
      });
      expect(expectRead(await shopifyReader.read(ca(), context))).toMatchObject({
        currency: 'CAD',
        sticker: 5000,
      });
    });
  });

  it('falls back to /cart.js under the same market prefix when neither cookie nor .json says', async () => {
    const { context, sent } = fakeContext({
      [`${SHOP}/en-ca/products/pla-pro.js`]: js(PLA, null),
      [`${SHOP}/en-ca/cart.js`]: cart('CAD'),
    });
    const read = expectRead(
      await shopifyReader.read(request(`${SHOP}/en-ca/products/pla-pro?variant=1`), context),
    );
    expect(read.currency).toBe('CAD');
    expect(read.sticker).toBe(3699);
    expect(sent.map((s) => s.url)).toEqual([
      `${SHOP}/en-ca/products/pla-pro.js`,
      `${SHOP}/en-ca/products/pla-pro.json`,
      `${SHOP}/en-ca/cart.js`,
    ]);
  });

  it('with no currency evidence the read keeps the figures as text and no amount', async () => {
    const { context } = fakeContext({ [`${SHOP}/products/pla-pro.js`]: js(PLA, null) });
    const read = expectRead(
      await shopifyReader.read(request(`${SHOP}/products/pla-pro?variant=1`), context),
    );
    expect(read.currency).toBe('unknown');
    expect(read.sticker).toBeNull();
    expect(read.referenceClaimed).toBeNull();
    expect(read.availability).toBe('in');
    expect(read.candidates.some((c) => c.value.includes('3699'))).toBe(true);
  });

  it('never guesses the currency from the host: a .ca storefront with no evidence stays unknown', async () => {
    const { context } = fakeContext({
      'https://shop.example.ca/products/pla-pro.js': js(PLA, null),
      'https://shop.example.ca/cart.js': { status: 500, body: '' },
    });
    const read = expectRead(
      await shopifyReader.read(
        request('https://shop.example.ca/products/pla-pro?variant=1', {
          store: hints({ country: 'CA', baseCurrency: 'CAD', locale: 'en-CA' }),
        }),
        context,
      ),
    );
    expect(read.currency).toBe('unknown');
  });

  it('reads the market the prefix names, even when it bills another currency than the base', async () => {
    // Known failure: the default market (USD 25.99) is a different price list from /en-ca
    // (CAD 36.99); reading the root or labelling the figure with the base currency is wrong.
    const { context, sent } = fakeContext({
      [`${SHOP}/en-ca/products/pla-pro.js`]: js(PLA, 'CAD'),
      [`${SHOP}/products/pla-pro.js`]: js(fixture('shopify/pla-pro-us.js.json'), 'USD'),
    });
    const read = expectRead(
      await shopifyReader.read(
        request(`${SHOP}/en-ca/products/pla-pro?variant=1`, {
          store: hints({ marketPrefix: '/en-ca', baseCurrency: 'USD', country: 'US' }),
        }),
        context,
      ),
    );
    expect(read.currency).toBe('CAD');
    expect(read.sticker).toBe(3699);
    expect(sent.map((s) => s.url)).toEqual([`${SHOP}/en-ca/products/pla-pro.js`]);
  });

  it("steers a root URL to the store's pinned market prefix", async () => {
    const { context, sent } = fakeContext({
      [`${SHOP}/en-ca/products/pla-pro.js`]: js(PLA, 'CAD'),
    });
    const read = expectRead(
      await shopifyReader.read(
        request(`${SHOP}/collections/filament/products/pla-pro?variant=1`, {
          store: hints({ marketPrefix: '/en-ca' }),
        }),
        context,
      ),
    );
    expect(read.currency).toBe('CAD');
    expect(sent[0]?.url).toBe(`${SHOP}/en-ca/products/pla-pro.js`);
  });

  it('a default-market price in USD read under no prefix is USD, the shop’s own price', async () => {
    const { context } = fakeContext({
      [`${SHOP}/products/pla-pro.js`]: js(fixture('shopify/pla-pro-us.js.json'), 'USD'),
    });
    const read = expectRead(await shopifyReader.read(request(`${SHOP}/products/pla-pro`), context));
    expect(read.currency).toBe('USD');
    expect(read.sticker).toBe(2599);
  });

  it('two different currencies in the cookies are no evidence', async () => {
    const { context, sent } = fakeContext({
      [`${SHOP}/products/pla-pro.js`]: { body: PLA, setCookies: [cookie('CAD'), cookie('USD')] },
    });
    const read = expectRead(
      await shopifyReader.read(request(`${SHOP}/products/pla-pro?variant=1`), context),
    );
    expect(read.currency).toBe('unknown');
    expect(sent).toHaveLength(1);
  });

  it('a cookie that clears cart_currency is not evidence', async () => {
    const { context } = fakeContext({
      [`${SHOP}/products/pla-pro.js`]: {
        body: PLA,
        setCookies: ['cart_currency=; path=/; max-age=0', 'cart_currency=USD; Max-Age=0'],
      },
      [`${SHOP}/cart.js`]: cart('CAD'),
    });
    const read = expectRead(
      await shopifyReader.read(request(`${SHOP}/products/pla-pro?variant=1`), context),
    );
    expect(read.currency).toBe('CAD');
  });

  it('a stated code that is not a listing currency leaves the currency unknown', async () => {
    const { context } = fakeContext({ [`${SHOP}/products/pla-pro.js`]: js(PLA, 'XXX') });
    const read = expectRead(
      await shopifyReader.read(request(`${SHOP}/products/pla-pro?variant=1`), context),
    );
    expect(read.currency).toBe('unknown');
  });

  it('reads a zero-decimal currency: the .js integers are hundredths of a yen', async () => {
    const { context } = fakeContext({
      [`${SHOP}/products/example-earphones.js`]: js(
        fixture('shopify/jpy-earphones.js.json'),
        'JPY',
      ),
    });
    const read = expectRead(
      await shopifyReader.read(request(`${SHOP}/products/example-earphones`), context),
    );
    expect(read.currency).toBe('JPY');
    expect(read.sticker).toBe(16500);
    expect(read.referenceClaimed).toBe(19800);
  });

  it('refuses a zero-decimal figure that is not a whole number of yen', async () => {
    const body = fixture('shopify/jpy-earphones.js.json').replaceAll('1650000', '1650050');
    const { context } = fakeContext({ [`${SHOP}/products/example-earphones.js`]: js(body, 'JPY') });
    const outcome = expectNoRead(
      await shopifyReader.read(request(`${SHOP}/products/example-earphones`), context),
    );
    expect(outcome.reason).toBe('unreadable_price');
    expect(outcome.candidates.some((c) => c.value.includes('1650050'))).toBe(true);
  });

  it('refuses a three-decimal currency: hundredths cannot be read as fils', async () => {
    const { context } = fakeContext({ [`${SHOP}/products/red-rain-coat.js`]: js(SINGLE, 'KWD') });
    const outcome = expectNoRead(
      await shopifyReader.read(request(`${SHOP}/products/red-rain-coat`), context),
    );
    expect(outcome.reason).toBe('unreadable_price');
    expect(outcome.detail).toContain('KWD');
  });
});

describe('shopifyReader.read: failures and hostile input', () => {
  it('a 404 on the .js endpoint is not_applicable: not Shopify, or not this product', async () => {
    const { context } = fakeContext({});
    expect(await shopifyReader.read(request(`${SHOP}/products/pla-pro`), context)).toEqual({
      kind: 'not_applicable',
    });
  });

  it('asks under the URL’s own market prefix; a headless store or a gone product 404s (2026-11-29)', async () => {
    // The re-read of the 48-hour sample, trimmed: anker.com/ca and ca.store.bambulab.com serve a
    // Next.js 404 page for the `.js` path (no Ajax API in front of their Shopify data), and
    // sail.ca, a Shopify storefront, answered 404 with an empty JSON body because the product is
    // gone (its page redirected to a collection).
    const cases = [
      [
        'https://www.anker.com/ca/products/a1695-anker-power-bank-25000mah-165w?variant=8323451584662',
        'https://www.anker.com/ca/products/a1695-anker-power-bank-25000mah-165w.js',
        { status: 404, contentType: 'text/html; charset=utf-8', body: '<!DOCTYPE html><html>' },
      ],
      [
        'https://ca.store.bambulab.com/products/a1-mini',
        'https://ca.store.bambulab.com/products/a1-mini.js',
        { status: 404, contentType: 'text/html; charset=utf-8', body: '<!DOCTYPE html><html>' },
      ],
      [
        'https://www.sail.ca/en-ca/products/the-north-face-wawona-6-tent-6-person-1493003?variant=56879252373664',
        'https://www.sail.ca/en-ca/products/the-north-face-wawona-6-tent-6-person-1493003.js',
        { status: 404, body: '', setCookies: [cookie('CAD')] },
      ],
    ] as const;
    for (const [url, asked, reply] of cases) {
      const { context, sent } = fakeContext({ [asked]: reply });
      expect(await shopifyReader.read(request(url), context)).toEqual({ kind: 'not_applicable' });
      expect(sent).toEqual([{ url: asked, rung: 'api' }]);
    }
  });

  it('any other failed fetch is fetch_failed with the outcome untouched', async () => {
    const wall = { kind: 'wall', rung: 'api', vendor: 'cloudflare', mode: 'challenge' } as const;
    const { context } = fakeContext({
      [`${SHOP}/products/pla-pro.js`]: { status: 403, body: '<html></html>', outcome: wall },
    });
    const outcome = expectNoRead(
      await shopifyReader.read(request(`${SHOP}/products/pla-pro`), context),
    );
    expect(outcome.reason).toBe('fetch_failed');
    expect(outcome.fetch).toEqual(wall);

    const limited = fakeContext({ [`${SHOP}/products/pla-pro.js`]: { status: 429 } });
    const second = expectNoRead(
      await shopifyReader.read(request(`${SHOP}/products/pla-pro`), limited.context),
    );
    expect(second.fetch).toEqual({ kind: 'rate_limited', rung: 'api', retryAfterMs: 30_000 });
  });

  it('a context that throws is a fetch failure, not a crash', async () => {
    const outcome = await shopifyReader.read(request(`${SHOP}/products/pla-pro`), {
      get: () => Promise.reject(new Error('boom')),
      now: () => 0,
    });
    expect(expectNoRead(outcome).reason).toBe('fetch_failed');
  });

  it.each([
    ['an HTML challenge served with 200', '<!DOCTYPE html><title>Just a moment...</title>'],
    ['truncated JSON', PLA.slice(0, 200)],
    ['JSON that is not a product', '{"products":[]}'],
    ['a product without variants', '{"id":1,"title":"x","variants":[]}'],
  ])('%s is not_applicable', async (_name, body) => {
    const { context } = fakeContext({ [`${SHOP}/products/pla-pro.js`]: js(body) });
    expect(await shopifyReader.read(request(`${SHOP}/products/pla-pro`), context)).toEqual({
      kind: 'not_applicable',
    });
  });

  it.each([
    ['a price as a word', '"abc"'],
    ['a fractional price', '36.99'],
    ['a negative price', '-3699'],
    ['a price in exponent form', '3.699e3'],
    ['an object', '{"amount":3699}'],
  ])('refuses %s as unreadable, never throwing', async (_name, price) => {
    const body = JSON.stringify(JSON.parse(SINGLE)).replace(
      '"price":12900,"compare',
      `"price":${price},"compare`,
    );
    expect(body).not.toBe(JSON.stringify(JSON.parse(SINGLE)));
    const { context } = fakeContext({ [`${SHOP}/products/red-rain-coat.js`]: js(body, 'USD') });
    const outcome = await shopifyReader.read(request(`${SHOP}/products/red-rain-coat`), context);
    expectValidOutcome(outcome);
    expect(outcome.kind).toBe('no_read');
    if (outcome.kind === 'no_read') expect(outcome.reason).toBe('unreadable_price');
  });

  it('a zero price is a placeholder, not a price', async () => {
    const body = SINGLE.replaceAll('12900', '0');
    const { context } = fakeContext({ [`${SHOP}/products/red-rain-coat.js`]: js(body, 'USD') });
    const outcome = expectNoRead(
      await shopifyReader.read(request(`${SHOP}/products/red-rain-coat`), context),
    );
    expect(outcome.reason).toBe('no_price');
  });

  it('a missing price on an available variant is no_price; on a sold-out one it is a stock read', async () => {
    const product = JSON.parse(SINGLE);
    delete product.variants[0].price;
    const missing = JSON.stringify(product);
    const { context } = fakeContext({ [`${SHOP}/products/red-rain-coat.js`]: js(missing, 'USD') });
    const outcome = expectNoRead(
      await shopifyReader.read(request(`${SHOP}/products/red-rain-coat`), context),
    );
    expect(outcome.reason).toBe('no_price');

    product.variants[0].available = false;
    const soldOut = JSON.stringify(product);
    const second = fakeContext({ [`${SHOP}/products/red-rain-coat.js`]: js(soldOut, 'USD') });
    const read = expectRead(
      await shopifyReader.read(request(`${SHOP}/products/red-rain-coat`), second.context),
    );
    expect(read.sticker).toBeNull();
    expect(read.availability).toBe('out');
  });

  it('reads a payload of several MB', async () => {
    const product = JSON.parse(SINGLE);
    product.description = 'x'.repeat(3_000_000);
    const { context } = fakeContext({
      [`${SHOP}/products/red-rain-coat.js`]: js(JSON.stringify(product), 'USD'),
    });
    const read = expectRead(
      await shopifyReader.read(request(`${SHOP}/products/red-rain-coat`), context),
    );
    expect(read.sticker).toBe(12900);
  });

  it('fields of the wrong type are read as unknown, never thrown on', async () => {
    const product = JSON.parse(SINGLE);
    product.title = { en: 'x' };
    product.variants[0].available = 'yes';
    product.variants[0].sku = 12;
    product.variants[0].compare_at_price = 'soon';
    product.options = 'Title';
    const { context } = fakeContext({
      [`${SHOP}/products/red-rain-coat.js`]: js(JSON.stringify(product), 'USD'),
    });
    const read = expectRead(
      await shopifyReader.read(request(`${SHOP}/products/red-rain-coat`), context),
    );
    expect(read.title).toBeNull();
    expect(read.availability).toBe('unknown');
    expect(read.identifiers.sku).toBeNull();
    expect(read.referenceClaimed).toBeNull();
    expect(read.sticker).toBe(12900);
  });
});

describe('shopifyReader.read: inline markup in the title', () => {
  const titled = async (title: string) => {
    const product = JSON.parse(SINGLE);
    product.title = title;
    const { context } = fakeContext({
      [`${SHOP}/products/red-rain-coat.js`]: js(JSON.stringify(product), 'USD'),
    });
    return expectRead(await shopifyReader.read(request(`${SHOP}/products/red-rain-coat`), context))
      .title;
  };

  it('removes the listed tags, and white space collapses as in any title', async () => {
    expect(await titled('Anker <b>737</b> Power Bank')).toBe('Anker 737 Power Bank');
    expect(await titled('Line one <br/> Line two')).toBe('Line one Line two');
  });

  it('decodes no entity, and keeps other markup as text', async () => {
    expect(await titled('Anker &lt;b&gt;737')).toBe('Anker &lt;b&gt;737');
    expect(await titled('Widget <script>x</script>')).toBe('Widget <script>x</script>');
  });
});
