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
import { readListing } from '../../src/read/ladder.ts';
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

function jsonLdHtml(html: string, url = 'https://shop.example.ca/p/widget') {
  return jsonLdReader.read(request(url), page(html, url));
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
        selector: { sku: '578488018390032388' },
      },
      seen: [
        {
          key: 'sku:578488018390032388',
          label: 'Bambu Lab A1 mini 3D Printer - A1 mini',
          selector: { sku: '578488018390032388' },
        },
        {
          key: 'sku:578488018390032384',
          label: 'Bambu Lab A1 mini 3D Printer - A1 mini Combo',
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

  it('the plain URL prices the cheapest variant, sold out or not, named by its id', async () => {
    const PLA = platformFixture('shopify/pla-pro.js.json');
    const { context, sent } = fakeContext({ [`${SHOP}/products/pla-pro.js`]: js(PLA) });
    const read = expectPlatformRead(
      await shopifyReader.read(platformRequest(`${SHOP}/products/pla-pro`), context),
    );
    expect(read).toMatchObject({ currency: 'CAD', sticker: 3499, availability: 'out' });
    expect(read.variant).toEqual({ Color: 'Red' });
    expect(read.identifiers.externalId).toBe('2');
    expect(read.variants).toEqual({
      byDefault: true,
      chosen: { key: 'id:2', label: 'Red', selector: { variantId: '2' } },
      seen: [
        { key: 'id:1', label: 'Black', selector: { variantId: '1' } },
        { key: 'id:2', label: 'Red', selector: { variantId: '2' } },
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
      selector: { sku: 'GT01-S-Black' },
    });
    expect(read.variants?.seen.map((s) => s.key)).toEqual([
      'sku:GT01-S-Black',
      'sku:GT01-M-Black',
      'sku:GT01-M-Red',
    ]);
  });

  it('variants in two currencies, or a URL asking for an option, give no default', async () => {
    const mixed = JSON.parse(TEE);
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
    expect(cheapestVariant([100n], null).ok).toBe(false);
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
