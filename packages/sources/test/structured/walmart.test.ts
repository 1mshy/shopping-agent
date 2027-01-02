// Walmart's embedded product data (S§5.2 "Walmart's embedded data"). The fixtures are cut from real
// pages read on 2027-01-02; each refusal is one of them with the named field changed.
import { buildObservationRecord } from '@agentic-dasher/core';
import type { PageResult } from '@agentic-dasher/fetch';
import { describe, expect, it } from 'vitest';
import type { ReaderContext, VariantSelector } from '../../src/read/contract.ts';
import { readListing } from '../../src/read/ladder.ts';
import { HTML_LIMITS } from '../../src/structured/html.ts';
import { readWalmart, WALMART_LIMITS } from '../../src/structured/walmart.ts';
import { expectNoRead, expectRead, fixture, page, request, values } from './helpers.ts';

const IP = 'https://www.walmart.com/ip';
const POT = `${IP}/Instant-Pot-DUO60-V4-6-Quart-Duo-Electric-Pressure-Cooker-Slow-Cooker/45918917`;
const AROMA = `${IP}/AROMA-8-Cup-Digital-Rice-Cooker-Food-Steamer-with-Bonded-Granite-Nonstick-Ceramic/14275458444`;
const PHONE = `${IP}/Apple-iPhone-13-Carrier-Unlocked-128GB-Green/813535089?conditionGroupCode=2`;
const CHICKEN = `${IP}/Boneless-Skinless-Fresh-Chicken-Breast-4-6-lbs/27935840`;
const SHIRT = `${IP}/Hanes-Essentials-Men-s-Short-Sleeve-T-Shirt-up-to-Sizes-3XL/1170634732`;
const PODS =
  'https://www.walmart.ca/en/ip/Apple-AirPods-Pro-2-Wireless-Earbuds-Active-Noise-Cancellation-Hearing-Aid-Feature/3RZ5BTN0KR6U';

// biome-ignore lint/suspicious/noExplicitAny: these tests change a fixture's data by path
type Data = any;
type Change = (product: Data) => void;

const SCRIPT = /(<script id="__NEXT_DATA__" type="application\/json">)([\s\S]*?)(<\/script>)/;

/** The page with its product record changed. */
function changed(html: string, change: Change): string {
  return html.replace(SCRIPT, (_, open: string, body: string, close: string) => {
    const data: Data = JSON.parse(body);
    change(data.props.pageProps.initialData.data.product);
    return `${open}${JSON.stringify(data).replace(/</g, '\\u003c')}${close}`;
  });
}

function read(html: string, url: string, variant: VariantSelector | null = null, finalUrl = url) {
  return readWalmart(request(url, variant), page(html, finalUrl)).outcome;
}

function context(html: string, finalUrl: string): ReaderContext {
  const result: PageResult = {
    outcome: { kind: 'ok', rung: 'http' },
    response: page(html, finalUrl),
  };
  return { get: async () => result, now: () => 0 };
}

const ladder = (html: string, url: string) => readListing(request(url), [], context(html, url));

const withoutJsonLd = (html: string) =>
  html.replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/, '');

describe("Walmart's embedded data: real pages", () => {
  it('an item in stock', () => {
    expect(expectRead(read(fixture('walmartcom-aroma.html'), AROMA))).toEqual({
      method: 'adapter',
      rung: 'http',
      title:
        'AROMA® 8-Cup Digital Rice Cooker & Food Steamer with Bonded Granite® Nonstick Ceramic',
      identifiers: {
        brand: 'Aroma Housewares',
        gtin: '021241551045',
        mpn: 'ARC-5104SBC',
        sku: '14275458444',
        externalId: null,
      },
      variant: {},
      condition: 'new',
      currency: 'USD',
      sticker: 3697,
      referenceClaimed: null,
      coupon: null,
      memberPrice: null,
      shipping: null,
      shippingStatus: 'unknown',
      taxIncluded: null,
      unitPrice: null,
      unit: null,
      availability: 'in',
      candidates: [{ method: 'adapter', confidence: 0.6, value: '36.97' }],
    });
  });

  it('an item out of stock: its "was" price is a claim; financing and other products are not read', () => {
    const r = expectRead(read(fixture('walmartcom-instant-pot.html'), POT));
    expect(r).toMatchObject({
      currency: 'USD',
      sticker: 10268,
      referenceClaimed: 15867,
      availability: 'out',
      condition: 'new',
    });
    // The seller typed the barcode as the product number: it is not an mpn.
    expect(r.identifiers).toMatchObject({ gtin: '853084004088', mpn: null });
    expect(values(r.candidates)).toEqual(['102.68', '158.67']);
  });

  it('a restored phone is refurbished, whatever its conditionType says; other offers are not its price', () => {
    const html = fixture('walmartcom-iphone-restored.html');
    expect(html).toContain('"conditionType":"New"');
    expect(expectRead(read(html, PHONE))).toMatchObject({
      condition: 'refurbished',
      sticker: 25500,
      currency: 'USD',
      availability: 'in',
    });
  });

  it('one variant of many is priced by its own item number, with its options', () => {
    const r = expectRead(read(fixture('walmartcom-hanes-variants.html'), SHIRT));
    expect(r).toMatchObject({
      sticker: 771,
      variant: { Color: 'Yellow', 'Clothing Size': 'M', 'Pack Size': 'Single' },
    });
    // The maker's number is the group's, so it does not name the variant.
    expect(r.identifiers).toMatchObject({ sku: '1170634732', mpn: null });
  });

  it('a pack sold by weight has no price: the figure is an average', () => {
    const outcome = expectNoRead(read(fixture('walmartcom-chicken-by-weight.html'), CHICKEN));
    expect(outcome).toMatchObject({ reason: 'no_price', method: 'adapter' });
    expect(values(outcome.candidates)).toEqual(['12.85']);
  });

  it('its reads are observations as they stand, priced or of unknown currency', () => {
    const html = fixture('walmartcom-aroma.html');
    const unstated = changed(html, (p) => {
      p.priceInfo.currentPrice.currencyUnit = null;
    });
    for (const [body, sticker] of [
      [html, 3697],
      [unstated, null],
    ] as const) {
      const r = expectRead(read(body, AROMA));
      const record = buildObservationRecord({ ...r, observedAt: '2027-01-02T00:00:00.000Z' });
      expect(record).toMatchObject({ ok: true, value: { sticker, readPath: 'adapter' } });
    }
  });

  it("walmart.ca's embedded price is the one its JSON-LD states", async () => {
    const html = fixture('walmartca-airpods.html');
    const ld = await ladder(html, PODS);
    const embedded = await ladder(withoutJsonLd(html), PODS);
    if (ld.kind !== 'read' || embedded.kind !== 'read') throw new Error('expected two reads');
    expect([ld.read.method, embedded.read.method]).toEqual(['json_ld', 'adapter']);
    for (const k of ['sticker', 'currency', 'availability', 'condition', 'title'] as const)
      expect(embedded.read[k]).toBe(ld.read[k]);
    expect(embedded.read.sticker).toBe(29900);
    expect(embedded.read.identifiers.sku).toBe(ld.read.identifiers.sku);
  });
});

describe("Walmart's embedded data: its place in the ladder", () => {
  it('a page no other method reads is read by it', async () => {
    const result = await ladder(fixture('walmartcom-aroma.html'), AROMA);
    expect(result).toMatchObject({ kind: 'read', read: { method: 'adapter', sticker: 3697 } });
    expect(result.methods.map((m) => [m.method, m.rung, m.outcome.kind])).toEqual([
      ['json_ld', 'http', 'not_applicable'],
      ['microdata', 'http', 'not_applicable'],
      ['opengraph', 'http', 'not_applicable'],
      ['adapter', 'http', 'read'],
    ]);
  });

  it('a page another method reads gives the same result with and without the embedded data', async () => {
    const html = fixture('walmartca-airpods.html');
    const other = changed(html, (p) => {
      p.priceInfo.currentPrice.price = 1;
    });
    const bare = await ladder(html.replace(SCRIPT, ''), PODS);
    expect(bare).toMatchObject({ kind: 'read', read: { method: 'json_ld' } });
    expect(JSON.stringify(await ladder(html, PODS))).toBe(JSON.stringify(bare));
    expect(JSON.stringify(await ladder(other, PODS))).toBe(JSON.stringify(bare));
  });

  it('another method that refused for the page is not overruled', async () => {
    const offers = ['10.00', '20.00'].map((price) => ({
      '@type': 'Offer',
      price,
      priceCurrency: 'USD',
      seller: price,
    }));
    const ld = JSON.stringify({ '@type': 'Product', name: 'X', offers });
    const html = fixture('walmartcom-aroma.html').replace(
      '</head>',
      `<script type="application/ld+json">${ld}</script></head>`,
    );
    const result = await ladder(html, AROMA);
    expect(result).toMatchObject({ kind: 'failed', reason: 'variant_not_found' });
    expect(result.methods.map((m) => m.method)).toEqual(['json_ld', 'microdata', 'opengraph']);
  });

  it('a page another method refused as too much work is not read', async () => {
    const blocks = '<script type="application/ld+json">{}</script>'.repeat(
      HTML_LIMITS.jsonLdBlocks + 1,
    );
    const html = fixture('walmartcom-aroma.html').replace('</head>', `${blocks}</head>`);
    expect(await ladder(html, AROMA)).toMatchObject({ kind: 'failed', reason: 'too_much_work' });
  });

  it('a selector another method could not check is checked against the record', async () => {
    const html = changed(fixture('walmartca-airpods.html'), (p) => {
      p.catalogSellerId = 101550629;
    });
    const url = `${PODS}?selectedSellerId=101550629`;
    // Intake stores the link's parameter as an option, and JSON-LD has no options to check.
    const asked = request(url, { options: { selectedSellerId: '101550629' } });
    const result = await readListing(asked, [], context(html, url));
    expect(result).toMatchObject({ kind: 'read', read: { method: 'adapter', sticker: 29900 } });
    expect(result.methods[0]).toMatchObject({ method: 'json_ld', unconfirmed: true });
    const other = request(PODS, { options: { Material: 'Cotton' } });
    const refused = await readListing(other, [], context(html, PODS));
    expect(refused).toMatchObject({ kind: 'failed', reason: 'variant_not_found' });
    expect(refused.methods.at(-1)).toMatchObject({ method: 'adapter', unconfirmed: true });
  });

  it('on another shop, the same data is not read and the failed read is as before', async () => {
    const url = AROMA.replace('walmart.com', 'shop.example.com');
    const html = fixture('walmartcom-aroma.html');
    const bare = await ladder(html.replace(SCRIPT, ''), url);
    const result = await ladder(html, url);
    expect(result).toEqual(bare);
    expect(result).toMatchObject({ kind: 'failed', reason: 'no_structured_data' });
  });
});

describe("Walmart's embedded data: only the page's own product", () => {
  const html = fixture('walmartcom-aroma.html');
  const shirt = fixture('walmartcom-hanes-variants.html');
  const phone = fixture('walmartcom-iphone-restored.html');

  it('data of another item than the address names is refused', () => {
    const other = AROMA.replace('14275458444', '14288456274');
    for (const [url, final] of [
      [other, other],
      [AROMA, other],
      [other, AROMA],
      [AROMA.replace('.com/', '.ca/'), AROMA],
    ] as const) {
      expect(expectNoRead(read(html, url, null, final)).reason).toBe('variant_not_found');
    }
  });

  it('an asked address that does not name the item is refused, whatever page came', () => {
    const asked = [
      `${IP}/a/b/111111`,
      `${IP}/Name/111111/reviews`,
      `${IP}//111111`,
      'https://business.walmart.com/ip/x/111111',
      'https://www.walmart.ca/fr-ca/ip/x/111111',
      // The right number, in a form no page was seen to use.
      `${IP}/a/b/14275458444`,
      `${IP}/Name/14275458444/reviews`,
      AROMA.replace('/ip/', '/en-us/ip/'),
      'https://www.walmart.com/search?q=pot',
      'https://www.walmart.com/',
      // Longer than an address may be, so what it asks for is not checked.
      `${AROMA}?conditionGroupCode=2&x=${'x'.repeat(4096)}`,
      `${AROMA}?x=${'x'.repeat(4096)}`,
    ];
    for (const url of asked)
      expect(expectNoRead(read(html, url, null, AROMA)).reason).toBe('variant_not_found');
    expect(read(html, `${IP}/14275458444`, null, AROMA).kind).toBe('read');
  });

  it('an address that is no item page is not read', () => {
    for (const path of ['/', '/browse/x/14275458444', '/ip/', '/ip/a/b/14275458444'])
      expect(read(html, `https://www.walmart.com${path}`).kind).toBe('not_applicable');
    for (const host of ['walmart.com.example.net', 'business.walmart.com', 'notwalmart.com'])
      expect(read(html, AROMA.replace('www.walmart.com', host)).kind).toBe('not_applicable');
    expect(read(html, `${IP}/14275458444`).kind).toBe('read');
  });

  it('a link that asks for another condition, offer or seller is refused', () => {
    const asks = (query: string) => read(phone, PHONE.replace('conditionGroupCode=2', query)).kind;
    expect(asks('conditionGroupCode=1')).toBe('no_read');
    expect(asks('conditionGroupCode=2&conditionGroupCode=1')).toBe('no_read');
    expect(asks('selectedSellerId=101')).toBe('no_read');
    expect(asks('selectedOfferId=BD84CC2E39073406AAC2FEBBD1104247')).toBe('read');
    expect(asks('athbdg=L1400')).toBe('read');
    const unstated = changed(phone, (p) => {
      p.conditionV2 = null;
      p.conditionOffers = [];
      p.isConditionNew = null;
    });
    expect(read(unstated, PHONE).kind).toBe('no_read');
  });

  it('a selector is checked against the item', () => {
    const kind = (s: VariantSelector) => read(shirt, SHIRT, s).kind;
    expect(kind({ sku: '1170634732' })).toBe('read');
    expect(kind({ variantId: '1EI2KTEMUIFG' })).toBe('read');
    expect(kind({ code: '196062110488' })).toBe('read');
    expect(kind({ options: { color: 'yellow', 'clothing size': 'M' } })).toBe('read');
    expect(kind({ options: {} })).toBe('read');
    const others: VariantSelector[] = [
      { sku: '1651765271' },
      { variantId: '4GA9WPQOCCHT' },
      { code: '1' },
      { options: { Color: 'White' } },
      { sku: '1170634732', options: { Color: 'White' } },
      { options: { Material: 'Cotton' } },
    ];
    for (const s of others)
      expect(expectNoRead(read(shirt, SHIRT, s)).reason).toBe('variant_not_found');
    const unknown = request(SHIRT, { options: { Material: 'Cotton' } });
    expect(readWalmart(unknown, page(shirt, SHIRT)).unconfirmed).toBe(true);
    // Intake keeps the link's own parameter as an option.
    expect(read(phone, PHONE, { options: { conditionGroupCode: '2' } }).kind).toBe('read');
    expect(read(phone, PHONE, { options: { conditionGroupCode: '1' } }).kind).toBe('no_read');
  });

  it("an offer or a seller the link names is checked against the page's own", () => {
    const offerId = 'BD84CC2E39073406AAC2FEBBD1104247';
    const sellerId = '8C8D812CF8D942989D2FCFFABDDFBB28';
    const catalogSellerId = '101410689';
    const phone = changed(fixture('walmartcom-iphone-restored.html'), (p) => {
      p.catalogSellerId = 101410689;
    });
    for (const [name, value] of [
      ['selectedOfferId', offerId],
      ['selectedSellerId', sellerId],
      ['selectedSellerId', catalogSellerId],
      ['sellerid', catalogSellerId],
    ] as const) {
      const url = `${PHONE}&${name}=${value}`;
      expect(read(phone, url).kind).toBe('read');
      // Intake keeps the link's own parameters as options.
      const echo = { conditionGroupCode: '2', [name]: value };
      expect(read(phone, url, { options: echo }).kind).toBe('read');
      // Not in the link, or with another value than it has: nothing has checked it.
      expect(read(phone, PHONE, { options: echo }).kind).toBe('no_read');
      expect(read(phone, url, { options: { [name]: 'X' } }).kind).toBe('no_read');
      const wrong = `${PHONE}&${name}=X`;
      expect(read(phone, wrong).kind).toBe('no_read');
      expect(read(phone, wrong, { options: { [name]: 'X' } }).kind).toBe('no_read');
    }
    // Any other parameter of the link stays an option the record must have.
    const other = read(phone, `${PHONE}&size=9`, { options: { size: '9' } });
    expect(expectNoRead(other).reason).toBe('variant_not_found');
    const color = read(shirt, `${SHIRT}?Color=White`, { options: { Color: 'White' } });
    expect(expectNoRead(color).reason).toBe('variant_not_found');
  });

  it('variants that do not settle on this item are refused', () => {
    const own = '1EI2KTEMUIFG';
    const changes: Change[] = [
      (p) => {
        delete p.variantsMap[own];
      },
      (p) => {
        p.variantsMap[own].usItemId = '1651765271';
      },
      (p) => {
        p.selectedVariantIds.pop();
      },
      (p) => {
        p.selectedVariantIds[0] = 'actual_color-white';
      },
      (p) => {
        p.variantCriteria[0].variantList[0].selected = true;
      },
      (p) => {
        p.variantCriteria = [];
      },
      (p) => {
        p.variantsMap[own].variants = ['actual_color-white'];
      },
    ];
    for (const change of changes)
      expect(expectNoRead(read(changed(shirt, change), SHIRT)).reason).toBe('variant_not_found');
    const otherPrice = changed(shirt, (p) => {
      p.variantsMap[own].priceInfo.currentPrice.price = 7.73;
    });
    expect(expectNoRead(read(otherPrice, SHIRT)).reason).toBe('multiple_prices');
  });

  it('variants whose lists do not fit together are refused', () => {
    const own = '1EI2KTEMUIFG';
    const changes: Change[] = [
      // One option less than the chosen ids, and one chosen id less than the options.
      (p) => {
        p.variantCriteria.pop();
      },
      (p) => {
        p.selectedVariantIds.pop();
        p.variantsMap[own].variants.pop();
      },
      // The item's entry has an id more, or another one.
      (p) => {
        p.variantsMap[own].variants.push('material-cotton');
      },
      (p) => {
        p.variantsMap[own].variants[0] = 'actual_color-white';
      },
      // A second value chosen after the item's own.
      (p) => {
        p.variantCriteria[0].variantList.push({ id: 'x', name: 'Teal', selected: true });
      },
      // Two options of one name.
      (p) => {
        p.variantCriteria[1].name = p.variantCriteria[0].name;
      },
      // No options, but one of these says that the item is one of several.
      (p) => {
        Object.assign(p, { variantCriteria: null, selectedVariantIds: [], variantsMap: null });
      },
      (p) => {
        Object.assign(p, { variantCriteria: null, classType: 'REGULAR', variantsMap: null });
      },
      (p) => {
        Object.assign(p, { variantCriteria: null, classType: 'REGULAR', selectedVariantIds: [] });
      },
    ];
    for (const change of changes)
      expect(expectNoRead(read(changed(shirt, change), SHIRT)).reason).toBe('variant_not_found');
  });

  it('a count of offers that is not one offer does not settle it', () => {
    const counts = (transactable: unknown, additional: unknown) =>
      read(
        changed(withoutJsonLd(fixture('walmartca-airpods.html')), (p) => {
          p.transactableOfferCount = transactable;
          p.additionalOfferCount = additional;
        }),
        PODS,
      );
    for (const [transactable, additional] of [
      [1, null],
      [0, null],
      [null, null],
      [1, 0],
    ])
      expect(counts(transactable, additional).kind).toBe('read');
    for (const [transactable, additional] of [
      [2, null],
      [null, 3],
      [1, 3],
      ['many', null],
      [null, 'many'],
      [-1, null],
    ])
      expect(expectNoRead(counts(transactable, additional)).reason).toBe('multiple_prices');
  });

  it("offers that do not settle on the page's own are refused", () => {
    const changes: Change[] = [
      (p) => {
        p.selectedOfferId = 'X';
      },
      // Seven offers and none named as the chosen one.
      (p) => {
        p.selectedOfferId = null;
      },
      (p) => {
        p.offerId = null;
      },
      (p) => {
        p.conditionOffers[0].offerId = 'X';
      },
      (p) => {
        p.conditionOffers[0].price.price = 254.99;
      },
    ];
    for (const change of changes)
      expect(expectNoRead(read(changed(phone, change), PHONE)).reason).toBe('multiple_prices');
  });
});

describe("Walmart's embedded data: what is not the price", () => {
  const html = fixture('walmartcom-aroma.html');
  const after = (change: Change) => read(changed(html, change), AROMA);

  it('an instalment, a floor, a range or a price per measure is refused', () => {
    const texts = ['$36.97/mo', 'From $36.97', '$36.97 - $50.00', '$36.97/lb', 'call us', null];
    for (const text of texts) {
      const outcome = after((p) => {
        p.priceInfo.currentPrice.priceString = text;
      });
      expect(outcome.kind).toBe('no_read');
    }
    const range = after((p) => {
      p.priceInfo.priceRange = { minPrice: 30, maxPrice: 40 };
    });
    expect(expectNoRead(range).reason).toBe('multiple_prices');
  });

  it('two figures for the price that differ are refused', () => {
    const outcome = after((p) => {
      p.priceInfo.currentPrice.priceString = '$35.97';
    });
    expect(expectNoRead(outcome).reason).toBe('multiple_prices');
  });

  it('the shown price is the money and nothing else, whether the currency is known or not', () => {
    const shows = (text: unknown, currencyUnit: string | null) =>
      after((p) => {
        Object.assign(p.priceInfo.currentPrice, { priceString: text, currencyUnit });
      });
    for (const currency of ['USD', null]) {
      for (const text of ['$36.97', 'Now $36.97']) expect(shows(text, currency).kind).toBe('read');
      for (const text of [
        '$99.99',
        '$36.97/mo',
        '$3/mo',
        'From $36.97',
        '$36.97 - $50.00',
        '$36.97/lb',
        'Subscribe & save $36.97',
        '$36.97 for members',
        '$36.97 down',
        '$36.97 off',
        'est. $36.97',
        'Now est. $36.97',
        '2 for $36.97',
        '$36.97+',
        '-$36.97',
        'CA$36.97',
        'call us',
        null,
      ])
        expect([text, currency, shows(text, currency).kind]).toEqual([text, currency, 'no_read']);
    }
  });

  it('a price over a thousand or in whole dollars agrees with its text', () => {
    const priced = (price: number | string, text: string, currencyUnit: string | null) =>
      after((p) => {
        Object.assign(p.priceInfo.currentPrice, {
          price,
          priceString: text,
          variantPriceString: text,
          priceDisplay: text,
          currencyUnit,
        });
        p.conditionOffers[0].price = { price, priceString: text };
      });
    for (const [price, text, minor] of [
      [1299, '$1,299.00', 129900],
      [1299.5, '$1,299.50', 129950],
      ['5.00', '$5', 500],
      [0.07, '$0.07', 7],
    ] as const) {
      expect(expectRead(priced(price, text, 'USD')).sticker).toBe(minor);
      expect(expectRead(priced(price, text, null)).currency).toBe('unknown');
    }
    for (const currency of ['USD', null]) {
      expect(priced(1299, '$1.299', currency).kind).toBe('no_read');
      expect(priced(1299, '$12.99', currency).kind).toBe('no_read');
      expect(priced(0, '$0.00', currency).kind).toBe('no_read');
    }
  });

  it("every place that states the item's price must state the same", () => {
    const shirt = fixture('walmartcom-hanes-variants.html');
    const own = (p: Data) => p.variantsMap['1EI2KTEMUIFG'].priceInfo;
    const changes: Change[] = [
      (p) => {
        p.priceInfo.currentPrice.priceDisplay = 'From $7.71';
      },
      (p) => {
        p.priceInfo.currentPrice.priceDisplay = '$7.00';
      },
      (p) => {
        p.priceInfo.currentPrice.variantPriceString = '$7.00';
      },
      (p) => {
        p.priceInfo.priceReducedDisplay = 'Now $7.00';
      },
      (p) => {
        p.conditionOffers.find((o: Data) => o.offerId === p.offerId).price.priceString = '$7.00';
      },
      (p) => {
        own(p).currentPrice.price = 9.99;
      },
      (p) => {
        own(p).currentPrice.priceString = '$9.99';
      },
      (p) => {
        own(p).currentPrice.currencyUnit = 'CAD';
      },
    ];
    for (const currencyUnit of ['USD', null]) {
      const unit: Change = (p) => {
        p.priceInfo.currentPrice.currencyUnit = currencyUnit;
        own(p).currentPrice.currencyUnit = currencyUnit;
      };
      expect(read(changed(shirt, unit), SHIRT).kind).toBe('read');
      for (const change of changes) {
        const both: Change = (p) => {
          unit(p);
          change(p);
        };
        expect(expectNoRead(read(changed(shirt, both), SHIRT)).reason).toMatch(
          /^(multiple_prices|unreadable_price)$/,
        );
      }
    }
  });

  it('a range with only one of its ends stated is a range', () => {
    for (const priceRange of [
      { minPrice: 30, maxPrice: null },
      { minPrice: null, maxPrice: 40 },
    ]) {
      const outcome = after((p) => {
        p.priceInfo.priceRange = priceRange;
      });
      expect(expectNoRead(outcome).reason).toBe('multiple_prices');
    }
  });

  it('a "was" price in another currency is not kept, and tags in a name are not its words', () => {
    const was = (currencyUnit: string | null) =>
      expectRead(
        after((p) => {
          p.priceInfo.wasPrice = { price: 50, priceString: '$50.00', currencyUnit };
          p.name = '<b>Rice</b> Cooker';
        }),
      );
    expect(was('USD')).toMatchObject({ referenceClaimed: 5000, title: 'Rice Cooker' });
    expect(was(null).referenceClaimed).toBe(5000);
    expect(was('CAD').referenceClaimed).toBeNull();
  });

  it('a price with a condition, of another unit, for members or businesses, or hidden is refused', () => {
    const changes: Change[] = [
      (p) => {
        p.priceInfo.priceDisplayCodes.finalCostByWeight = true;
      },
      (p) => {
        p.priceInfo.priceDisplayCodes.priceDisplayCondition = ' avg price';
      },
      (p) => {
        p.priceInfo.priceDisplayCodes.isB2BPrice = true;
      },
      (p) => {
        p.priceInfo.priceDisplayCodes.submapType = 'CART';
      },
      (p) => {
        p.priceInfo.priceDisplayCodes.priceDisplayType = 'OTHER';
      },
      (p) => {
        p.salesUnit = 'PACK_WEIGHT';
      },
      (p) => {
        p.isEarlyAccessItem = true;
      },
      (p) => {
        p.earlyAccessEvent = true;
      },
      (p) => {
        p.buyBoxSuppression = true;
      },
      // The same flags written as text.
      (p) => {
        p.buyBoxSuppression = 'true';
      },
      (p) => {
        p.priceInfo.priceDisplayCodes.finalCostByWeight = 'true';
      },
    ];
    for (const change of changes) expect(expectNoRead(after(change)).reason).toBe('no_price');
  });

  it('a list, "was", subscription or other seller\'s price never stands in for a missing one', () => {
    const outcome = after((p) => {
      const other = p.priceInfo.currentPrice;
      p.priceInfo.currentPrice = null;
      p.priceInfo.listPrice = other;
      p.priceInfo.wasPrice = other;
      p.priceInfo.subscriptionPrice = other;
      p.secondaryOfferPrice = { currentPrice: other };
    });
    expect(expectNoRead(outcome).reason).toBe('no_price');
  });

  it('the currency is the one the data states; without one it is resolved or unknown', () => {
    const unstated: Change = (p) => {
      p.priceInfo.currentPrice.currencyUnit = null;
    };
    expect(expectRead(after(unstated))).toMatchObject({ currency: 'unknown', sticker: null });
    const ca = withoutJsonLd(changed(fixture('walmartca-airpods.html'), unstated));
    expect(expectRead(read(ca, PODS))).toMatchObject({ currency: 'CAD', sticker: 29900 });
    const marked = after((p) => {
      p.priceInfo.currentPrice.priceString = 'CA$36.97';
    });
    expect(marked.kind).toBe('no_read');
  });

  it("stock that is not stated, disagrees or is one store's is unknown", () => {
    const changes: Change[] = [
      (p) => {
        p.availabilityStatus = null;
      },
      (p) => {
        p.availabilityStatus = 'PRE_ORDER';
      },
      (p) => {
        p.itemPageAvailabilityStatus = 'OUT_OF_STOCK';
      },
      (p) => {
        p.preOrder.isPreOrder = true;
      },
      (p) => {
        p.offerType = 'STORE_ONLY';
      },
      (p) => {
        p.availabilityStatusV2.value = 'OUT_OF_STOCK';
      },
      (p) => {
        p.conditionOffers[0].availabilityStatus.value = 'OUT_OF_STOCK';
      },
    ];
    for (const change of changes) expect(expectRead(after(change)).availability).toBe('unknown');
    const shirt = changed(fixture('walmartcom-hanes-variants.html'), (p) => {
      p.variantsMap['1EI2KTEMUIFG'].availabilityStatus = 'OUT_OF_STOCK';
    });
    expect(expectRead(read(shirt, SHIRT)).availability).toBe('unknown');
  });

  it('the condition is what the data says; words that disagree or that we do not know are refused', () => {
    const condition = (change: Change) => {
      const outcome = after(change);
      return outcome.kind === 'read' ? outcome.read.condition : outcome.kind;
    };
    const says =
      (text: string, isNew: boolean): Change =>
      (p) => {
        p.conditionV2 = { groupCode: 9, groupText: text };
        p.isConditionNew = isNew;
        p.conditionOffers = [];
      };
    expect(condition(says('Open Box', false))).toBe('open_box');
    expect(condition(says('Pre-Owned', false))).toBe('used');
    expect(condition(says('Scratch', false))).toBe('no_read');
    expect(condition(says('Restored', true))).toBe('no_read');
    expect(condition(says('New', false))).toBe('no_read');
    const unstated: Change = (p) => {
      p.conditionV2 = null;
      p.isConditionNew = null;
      p.conditionOffers = [];
    };
    expect(condition(unstated)).toBe('unknown');
    const offerDiffers: Change = (p) => {
      p.conditionOffers[0].condition.groupText = 'Restored';
    };
    expect(condition(offerDiffers)).toBe('no_read');
  });

  it('every place that states the condition counts, as do flags written as text', () => {
    const condition = (fields: Data, offer: Data | null = null) => {
      const outcome = after((p) => {
        const none = { conditionV2: null, isConditionNew: null, isPreowned: null };
        Object.assign(p, none, fields);
        if (offer === null) p.conditionOffers = [];
        else Object.assign(p.conditionOffers[0], { condition: null, isConditionNew: null }, offer);
      });
      return outcome.kind === 'read' ? outcome.read.condition : expectNoRead(outcome).reason;
    };
    const isNew = { groupText: 'New' };
    const restored = { groupCode: 2, groupText: 'Restored' };
    expect(condition({ isConditionNew: true })).toBe('new');
    expect(condition({ isConditionNew: 'true' })).toBe('new');
    expect(condition({}, { isConditionNew: true })).toBe('new');
    // The group's words decide; without them, the condition's own.
    expect(condition({ conditionV2: { text: 'New' } })).toBe('new');
    expect(condition({ conditionV2: { text: 'Restored: Like New' } })).toBe('no_price');
    expect(condition({ conditionV2: { text: 'Restored: Like New', groupText: 'Restored' } })).toBe(
      'refurbished',
    );
    expect(condition({ conditionV2: restored, isPreowned: true })).toBe('refurbished');
    // Said not to be new, and nothing says what it is.
    expect(condition({ isConditionNew: false })).toBe('no_price');
    expect(condition({ isConditionNew: 'false' })).toBe('no_price');
    expect(condition({ isPreowned: true })).toBe('no_price');
    // Statements that disagree.
    expect(condition({ isConditionNew: true, isPreowned: true })).toBe('no_price');
    expect(condition({ conditionV2: isNew, isPreowned: true })).toBe('no_price');
    expect(condition({ conditionV2: isNew }, { isConditionNew: false })).toBe('no_price');
    expect(condition({ conditionV2: restored }, { isConditionNew: true })).toBe('no_price');
    const shirt = changed(fixture('walmartcom-hanes-variants.html'), (p) => {
      p.variantsMap['1EI2KTEMUIFG'].condition = restored;
    });
    expect(expectNoRead(read(shirt, SHIRT)).reason).toBe('no_price');
  });
});

describe("Walmart's embedded data: hostile pages", () => {
  const around = (body: string) => `<!DOCTYPE html><html><body>${body}</body></html>`;
  const script = (body: string) =>
    around(`<script id="__NEXT_DATA__" type="application/json">${body}</script>`);
  const wrap = (product: string) =>
    script(`{"props":{"pageProps":{"initialData":{"data":{"product":${product}}}}}}`);

  it('broken, empty and odd data never throws and never reads', () => {
    const bodies = [
      '',
      '{',
      'null',
      '[]',
      '"x"',
      '{"props":[]}',
      '{"props":{"pageProps":{"initialData":{"data":{"product":7}}}}}',
      '{"__proto__":{"props":{}}}',
    ];
    for (const body of bodies) expect(read(script(body), AROMA).kind).toBe('not_applicable');
    const priced = (price: string, text: string) =>
      `{"usItemId":"14275458444","offerId":"a","salesUnit":"EACH","priceInfo":{"currentPrice":{"price":${price},"priceString":"${text}","currencyUnit":"USD"}}}`;
    expect(read(wrap(priced('5', '$5')), AROMA).kind).toBe('read');
    for (const product of [
      '{}',
      '{"usItemId":["14275458444"]}',
      '{"usItemId":"14275458444","priceInfo":"x","variantCriteria":{"a":1},"conditionOffers":"y"}',
      priced('{"a":1}', '$5'),
      priced('-5', '$5'),
      priced('1e3', '$1000'),
      priced('[5,6]', '$5'),
    ])
      expect(read(wrap(product), AROMA).kind).toBe('no_read');
  });

  it('data in a template, in a comment or in two scripts of the name is not read', () => {
    const real = (SCRIPT.exec(fixture('walmartcom-aroma.html')) as RegExpExecArray)[0];
    expect(read(around(real), AROMA).kind).toBe('read');
    for (const body of [`<template>${real}</template>`, `<!-- ${real} -->`, `${real}${real}`])
      expect(read(around(body), AROMA).kind).toBe('not_applicable');
  });

  it('data nested too deep or with too many values is too much work, in bounded time', () => {
    const deep = '['.repeat(50_000) + ']'.repeat(50_000);
    const many = `[${'0,'.repeat(WALMART_LIMITS.nodes)}0]`;
    const started = performance.now();
    for (const value of [deep, many]) {
      const outcome = read(wrap(`{"usItemId":"14275458444","x":${value}}`), AROMA);
      expect(expectNoRead(outcome).reason).toBe('too_much_work');
    }
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it('a figure longer than any price is refused before it is taken apart', () => {
    // Zeros that do not end the fraction: looking for the last ones took over 40 s at 200,000.
    const long = `5.${'0'.repeat(20_000)}1`;
    for (const key of ['price', 'priceString']) {
      const html = changed(fixture('walmartcom-aroma.html'), (p) => {
        p.priceInfo.currentPrice[key] = key === 'price' ? long : `$${'9'.repeat(20_000)}`;
      });
      expect(expectNoRead(read(html, AROMA)).reason).toBe('unreadable_price');
    }
  });

  it('very many options, offers and long texts stay bounded', () => {
    const big = changed(fixture('walmartcom-hanes-variants.html'), (p) => {
      p.name = 'x'.repeat(1_000_000);
      const extra = Array.from({ length: 20_000 }, (_, i) => ({ id: `c${i}`, selected: false }));
      p.variantCriteria[0].variantList.push(...extra);
      p.conditionOffers.push(...extra.map((e) => ({ offerId: e.id })));
    });
    const started = performance.now();
    const r = expectRead(read(big, SHIRT));
    expect(performance.now() - started).toBeLessThan(5000);
    expect(r.title?.length).toBe(500);
    expect(r.sticker).toBe(771);
  });

  it('the same offer listed twice does not settle it', () => {
    const twice = changed(fixture('walmartcom-aroma.html'), (p) => {
      p.conditionOffers.push(p.conditionOffers[0]);
    });
    expect(expectNoRead(read(twice, AROMA)).reason).toBe('multiple_prices');
  });
});
