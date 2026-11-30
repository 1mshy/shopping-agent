// The default variant (S§5.2 "Variant coupling", the owner's ruling of 2026-11-29): a plain product
// URL means the plain product. With no selector and nothing in the URL naming a variant, a read of
// several variants takes the cheapest (ties: the store's own default, then page order), says so,
// and names it so the caller can pin it. A requested variant is never priced from another one, and
// a range, a variant with no price, several currencies or an unnameable cheapest give no default.
import type { PageResult } from '@agentic-dasher/fetch';
import { describe, expect, it } from 'vitest';
import { magentoReader, magentoRequestUrl } from '../../src/platform/magento.ts';
import { shopifyReader } from '../../src/platform/shopify.ts';
import { wooReader } from '../../src/platform/woo.ts';
import type { ReaderContext, VariantSelector } from '../../src/read/contract.ts';
import { readListing, withoutUrlEcho } from '../../src/read/ladder.ts';
import { cheapestVariant, seenVariant, selectorKey } from '../../src/read/variants.ts';
import { jsonLdReader, microdataReader } from '../../src/structured/index.ts';
import { urlNamesVariant } from '../../src/structured/urls.ts';
import {
  expectNoRead as expectPlatformNoRead,
  expectRead as expectPlatformRead,
  fakeContext,
  fixture as platformFixture,
  request as platformRequest,
} from '../platform/fake.ts';
import {
  expectNoRead,
  expectRead,
  fixture,
  ldPage,
  page,
  request,
  values,
} from '../structured/helpers.ts';

const BAMBU = 'https://ca.store.bambulab.com/products/a1-mini';
const LEE =
  'https://www.leevalley.com/en-ca/shop/tools/hand-tools/planes/block/47881-veritas-low-angle-block-plane';
const SSD = 'https://www.aliexpress.com/item/1005007.html';

function jsonLd(name: string, url: string, variant: VariantSelector | null = null) {
  return jsonLdReader.read(request(url, variant), page(fixture(name), url));
}

/** The time of the reads below: an `availabilityStarts` after it is a date of return. */
const READ_AT = Date.parse('2026-11-29T12:00:00.000Z');

function jsonLdHtml(html: string, url = 'https://shop.example.ca/p/widget', readAt = READ_AT) {
  return jsonLdReader.read({ ...request(url), readAt }, page(html, url));
}

describe('the default variant: JSON-LD', () => {
  it('a plain URL on a ProductGroup prices the cheapest variant, by default, named by its SKU (Bambu Lab)', () => {
    const read = expectRead(jsonLd('bambulab-a1-mini.html', BAMBU));
    expect(read).toMatchObject({
      currency: 'CAD',
      sticker: 24900,
      referenceClaimed: 26900,
      title: 'Bambu Lab A1 mini 3D Printer - A1 mini',
    });
    expect(read.identifiers.sku).toBe('578488018390032388');
    expect(read.variants).toEqual({
      byDefault: true,
      chosen: {
        key: 'sku:578488018390032388',
        label: 'Bambu Lab A1 mini 3D Printer - A1 mini',
        named: true,
        selector: { sku: '578488018390032388' },
      },
      seen: [
        {
          key: 'sku:578488018390032388',
          label: 'Bambu Lab A1 mini 3D Printer - A1 mini',
          named: true,
          selector: { sku: '578488018390032388' },
        },
        {
          key: 'sku:578488018390032384',
          label: 'Bambu Lab A1 mini 3D Printer - A1 mini Combo',
          named: true,
          selector: { sku: '578488018390032384' },
        },
      ],
    });
    // Every figure is still kept, the chosen one first.
    expect(values(read.candidates)).toEqual(['249', '269', '399', '419']);
  });

  it('the pin selects the same variant on the next read, and the other one when asked', () => {
    const pinned = expectRead(
      jsonLd('bambulab-a1-mini.html', BAMBU, { sku: '578488018390032388' }),
    );
    expect(pinned.sticker).toBe(24900);
    expect(pinned.variants?.byDefault).toBe(false);
    expect(pinned.variants?.chosen?.key).toBe('sku:578488018390032388');
    const combo = expectRead(jsonLd('bambulab-a1-mini.html', BAMBU, { sku: '578488018390032384' }));
    expect(combo.sticker).toBe(39900);
    expect(combo.variants?.chosen?.key).toBe('sku:578488018390032384');
  });

  it('a pinned variant that is gone is variant_not_found, never a new pick', () => {
    const outcome = expectNoRead(jsonLd('bambulab-a1-mini.html', BAMBU, { sku: 'GONE-1' }));
    expect(outcome.reason).toBe('variant_not_found');
  });

  it('a tie goes to the first on the page, named by its model when it has no SKU (Lee Valley)', () => {
    // The fixture's steels: A2 204, O1 204, PM-V11 225, each offer naming only a model.
    const read = expectRead(jsonLd('leevalley-block-plane.html', LEE));
    expect(read).toMatchObject({
      currency: 'CAD',
      sticker: 20400,
      title: 'Veritas Low-Angle Block Plane, A2',
    });
    expect(read.variants?.byDefault).toBe(true);
    expect(read.variants?.chosen).toEqual({
      key: 'code:05P2201',
      label: 'Veritas Low-Angle Block Plane, A2',
      named: true,
      selector: { code: '05P2201' },
    });
    expect(read.variants?.seen.map((s) => s.key)).toEqual([
      'code:05P2201',
      'code:05P2251',
      'code:05P2271',
    ]);
    const o1 = expectRead(jsonLd('leevalley-block-plane.html', LEE, { code: '05P2251' }));
    expect(o1).toMatchObject({ sticker: 20400, title: 'Veritas Low-Angle Block Plane, O1' });
    const pm = expectRead(jsonLd('leevalley-block-plane.html', LEE, { code: '05p2271' }));
    expect(pm.sticker).toBe(22500);
    expect(expectNoRead(jsonLd('leevalley-block-plane.html', LEE, { code: 'X' })).reason).toBe(
      'variant_not_found',
    );
  });

  it('one offer per capacity: the plain URL is the cheapest capacity; a requested capacity is only itself', () => {
    const plain = expectRead(jsonLd('synthetic-multi-capacity-offers.html', SSD));
    expect(plain).toMatchObject({ sticker: 3999, title: 'Portable SSD 1TB' });
    expect(plain.variant).toEqual({ Capacity: '1TB' });
    expect(plain.variants?.chosen).toEqual({
      key: 'sku:SSD-1TB',
      label: '1TB',
      named: true,
      selector: { sku: 'SSD-1TB' },
    });
    const fourTb = expectRead(
      jsonLd('synthetic-multi-capacity-offers.html', SSD, { options: { Capacity: '4TB' } }),
    );
    expect(fourTb.sticker).toBe(12999);
    expect(fourTb.variants?.byDefault).toBe(false);
  });

  it('a range, a variant with no offer, or prices in two currencies give no default', () => {
    const range = expectNoRead(
      jsonLd('synthetic-multi-capacity-range.html', 'https://www.aliexpress.com/item/1005006.html'),
    );
    expect(range.reason).toBe('variant_not_found');
    const noOffer = expectNoRead(
      jsonLd('synthetic-product-group-range.html', 'https://filament.example.ca/products/pla-plus'),
    );
    expect(noOffer.reason).toBe('variant_not_found');
    const twoCurrencies = ldPage({
      '@type': 'Product',
      name: 'Widget',
      offers: [
        { '@type': 'Offer', sku: 'W-CA', price: '10.00', priceCurrency: 'CAD' },
        { '@type': 'Offer', sku: 'W-US', price: '9.00', priceCurrency: 'USD' },
      ],
    });
    const mixed = expectNoRead(jsonLdHtml(twoCurrencies));
    expect(mixed.reason).toBe('variant_not_found');
    expect(mixed.detail).toContain('more than one currency');
  });

  it('a variant priced as a range beside priced ones gives no default', () => {
    const html = ldPage({
      '@type': 'Product',
      name: 'Widget',
      offers: [
        { '@type': 'Offer', sku: 'W-1', price: '10.00', priceCurrency: 'CAD' },
        {
          '@type': 'AggregateOffer',
          sku: 'W-2',
          lowPrice: '5.00',
          highPrice: '15.00',
          priceCurrency: 'CAD',
        },
      ],
    });
    expect(expectNoRead(jsonLdHtml(html)).reason).toBe('variant_not_found');
  });

  it('a converted figure on any variant is converted_currency, not a default', () => {
    const html = ldPage({
      '@type': 'Product',
      name: 'Widget',
      offers: [
        { '@type': 'Offer', sku: 'W-1', price: '10.00', priceCurrency: 'CAD' },
        { '@type': 'Offer', sku: 'W-2', price: 'US$12.00', priceCurrency: 'CAD' },
      ],
    });
    expect(expectNoRead(jsonLdHtml(html)).reason).toBe('converted_currency');
  });

  it('a cheapest variant with nothing to name it by is no default (two bare offers)', () => {
    const html = ldPage({
      '@type': 'Product',
      name: 'Widget',
      offers: [
        { '@type': 'Offer', price: '10.00', priceCurrency: 'CAD' },
        { '@type': 'Offer', price: '12.00', priceCurrency: 'CAD' },
      ],
    });
    const outcome = expectNoRead(jsonLdHtml(html));
    expect(outcome.reason).toBe('variant_not_found');
    expect(outcome.detail).toContain('to track it by');
  });

  it('a URL that names a variant the page does not select is never answered with the cheapest', () => {
    // `?id=` is Bambu Lab's own variant parameter; this id is no variant here.
    expect(expectNoRead(jsonLd('bambulab-a1-mini.html', `${BAMBU}?id=999`)).reason).toBe(
      'variant_not_found',
    );
    // A parameter named like an option asks for that option, whatever the selector lost.
    const colours = ldPage({
      '@type': 'ProductGroup',
      name: 'Tee',
      variesBy: 'https://schema.org/color',
      hasVariant: [
        {
          '@type': 'Product',
          sku: 'T-B',
          color: 'Blue',
          offers: { price: '10.00', priceCurrency: 'CAD' },
        },
        {
          '@type': 'Product',
          sku: 'T-R',
          color: 'Red',
          offers: { price: '12.00', priceCurrency: 'CAD' },
        },
      ],
    });
    const url = 'https://shop.example.ca/p/tee';
    expect(expectRead(jsonLdHtml(colours, url)).sticker).toBe(1000);
    for (const asked of [
      `${url}?color=Red`,
      `${url}?attribute_pa_color=red`,
      `${url}?variation_id=7`,
    ]) {
      expect(expectNoRead(jsonLdHtml(colours, asked)).reason).toBe('variant_not_found');
    }
    // A tracking-style parameter names nothing: the plain product still.
    expect(expectRead(jsonLdHtml(colours, `${url}?srsltid=abc`)).sticker).toBe(1000);
  });

  it('microdata offers take the same default', () => {
    const html =
      '<html><body><div itemscope itemtype="https://schema.org/Product"><span itemprop="name">Widget</span>' +
      '<div itemprop="offers" itemscope itemtype="https://schema.org/Offer"><meta itemprop="sku" content="W-RED"><meta itemprop="price" content="12.00"><meta itemprop="priceCurrency" content="CAD"></div>' +
      '<div itemprop="offers" itemscope itemtype="https://schema.org/Offer"><meta itemprop="sku" content="W-BLUE"><meta itemprop="price" content="10.00"><meta itemprop="priceCurrency" content="CAD"></div>' +
      '</div></body></html>';
    const url = 'https://shop.example.ca/p/widget';
    const read = expectRead(microdataReader.read(request(url), page(html, url)));
    expect(read).toMatchObject({ method: 'microdata', sticker: 1000 });
    expect(read.variants?.chosen?.selector).toEqual({ sku: 'W-BLUE' });
  });
});

describe('the default variant: through the ladder', () => {
  const ok = (html: string, finalUrl: string): PageResult => ({
    outcome: { kind: 'ok', rung: 'http' },
    response: page(html, finalUrl),
  });
  const context = (result: PageResult): ReaderContext => ({
    get: async () => result,
    now: () => 0,
  });

  it('a JSON-LD default outranks an OpenGraph price and keeps every figure (Bambu Lab)', async () => {
    const tag =
      '<meta property="product:price:amount" content="399.00"><meta property="product:price:currency" content="CAD">';
    const html = fixture('bambulab-a1-mini.html').replace('</head>', `${tag}</head>`);
    const result = await readListing(request(BAMBU), [], context(ok(html, BAMBU)));
    expect(result.kind).toBe('read');
    if (result.kind !== 'read') return;
    expect(result.read).toMatchObject({ method: 'json_ld', sticker: 24900 });
    expect(result.read.variants?.byDefault).toBe(true);
    expect(values(result.candidates)).toEqual(expect.arrayContaining(['249', '399', '399.00']));
  });
});

describe('the default variant: Shopify', () => {
  const SHOP = 'https://shop.example.com';
  const cookie = 'cart_currency=CAD; path=/; expires=Wed, 09 Dec 2026 12:00:00 GMT';
  const js = (body: string) => ({
    body,
    contentType: 'text/javascript; charset=utf-8',
    setCookies: [cookie],
  });
  const product = (variants: object[], options: object[] = [{ name: 'Style' }]) =>
    JSON.stringify({ id: 1, title: 'Printer', handle: 'printer', options, variants });

  it('the plain URL prices the cheapest available variant, named by its id', async () => {
    // Red 34.99 is sold out and the .js states no restock date: Black 36.99, in stock, wins
    // (the owner's ruling of 2026-11-29 on stock).
    const PLA = platformFixture('shopify/pla-pro.js.json');
    const { context, sent } = fakeContext({ [`${SHOP}/products/pla-pro.js`]: js(PLA) });
    const read = expectPlatformRead(
      await shopifyReader.read(platformRequest(`${SHOP}/products/pla-pro`), context),
    );
    expect(read).toMatchObject({ currency: 'CAD', sticker: 3699, availability: 'in' });
    expect(read.variant).toEqual({ Color: 'Black' });
    expect(read.identifiers.externalId).toBe('1');
    expect(read.variants).toEqual({
      byDefault: true,
      chosen: { key: 'id:1', label: 'Black', named: true, selector: { variantId: '1' } },
      seen: [
        { key: 'id:1', label: 'Black', named: true, selector: { variantId: '1' } },
        { key: 'id:2', label: 'Red', named: true, selector: { variantId: '2' } },
      ],
    });
    expect(sent).toHaveLength(1);
  });

  it('a tie goes to the variant the store shows first (the first available), then to the order', async () => {
    const body = product([
      { id: 11, title: 'Plain A', option1: 'Plain A', available: false, price: 24900 },
      { id: 12, title: 'Plain B', option1: 'Plain B', available: true, price: 24900 },
      { id: 13, title: 'Combo', option1: 'Combo', available: true, price: 39900 },
    ]);
    const { context } = fakeContext({ [`${SHOP}/products/printer.js`]: js(body) });
    const read = expectPlatformRead(
      await shopifyReader.read(platformRequest(`${SHOP}/products/printer`), context),
    );
    expect(read.identifiers.externalId).toBe('12');
    expect(read.variants?.chosen?.label).toBe('Plain B');
    const none = product([
      { id: 21, title: 'X', option1: 'X', available: false, price: 100 },
      { id: 22, title: 'Y', option1: 'Y', available: false, price: 100 },
    ]);
    const second = fakeContext({ [`${SHOP}/products/printer.js`]: js(none) });
    const first = expectPlatformRead(
      await shopifyReader.read(platformRequest(`${SHOP}/products/printer`), second.context),
    );
    expect(first.identifiers.externalId).toBe('21');
  });

  it('the pinned id reads the same variant later, and a gone id is variant_not_found', async () => {
    const PLA = platformFixture('shopify/pla-pro.js.json');
    const routes = { [`${SHOP}/products/pla-pro.js`]: js(PLA) };
    const again = expectPlatformRead(
      await shopifyReader.read(
        platformRequest(`${SHOP}/products/pla-pro`, { variant: { variantId: '2' } }),
        fakeContext(routes).context,
      ),
    );
    expect(again.sticker).toBe(3499);
    expect(again.variants?.byDefault).toBe(false);
    expect(again.variants?.chosen?.key).toBe('id:2');
    const gone = expectPlatformNoRead(
      await shopifyReader.read(
        platformRequest(`${SHOP}/products/pla-pro`, { variant: { variantId: '3' } }),
        fakeContext(routes).context,
      ),
    );
    expect(gone.reason).toBe('variant_not_found');
  });

  it('a URL naming a variant another way, or a variant without a usable price, gives no default', async () => {
    const PLA = platformFixture('shopify/pla-pro.js.json');
    for (const url of [`${SHOP}/products/pla-pro?id=2`, `${SHOP}/products/pla-pro?color=Black`]) {
      const { context } = fakeContext({ [`${SHOP}/products/pla-pro.js`]: js(PLA) });
      const outcome = expectPlatformNoRead(await shopifyReader.read(platformRequest(url), context));
      expect(outcome.reason).toBe('variant_not_found');
    }
    for (const price of [0, '12.50', null]) {
      const body = product([
        { id: 31, title: 'A', option1: 'A', available: true, price: 1000 },
        { id: 32, title: 'B', option1: 'B', available: true, price },
      ]);
      const { context } = fakeContext({ [`${SHOP}/products/printer.js`]: js(body) });
      const outcome = expectPlatformNoRead(
        await shopifyReader.read(platformRequest(`${SHOP}/products/printer`), context),
      );
      expect(outcome.reason).toBe('variant_not_found');
      expect(outcome.detail).toContain('no price to compare');
    }
  });

  it('a read the URL selects lists the variants it saw, not by default', async () => {
    const PLA = platformFixture('shopify/pla-pro.js.json');
    const { context } = fakeContext({ [`${SHOP}/products/pla-pro.js`]: js(PLA) });
    const read = expectPlatformRead(
      await shopifyReader.read(platformRequest(`${SHOP}/products/pla-pro?variant=1`), context),
    );
    expect(read.sticker).toBe(3699);
    expect(read.variants?.byDefault).toBe(false);
    expect(read.variants?.chosen?.key).toBe('id:1');
    expect(read.variants?.seen).toHaveLength(2);
  });

  it('a single-variant product reports no variants', async () => {
    const SINGLE = platformFixture('shopify/single-variant.js.json');
    const handle = JSON.parse(SINGLE).handle as string;
    const { context } = fakeContext({ [`${SHOP}/products/${handle}.js`]: js(SINGLE) });
    const read = expectPlatformRead(
      await shopifyReader.read(platformRequest(`${SHOP}/products/${handle}`), context),
    );
    expect(read.variants).toBeUndefined();
  });
});

describe('the default variant: Magento and WooCommerce', () => {
  const SHOP = 'https://store.example.com';
  const TEE = platformFixture('magento/tee-configurable.json');
  const magentoUrl = (urlKey: string) => magentoRequestUrl(SHOP, { urlKey });
  const store = {
    platform: 'magento' as const,
    marketPrefix: '',
    country: null,
    baseCurrency: 'unknown' as const,
    locale: null,
  };

  it('a configurable product with no selector prices its cheapest variant, named by SKU', async () => {
    const { context } = fakeContext({ [magentoUrl('gym-tee')]: { body: TEE } });
    const read = expectPlatformRead(
      await magentoReader.read(platformRequest(`${SHOP}/gym-tee.html`, { store }), context),
    );
    expect(read).toMatchObject({ currency: 'EUR', sticker: 2450 });
    expect(read.variant).toEqual({ Color: 'Black', Size: 'S' });
    expect(read.variants?.byDefault).toBe(true);
    expect(read.variants?.chosen).toEqual({
      key: 'sku:GT01-S-Black',
      label: 'Black / S',
      named: true,
      selector: { sku: 'GT01-S-Black' },
    });
    expect(read.variants?.seen.map((s) => s.key)).toEqual([
      'sku:GT01-S-Black',
      'sku:GT01-M-Black',
      'sku:GT01-M-Red',
    ]);
  });

  it('variants in two currencies, or a URL asking for an option, give no default', async () => {
    // With no base currency stated (a stated base makes the other one converted_currency).
    const mixed = JSON.parse(TEE);
    mixed.data.currency = null;
    mixed.data.products.items[0].variants[2].product.price_range.minimum_price.final_price.currency =
      'USD';
    const first = fakeContext({ [magentoUrl('gym-tee')]: { body: JSON.stringify(mixed) } });
    const outcome = expectPlatformNoRead(
      await magentoReader.read(platformRequest(`${SHOP}/gym-tee.html`, { store }), first.context),
    );
    expect(outcome.reason).toBe('variant_not_found');
    expect(outcome.detail).toContain('more than one currency');
    const second = fakeContext({ [magentoUrl('gym-tee')]: { body: TEE } });
    const asked = expectPlatformNoRead(
      await magentoReader.read(
        platformRequest(`${SHOP}/gym-tee.html?color=Red`, { store }),
        second.context,
      ),
    );
    expect(asked.reason).toBe('variant_not_found');
  });

  it('WooCommerce takes no default: the parent lists no variation prices', async () => {
    const product = {
      id: 10,
      slug: 'tee',
      type: 'variable',
      name: 'Tee',
      prices: { price: '1000', currency_code: 'CAD', currency_minor_unit: 2 },
      attributes: [{ name: 'Color', taxonomy: 'pa_color', terms: [] }],
      variations: [
        { id: 11, attributes: [{ name: 'Color', value: 'red' }] },
        { id: 12, attributes: [{ name: 'Color', value: 'blue' }] },
      ],
    };
    const woo = { ...store, platform: 'woo' as const };
    const { context, sent } = fakeContext({
      'https://store.example.com/wp-json/wc/store/v1/products?slug=tee': {
        body: JSON.stringify([product]),
      },
    });
    const outcome = expectPlatformNoRead(
      await wooReader.read(platformRequest(`${SHOP}/product/tee`, { store: woo }), context),
    );
    expect(outcome.reason).toBe('variant_not_found');
    expect(sent).toHaveLength(1);
  });
});

describe('the default variant: shared rules', () => {
  it('names a selector by one stable key', () => {
    expect(selectorKey({ variantId: ' 42 ' })).toBe('id:42');
    expect(selectorKey({ sku: 'A-1', code: 'X' })).toBe('sku:A-1');
    expect(selectorKey({ code: '05P2201' })).toBe('code:05P2201');
    expect(selectorKey({ options: { Size: 'L', Color: 'Red/Blue' } })).toBe(
      'options:Color=Red%2FBlue&Size=L',
    );
    expect(selectorKey({})).toBeNull();
    expect(seenVariant({ sku: 'A-1' }, '  ')).toEqual({
      key: 'sku:A-1',
      label: 'A-1',
      named: false,
      selector: { sku: 'A-1' },
    });
    expect(seenVariant({ sku: 'A-1' }, 'x'.repeat(300))?.label).toHaveLength(200);
  });

  it('takes the cheapest exactly, ties to the store default, then order; any missing price refuses', () => {
    expect(cheapestVariant([300n, 200n, 200n], null)).toEqual({ ok: true, index: 1 });
    expect(cheapestVariant([300n, 200n, 200n], 2)).toEqual({ ok: true, index: 2 });
    expect(cheapestVariant([300n, 200n, 200n], 0)).toEqual({ ok: true, index: 1 });
    expect(cheapestVariant([9007199254740993n, 9007199254740992n], null)).toEqual({
      ok: true,
      index: 1,
    });
    expect(cheapestVariant([100n, null], null).ok).toBe(false);
    expect(cheapestVariant([100n], null)).toEqual({ ok: true, index: 0 });
    expect(cheapestVariant([], null).ok).toBe(false);
    // Only the ready variants (in stock, or back on a stated date) compete while any is ready.
    expect(cheapestVariant([100n, 200n, 150n], null, ['no', 'in', 'in'])).toEqual({
      ok: true,
      index: 2,
    });
    expect(cheapestVariant([null, 200n], null, ['no', 'in'])).toEqual({ ok: true, index: 1 });
    expect(cheapestVariant([100n, 200n], null, ['no', 'no'])).toEqual({ ok: true, index: 0 });
    // In stock wins a tie with a variant that is only due back, before the store default.
    expect(cheapestVariant([80n, 80n], 0, ['eta', 'in'])).toEqual({ ok: true, index: 1 });
    expect(cheapestVariant([80n, 90n], null, ['eta', 'in'])).toEqual({ ok: true, index: 0 });
  });

  it('a URL names a variant by a variant parameter, a Woo attribute, or an option name', () => {
    const u = (s: string) => new URL(`https://shop.example.ca/p${s}`);
    expect(urlNamesVariant(u(''), ['Color'])).toBe(false);
    expect(urlNamesVariant(u('?srsltid=1&utm_x=2'), ['Color'])).toBe(false);
    expect(urlNamesVariant(u('?variant=4'), [])).toBe(true);
    expect(urlNamesVariant(u('?SKU=4'), [])).toBe(true);
    expect(urlNamesVariant(u('?variation_id=4'), [])).toBe(true);
    expect(urlNamesVariant(u('?attribute_pa_size=l'), [])).toBe(true);
    expect(urlNamesVariant(u('?color=red'), ['Color'])).toBe(true);
    expect(urlNamesVariant(u('?color='), ['Color'])).toBe(false);
    expect(urlNamesVariant(null, ['Color'])).toBe(false);
  });
});

describe('the default variant: review of PR 52 and the owner ruling on stock', () => {
  const offer = (sku: string, price: string, extra: object = {}) => ({
    '@type': 'Offer',
    sku,
    price,
    priceCurrency: 'CAD',
    ...extra,
  });
  const product = (name: string, ...offers: object[]) =>
    ldPage({ '@type': 'Product', name, offers });
  const IN = { availability: 'https://schema.org/InStock' };
  const OUT = { availability: 'https://schema.org/OutOfStock' };
  const NEW = { itemCondition: 'https://schema.org/NewCondition' };

  it('the plain product is the new offer: a refurbished or used offer is never the default', () => {
    const read = expectRead(
      jsonLdHtml(
        product(
          'Laptop X',
          offer('LAPX-NEW', '999.99', { ...NEW, ...IN }),
          offer('LAPX-RFB', '649.99', {
            itemCondition: 'https://schema.org/RefurbishedCondition',
            ...IN,
          }),
          offer('LAPX-USED', '499.99', {
            itemCondition: 'https://schema.org/UsedCondition',
            ...IN,
          }),
        ),
      ),
    );
    expect(read).toMatchObject({ sticker: 99999, condition: 'new' });
    expect(read.variants?.byDefault).toBe(true);
    expect(read.variants?.chosen?.selector).toEqual({ sku: 'LAPX-NEW' });
    // An offer that states no condition counts as the store's plain item.
    const unstated = expectRead(
      jsonLdHtml(
        product(
          'Laptop X',
          offer('LAPX-A', '899.99', IN),
          offer('LAPX-RFB', '649.99', {
            itemCondition: 'https://schema.org/RefurbishedCondition',
            ...IN,
          }),
        ),
      ),
    );
    expect(unstated.sticker).toBe(89999);
    expect(unstated.variants?.chosen?.selector).toEqual({ sku: 'LAPX-A' });
  });

  it('no new offer, or offers of several sellers, give no default; one seller on every offer does', () => {
    const used = expectNoRead(
      jsonLdHtml(
        product(
          'Laptop X',
          offer('LAPX-RFB', '649.99', { itemCondition: 'https://schema.org/RefurbishedCondition' }),
          offer('LAPX-USED', '499.99', { itemCondition: 'https://schema.org/UsedCondition' }),
        ),
      ),
    );
    expect(used.reason).toBe('variant_not_found');
    const sellers = ldPage({
      '@type': 'Product',
      name: 'Laptop X',
      offers: {
        '@type': 'AggregateOffer',
        lowPrice: '899.99',
        highPrice: '999.99',
        priceCurrency: 'CAD',
        offers: [
          offer('LAPX-1', '999.99', { seller: { '@type': 'Organization', name: 'Shop' } }),
          offer('LAPX-2', '899.99', { seller: { '@type': 'Organization', name: 'Reseller' } }),
        ],
      },
    });
    const outcome = expectNoRead(jsonLdHtml(sellers));
    expect(outcome.reason).toBe('variant_not_found');
    expect(outcome.detail).toContain('seller');
    const one = product(
      'Laptop X',
      offer('LAPX-1', '999.99', { seller: { '@type': 'Organization', name: 'Shop' } }),
      offer('LAPX-2', '899.99', { seller: { '@type': 'Organization', name: 'Shop' } }),
    );
    expect(expectRead(jsonLdHtml(one)).sticker).toBe(89999);
  });

  it('in stock wins over a cheaper sold-out variant with no date for its return (owner, 2026-11-29)', () => {
    const noEta = expectRead(
      jsonLdHtml(product('PLA Pro', offer('PLA-RD', '34.99', OUT), offer('PLA-BK', '36.99', IN))),
    );
    expect(noEta).toMatchObject({ sticker: 3699, availability: 'in' });
    expect(noEta.variants?.chosen?.selector).toEqual({ sku: 'PLA-BK' });
    // Unknown availability counts as not in stock.
    const unknown = expectRead(
      jsonLdHtml(product('PLA Pro', offer('PLA-RD', '34.99'), offer('PLA-BK', '36.99', IN))),
    );
    expect(unknown.sticker).toBe(3699);
  });

  it('a sold-out variant that states when it is back is a candidate; all sold out falls back to the cheapest', () => {
    const eta = expectRead(
      jsonLdHtml(
        product(
          'PLA Pro',
          offer('PLA-RD', '34.99', { ...OUT, availabilityStarts: '2026-12-15' }),
          offer('PLA-BK', '36.99', IN),
        ),
      ),
    );
    expect(eta).toMatchObject({ sticker: 3499, availability: 'out' });
    expect(eta.variants?.chosen?.selector).toEqual({ sku: 'PLA-RD' });
    const allOut = expectRead(
      jsonLdHtml(product('PLA Pro', offer('PLA-BK', '36.99', OUT), offer('PLA-RD', '34.99', OUT))),
    );
    expect(allOut.sticker).toBe(3499);
    expect(allOut.variants?.byDefault).toBe(true);
    // A date that does not read is no date.
    const badDate = expectRead(
      jsonLdHtml(
        product(
          'PLA Pro',
          offer('PLA-RD', '34.99', { ...OUT, availabilityStarts: 'soon' }),
          offer('PLA-BK', '36.99', IN),
        ),
      ),
    );
    expect(badDate.sticker).toBe(3699);
  });

  it('Shopify: the cheapest in-stock variant; all sold out, the cheapest of all', async () => {
    const SHOP = 'https://shop.example.com';
    const PLA = platformFixture('shopify/pla-pro.js.json');
    const js = (body: string) => ({
      body,
      contentType: 'text/javascript; charset=utf-8',
      setCookies: ['cart_currency=CAD; path=/; expires=Wed, 09 Dec 2026 12:00:00 GMT'],
    });
    const first = fakeContext({ [`${SHOP}/products/pla-pro.js`]: js(PLA) });
    const read = expectPlatformRead(
      await shopifyReader.read(platformRequest(`${SHOP}/products/pla-pro`), first.context),
    );
    // Black 36.99 in stock beats Red 34.99 sold out (no restock date in the .js answer).
    expect(read).toMatchObject({ sticker: 3699, availability: 'in' });
    expect(read.variants?.chosen?.selector).toEqual({ variantId: '1' });
    const soldOut = JSON.parse(PLA);
    for (const v of soldOut.variants) v.available = false;
    const second = fakeContext({ [`${SHOP}/products/pla-pro.js`]: js(JSON.stringify(soldOut)) });
    const all = expectPlatformRead(
      await shopifyReader.read(platformRequest(`${SHOP}/products/pla-pro`), second.context),
    );
    expect(all.sticker).toBe(3499);
  });

  it('Magento: the cheapest in-stock variant wins', async () => {
    const SHOP = 'https://store.example.com';
    const body = JSON.parse(platformFixture('magento/tee-configurable.json'));
    // GT01-S-Black (24.50) sold out: GT01-M-Black is sold out too, so GT01-M-Red (34) is chosen.
    body.data.products.items[0].variants[0].product.stock_status = 'OUT_OF_STOCK';
    const { context } = fakeContext({
      [magentoRequestUrl(SHOP, { urlKey: 'gym-tee' })]: { body: JSON.stringify(body) },
    });
    const store = {
      platform: 'magento' as const,
      marketPrefix: '',
      country: null,
      baseCurrency: 'unknown' as const,
      locale: null,
    };
    const read = expectPlatformRead(
      await magentoReader.read(platformRequest(`${SHOP}/gym-tee.html`, { store }), context),
    );
    expect(read.sticker).toBe(3400);
    expect(read.variants?.chosen?.selector).toEqual({ sku: 'GT01-M-Red' });
  });

  it('a variant reports whether the store names it: its own name or options, unique among siblings', () => {
    const bambu = expectRead(jsonLd('bambulab-a1-mini.html', BAMBU));
    expect(bambu.variants?.chosen?.named).toBe(true);
    // Offers that carry only a SKU have no name: the label is the SKU itself.
    const bare = expectRead(
      jsonLdHtml(
        product(
          'Samsung T7 Portable SSD',
          offer('MU-PC500T', '99.99', IN),
          offer('MU-PC1T0T', '149.99', IN),
        ),
      ),
    );
    expect(bare.variants?.chosen).toMatchObject({ label: 'MU-PC500T', named: false });
    // Two variants the store names alike are not told apart by their names.
    const twins = expectRead(
      jsonLdHtml(
        product(
          'Tee',
          offer('T-1', '10.00', { ...IN, itemOffered: { '@type': 'Product', name: 'Tee' } }),
          offer('T-2', '12.00', { ...IN, itemOffered: { '@type': 'Product', name: 'Tee' } }),
        ),
      ),
    );
    expect(twins.variants?.chosen).toMatchObject({ label: 'Tee', named: false });
  });

  it('withoutUrlEcho keeps a product code beside an echoed option', () => {
    const asked = request('https://shop.example.ca/p/widget?variant=42', {
      code: '05P2201',
      options: { variant: '42' },
    });
    expect(withoutUrlEcho(asked).variant).toEqual({ code: '05P2201' });
  });

  it('Magento: a variant priced in another currency than the base is converted_currency', async () => {
    const SHOP = 'https://store.example.com';
    const body = JSON.parse(platformFixture('magento/tee-configurable.json'));
    body.data.products.items[0].variants[2].product.price_range.minimum_price.final_price.currency =
      'USD';
    const { context } = fakeContext({
      [magentoRequestUrl(SHOP, { urlKey: 'gym-tee' })]: { body: JSON.stringify(body) },
    });
    const store = {
      platform: 'magento' as const,
      marketPrefix: '',
      country: null,
      baseCurrency: 'unknown' as const,
      locale: null,
    };
    const outcome = expectPlatformNoRead(
      await magentoReader.read(platformRequest(`${SHOP}/gym-tee.html`, { store }), context),
    );
    expect(outcome.reason).toBe('converted_currency');
  });
});

describe('the default variant: second review of PR 52', () => {
  const offer = (sku: string, price: string, extra: object = {}) => ({
    '@type': 'Offer',
    sku,
    price,
    priceCurrency: 'CAD',
    ...extra,
  });
  const product = (...offers: object[]) =>
    ldPage({ '@type': 'Product', name: 'Samsung T7 Portable SSD', offers });
  const IN = { availability: 'https://schema.org/InStock' };
  const OUT = { availability: 'https://schema.org/OutOfStock' };

  it('a date of return before the read is no date: the in-stock variant wins', () => {
    const html = product(
      offer('S500', '80.00', { ...OUT, availabilityStarts: '2019-01-01' }),
      offer('S1T', '100.00', IN),
    );
    const read = expectRead(jsonLdHtml(html));
    expect(read).toMatchObject({ sticker: 10000, availability: 'in' });
    // With no time of read, the page's own Date header is the read's time.
    const dated = jsonLdReader.read(request('https://shop.example.ca/p/widget'), {
      ...page(html, 'https://shop.example.ca/p/widget'),
      headers: { 'content-type': 'text/html', date: 'Sun, 29 Nov 2026 12:00:00 GMT' },
    });
    expect(expectRead(dated).sticker).toBe(10000);
    // A date after the read is a date of return.
    const future = product(
      offer('S500', '80.00', { ...OUT, availabilityStarts: '2027-01-15' }),
      offer('S1T', '100.00', IN),
    );
    expect(expectRead(jsonLdHtml(future)).sticker).toBe(8000);
    // With no time at all, no date counts.
    const timeless = jsonLdReader.read(
      request('https://shop.example.ca/p/widget'),
      page(future, 'https://shop.example.ca/p/widget'),
    );
    expect(expectRead(timeless).sticker).toBe(10000);
  });

  it('in stock wins a tie with a sold-out variant that is due back, whatever the page order', () => {
    const read = expectRead(
      jsonLdHtml(
        product(
          offer('S500A', '80.00', { ...OUT, availabilityStarts: '2027-01-15' }),
          offer('S500B', '80.00', IN),
        ),
      ),
    );
    expect(read.variants?.chosen?.selector).toEqual({ sku: 'S500B' });
  });

  it('only sale offers take part: a lease or rental offer is never the default', () => {
    const read = expectRead(
      jsonLdHtml(
        product(
          offer('RENT', '15.00', {
            ...IN,
            businessFunction: 'http://purl.org/goodrelations/v1#LeaseOut',
          }),
          offer('BUY', '100.00', {
            ...IN,
            businessFunction: 'http://purl.org/goodrelations/v1#Sell',
          }),
          offer('BUY-2', '120.00', IN),
        ),
      ),
    );
    expect(read.sticker).toBe(10000);
    expect(read.variants?.chosen?.selector).toEqual({ sku: 'BUY' });
  });

  it("the one-seller rule covers every offer: a store's used offer beside a reseller's new ones gives no default", () => {
    const shop = { seller: { '@type': 'Organization', name: 'Shop' } };
    const other = { seller: { '@type': 'Organization', name: 'Reseller' } };
    const outcome = expectNoRead(
      jsonLdHtml(
        product(
          offer('USED', '40.00', {
            ...IN,
            ...shop,
            itemCondition: 'https://schema.org/UsedCondition',
          }),
          offer('NEW-1', '80.00', { ...IN, ...other }),
          offer('NEW-2', '100.00', { ...IN, ...other }),
        ),
      ),
    );
    expect(outcome.reason).toBe('variant_not_found');
    expect(outcome.detail).toContain('seller');
  });

  it('plain condition words read as schema.org terms do', () => {
    const read = expectRead(
      jsonLdHtml(
        product(
          offer('NEW-1', '100.00', { ...IN, itemCondition: 'New' }),
          offer('NEW-2', '90.00', { ...IN, itemCondition: 'new' }),
          offer('RFB', '60.00', { ...IN, itemCondition: 'Refurbished' }),
          offer('USED', '50.00', { ...IN, itemCondition: 'Used' }),
        ),
      ),
    );
    expect(read.sticker).toBe(9000);
    expect(read.variants?.chosen?.selector).toEqual({ sku: 'NEW-2' });
  });

  it('one seller written two ways, or named on some offers only, is one seller', () => {
    const named = expectRead(
      jsonLdHtml(
        product(
          offer('A', '100.00', {
            ...IN,
            seller: { '@type': 'Organization', name: 'Shop', url: 'https://shop.example.ca/' },
          }),
          offer('B', '90.00', { ...IN, seller: 'Shop' }),
          offer('C', '95.00', IN),
        ),
      ),
    );
    expect(named.sticker).toBe(9000);
  });
});
