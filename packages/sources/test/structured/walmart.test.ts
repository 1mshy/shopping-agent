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
        p.buyBoxSuppression = true;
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
    ];
    for (const change of changes) expect(expectRead(after(change)).availability).toBe('unknown');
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
