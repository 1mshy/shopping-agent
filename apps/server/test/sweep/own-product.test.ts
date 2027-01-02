// Another product at the listing's address (S§5.8, unit P2-S11): a shop gives a product's handle to
// another product, or redirects its address. Only the platform's own product id refuses an answer;
// a SKU, a title the listing has had or a variant id can accept one and never refuse it; with no id
// known, or none stated, every read is taken as it was before the rule. Through the real reader ladder and the real
// platform readers over a scripted shop. No network.
import { schema } from '@agentic-dasher/db';
import type { Fetcher, FetcherResult } from '@agentic-dasher/fetch';
import type { FetchOutcome } from '@agentic-dasher/shared';
import type { StatedProduct } from '@agentic-dasher/sources';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { endedAtListingPage } from '../../src/sweep/gone.ts';
import { checkListing, type SweepDeps } from '../../src/sweep/index.ts';
import type { SweepLogRecord } from '../../src/sweep/log.ts';
import {
  ELSEWHERE_HOLD_MS,
  elsewhereAfter,
  productIdToKeep,
  sameProductPage,
  skusOf,
  strangerAt,
  titleKey,
  whoseAnswer,
} from '../../src/sweep/own.ts';
import { type ObservationRow, titlesOf } from '../../src/sweep/rows.ts';
import {
  Clock,
  checkRow,
  depsOf,
  eventsOf,
  follow,
  insertListing,
  insertStore,
  insertWatch,
  listingRow,
  MIN,
  observationsOf,
  Script,
  storeRow,
  TempDb,
} from './harness.ts';

const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const HOST = 'https://shop.example.ca';
const URL_OWN = `${HOST}/products/widget`;

// ---------------------------------------------------------------------------------------------
// The two decisions, alone.

type Known = Parameters<typeof whoseAnswer>[0];
const known = (over: Partial<Known> = {}): Known => ({
  urlCanonical: URL_OWN,
  platformProductId: '900',
  externalId: '901',
  sku: 'W-1',
  title: 'Widget',
  variant: {},
  variantPin: null,
  variantsSeen: null,
  ...over,
});
const stated = (over: Partial<StatedProduct> = {}): StatedProduct => ({
  id: '700',
  variantIds: ['701'],
  skus: ['G-1'],
  title: 'Gadget',
  url: URL_OWN,
  ...over,
});

/** What decided it, or `other` or `unknown`. */
const whose = (k: Known, s: StatedProduct, titles: readonly string[] = []) => {
  const w = whoseAnswer(k, s, () => titles);
  return w.whose === 'own' ? w.by : w.whose;
};

describe('whose answer it is', () => {
  it("is another product's only by the platform's product id", () => {
    expect(whose(known(), stated())).toBe('other');
    expect(whose(known(), stated({ url: `${HOST}/products/gadget` }))).toBe('other');
    // The same product id, whatever else it states.
    expect(whose(known(), stated({ id: '900' }))).toBe('product');
    expect(whose(known(), stated({ id: '900', url: `${HOST}/products/renamed` }))).toBe('product');
  });

  it('judges nothing where one side states no product id', () => {
    expect(whose(known({ platformProductId: null }), stated())).toBe('unknown');
    expect(whose(known(), stated({ id: null }))).toBe('unknown');
  });

  it('is its own by any variant id the listing knows, at any address', () => {
    const by = (over: Partial<Known>) =>
      whose(
        known({ externalId: null, sku: null, ...over }),
        stated({ variantIds: ['55'], url: `${HOST}/products/renamed` }),
      );
    expect(by({ externalId: '55' })).toBe('variant');
    expect(by({ urlCanonical: `${URL_OWN}?variant=55` })).toBe('variant');
    const selector = { variantId: '55' };
    const pin = { by: 'default', key: 'id:55', selector, label: 'Red', named: true } as const;
    expect(by({ variantPin: pin })).toBe('variant');
    const seen = [{ key: 'id:55', label: 'Red', selector }];
    expect(
      by({ variantsSeen: { observedAt: '2026-11-20T09:00:00.000Z', chosen: null, seen } }),
    ).toBe('variant');
    expect(by({})).toBe('other');
  });

  it('is its own by its SKU at its own address only', () => {
    expect(whose(known(), stated({ skus: ['x', ' w-1 '] }))).toBe('sku');
    const elsewhere = stated({ skus: ['W-1'], url: `${HOST}/products/gadget` });
    expect(whose(known(), elsewhere)).toBe('other');
    // No SKU on one side is no SKU in common.
    expect(whose(known({ sku: ' ' }), stated({ skus: [' '] }))).toBe('other');
  });

  it('is its own by any title it has had, at its own address only, whatever the SKUs say', () => {
    expect(whose(known(), stated({ title: 'Widget' }))).toBe('title');
    expect(whose(known({ sku: null }), stated({ title: 'WIDGET', skus: [] }))).toBe('title');
    expect(whose(known(), stated({ title: 'Widget Pro' }), ['Widget', 'Widget Pro'])).toBe('title');
    expect(whose(known(), stated({ title: 'Widget Pro' }), ['Widget'])).toBe('other');
    const elsewhere = stated({ title: 'Widget', url: `${HOST}/products/widget-1` });
    expect(whose(known(), elsewhere, ['Widget'])).toBe('other');
    // The whole title, not a part of it; and no title is no title in common.
    expect(whose(known({ title: 'Widget - Blue' }), stated({ title: 'Widget' }))).toBe('other');
    expect(whose(known({ title: ' ' }), stated({ title: null }), [' - '])).toBe('other');
    expect(whose(known({ title: '…' }), stated({ title: '- . -' }))).toBe('other');
  });

  it('says what the two sides state of the SKU', () => {
    expect(skusOf(known(), stated({ skus: ['x', ' w-1 '] }))).toBe('agree');
    expect(skusOf(known(), stated())).toBe('differ');
    expect(skusOf(known({ sku: ' ' }), stated())).toBe('missing');
    expect(skusOf(known(), stated({ skus: [' '] }))).toBe('missing');
  });
});

describe('two titles', () => {
  it('are one without case, accents, spacing, quotes, dashes, commas and full stops', () => {
    for (const [a, b] of [
      ['Widget 500 ml', 'Widget 500ml'],
      ['Widget - Blue', 'Widget – Blue'],
      ['Widget, Blue', ' WIDGET  Blue'],
      ["Kid's Widget", 'Kid’s Widget'],
      ['Café Set No. 5', 'Cafe Set No 5'],
      ['Widget 1,5 L', 'Widget 1.5L'],
      [`Widget ${'x'.repeat(600)}`, `Widget ${'x'.repeat(493)}`],
    ] as const)
      expect(titleKey(a), `${a} | ${b}`).toBe(titleKey(b));
  });

  it('are two by any other sign, and by a decimal mark', () => {
    for (const [a, b] of [
      ['Phone S24', 'Phone S24+'],
      ['Guide to C', 'Guide to C#'],
      ['Guide to C', 'Guide to C++'],
      ['Widget 50', 'Widget 50%'],
      ['Tom & Co', 'Tom Co'],
      ['Widget 1.5 L', 'Widget 15 L'],
      ['Widget 1/2', 'Widget 12'],
      ['Widget', 'Widget 2'],
      ['Widget - Blue', 'Widget - Red'],
    ] as const)
      expect(titleKey(a), `${a} | ${b}`).not.toBe(titleKey(b));
  });
});

describe('the product id a listing keeps', () => {
  const UNKNOWN = { whose: 'unknown' } as const;
  const keep = (k: Partial<Known>, s: Partial<StatedProduct>, first = false) =>
    productIdToKeep(
      known({ platformProductId: null, externalId: null, ...k }),
      stated(s),
      UNKNOWN,
      first,
    );

  it('comes from its first answer ever at its own address', () => {
    expect(keep({ title: URL_OWN }, {}, true)).toBe('700');
    expect(keep({ title: URL_OWN }, { url: `${HOST}/products/gadget` }, true)).toBeNull();
    expect(keep({ title: URL_OWN }, { id: null }, true)).toBeNull();
  });

  it('comes later only from an answer with its adopted title and no contradicting variant id', () => {
    expect(keep({}, { title: 'widget' })).toBe('700');
    expect(keep({ title: 'Kid’s Widget' }, { title: "Kid's widget" })).toBe('700');
    expect(keep({ title: 'Widget | The Shop' }, { title: 'Widget' })).toBe('700');
    expect(keep({ title: 'Widget – The Shop' }, { title: 'Widget' })).toBe('700');
    // "Widget Pro" is not "Widget", and a SKU in common is no proof here.
    expect(keep({ title: 'Widget Pro' }, { title: 'Widget' })).toBeNull();
    expect(keep({}, { title: 'Gadget', skus: ['W-1'] })).toBeNull();
    expect(keep({}, { title: null })).toBeNull();
    expect(keep({ externalId: '901' }, { title: 'Widget', variantIds: ['701'] })).toBeNull();
    expect(keep({ externalId: '701' }, { title: 'Widget', variantIds: ['701'] })).toBe('700');
    expect(keep({}, { title: 'Widget', url: `${HOST}/products/gadget` })).toBeNull();
  });

  it('follows a product the shop made again, once the answer was judged its own', () => {
    const now = (s: Partial<StatedProduct>) => {
      const answer = stated(s);
      return productIdToKeep(
        known(),
        answer,
        whoseAnswer(known(), answer, () => []),
        false,
      );
    };
    expect(now({ skus: ['W-1'] })).toBe('700');
    expect(now({ title: 'Widget' })).toBe('700');
    expect(now({ id: '900' })).toBeNull();
    expect(now({})).toBeNull();
    // Its own by a variant's id, but at another address.
    expect(now({ variantIds: ['901'], url: `${HOST}/products/renamed` })).toBeNull();
  });
});

describe('two addresses of one product page', () => {
  it('compares a Shopify handle on its site, else the path', () => {
    const same = [
      [URL_OWN, `${HOST}/en-ca/products/Widget?variant=5`],
      [URL_OWN, 'https://www.shop.example.ca/collections/all/products/widget/'],
      [`${URL_OWN}#variant=id%3A5`, URL_OWN],
      [`${HOST}/product/tent/`, `${HOST}/product/tent`],
    ] as const;
    for (const [a, b] of same) expect(sameProductPage(a, b), `${a} ${b}`).toBe(true);
    const other = [
      [URL_OWN, `${HOST}/products/gadget`],
      [URL_OWN, 'https://other.example/products/widget'],
      [`${HOST}/product/tent`, `${HOST}/product/tent-6`],
      [URL_OWN, 'nonsense'],
    ] as const;
    for (const [a, b] of other) expect(sameProductPage(a, b), `${a} ${b}`).toBe(false);
  });
});

describe("the pages known to be another product's (P2-S31)", () => {
  const at = (handle: string) => `${HOST}/products/${handle}`;
  const [T1, T2, T3] = [1, 2, 3].map((d) => `2026-12-0${d}T09:00:00.000Z`) as [
    string,
    string,
    string,
  ];
  const pageOf = (id: string, handle: string, since = T2) => ({ id, url: at(handle), since });
  const [ONE, TWO, THREE] = [pageOf('700', 'one'), pageOf('701', 'two'), pageOf('702', 'three')];
  const after = (
    pages: readonly { id: string; url: string; since: string }[],
    said: { own?: StatedProduct; other?: StatedProduct; shown?: boolean; at?: string },
    listing: Partial<Known> = {},
  ) =>
    elsewhereAfter(known(listing), pages, {
      own: null,
      other: null,
      shown: false,
      at: T2,
      ...said,
    });

  it('are named by the endpoint, the last named first, one of each page, twenty at most', () => {
    expect(after([], { other: stated(ONE) })).toEqual([ONE]);
    expect(after([ONE], { other: stated(TWO) })).toEqual([TWO, ONE]);
    expect(after([TWO, ONE], { other: stated(ONE) })).toEqual([ONE, TWO]);
    // The page has gone on to a third product.
    expect(after([TWO, ONE], { other: stated({ ...ONE, id: '709' }) })).toEqual([
      { ...ONE, id: '709' },
      TWO,
    ]);
    const twenty = Array.from({ length: 20 }, (_, n) => pageOf(`8${n}`, `p${n}`));
    expect(after(twenty, { other: stated(ONE) })).toEqual([ONE, ...twenty.slice(0, 19)]);
  });

  it('are named only where both sides state a SKU and the two differ', () => {
    const keeps = (sku: string | null, skus: readonly string[], variantIds = ['701']) =>
      after([], { other: stated({ ...ONE, skus, variantIds }) }, { sku }).length === 1;
    expect(keeps('W-1', ['G-1'])).toBe(true);
    expect(keeps('W-1', ['G-1', 'G-2'], ['701', '702'])).toBe(true);
    // A side that states none.
    for (const sku of [null, '', ' ', ' - ']) expect(keeps(sku, ['G-1']), `${sku}`).toBe(false);
    for (const skus of [[], [' '], ['-']]) expect(keeps('W-1', skus), `${skus}`).toBe(false);
    expect(keeps('W-1', [], [])).toBe(false);
    // The same one, among others too, whatever its case, spaces and dashes.
    for (const same of ['W-1', ' w-1 ', 'W - 1', 'W\u20131', 'W 1', 'w1'])
      expect(keeps('W-1', ['G-1', same], ['701', '702']), same).toBe(false);
    // A variant without one may be the listing's.
    expect(keeps('W-1', ['G-1'], ['701', '702'])).toBe(false);
    // A decimal mark tells two apart.
    expect(keeps('W1.5', ['W15'])).toBe(true);
  });

  it('are named only where the titles are neither one nor mostly the same words', () => {
    const keeps = (adopted: string, title: string | null) =>
      after([], { other: stated({ ...ONE, title }) }, { title: adopted }).length === 1;
    for (const [adopted, title] of [
      ['Widget', 'WIDGET'],
      ['Widget', 'Widget – Refurbished'],
      ['Widget | The Great Big Shop', 'Widget'],
      ['Kettle-Pro', 'KettlePro'],
      ['Café Press 1.5 L', 'Cafe Press II, 1.5L'],
      ['Harbor Trail Pack 28', 'Trail Pack 28 (2027) by Harbor'],
      // Three of the shorter one's five.
      ['Harbor Trail Pack 28 Blue', 'Harbor Trail Pack 40 Red'],
      ['Чайник Волна 1,7 л', 'Новый чайник Волна 1,7 л'],
      ['Pull mérinos', 'Merinos'],
      // Without spaces between the words, by the signs that stand side by side.
      ['不锈钢电热水壶', '新款不锈钢电热水壶2027'],
      ['ステンレス電気ケトル', '新型ステンレス製電気ケトル'],
      // No word on one side says nothing.
      ['Widget', null],
      ['Widget', ' – '],
      ['★★★', 'Gadget'],
    ] as const)
      expect(keeps(adopted, title), `${adopted} / ${title}`).toBe(false);
    for (const [adopted, title] of [
      ['Widget', 'Gadget'],
      ['不锈钢电热水壶', '手机保护壳'],
      // Vowel signs belong to the word.
      ['काला', 'कोला'],
      // Half of them is not more than half, and a word said twice counts once.
      ['Harbor Kettle', 'Harbor Lamp'],
      ['Harbor Harbor Kettle', 'Harbor Harbor Lamp'],
      // A number is whole: 1.5 is neither 1 nor 5.
      ['Lamp 1.5', 'Hose 1 5'],
    ] as const)
      expect(keeps(adopted, title), `${adopted} / ${title}`).toBe(true);
    // And one kept before is known no longer.
    expect(after([TWO, ONE], { other: stated({ ...ONE, title: 'Widget' }) })).toEqual([TWO]);
  });

  it("hold from the first naming, and anew from each time the listing's own product is shown", () => {
    expect(after([], { other: stated(ONE), at: T3 })).toEqual([{ ...ONE, since: T3 }]);
    // Named again, by this number or another: the shop has shown nothing else in between.
    expect(after([ONE], { other: stated(ONE), at: T3 })).toEqual([ONE]);
    expect(after([ONE], { other: stated({ ...ONE, id: '709' }), at: T3 })).toEqual([
      { ...ONE, id: '709' },
    ]);
    expect(after([ONE], { at: T3 })).toEqual([ONE]);
    const anew = [TWO, ONE].map((page) => ({ ...page, since: T3 }));
    expect(after([TWO, ONE], { shown: true, at: T3 })).toEqual(anew);
    // A clock that was ahead and is set back: no page holds from a time to come.
    expect(after([ONE], { at: T1 })).toEqual([{ ...ONE, since: T1 }]);
  });

  it('end with a later word of the same page that no longer tells the SKUs apart', () => {
    for (const skus of [[], ['W-1']])
      expect(after([TWO, ONE], { other: stated({ ...ONE, skus }) })).toEqual([TWO]);
  });

  it("are as they were where it names none: silent, or another product at the listing's own address", () => {
    expect(after([ONE], {})).toEqual([ONE]);
    expect(after([ONE], { other: stated() })).toEqual([ONE]);
    // An address or an id the record does not take costs the rest nothing.
    expect(after([ONE], { other: stated({ url: at('x'.repeat(2048)) }) })).toEqual([ONE]);
    expect(after([ONE], { other: stated({ ...TWO, id: '7'.repeat(65) }) })).toEqual([ONE]);
  });

  it("end where it states the listing's own product at that very page, and only there", () => {
    expect(after([TWO, ONE], { own: stated({ id: '900', url: ONE.url }) })).toEqual([TWO]);
    expect(after([TWO, ONE], { own: stated({ id: '900' }) })).toEqual([TWO, ONE]);
    // Its own by a variant id, under the product id named before.
    expect(after([ONE], { own: stated(ONE) })).toEqual([]);
    // Its own because a person took that id for the listing's: the shop says what it said.
    expect(after([ONE], { own: stated(ONE) }, { platformProductId: '700' })).toEqual([ONE]);
  });

  it('refuse a page that ended at one of them, by its address, but for the adopted title', () => {
    const refuses = (endedAt: string, title: string | null, listing: Partial<Known> = {}) =>
      strangerAt(known(listing), [ONE, TWO], endedAt, title, T3)?.id ?? null;
    expect(refuses(at('two'), 'Gadget')).toBe('701');
    expect(refuses(`${HOST}/en-ca/products/ONE?variant=5`, 'Gadget')).toBe('700');
    expect(refuses(at('two'), null)).toBe('701');
    expect(refuses(at('three'), 'Gadget')).toBeNull();
    expect(refuses(URL_OWN, 'Gadget')).toBeNull();
    expect(refuses(at('two'), 'WIDGET')).toBeNull();
    expect(refuses(at('two'), 'Widget', { title: 'Widget | The Shop' })).toBeNull();
    expect(refuses(at('two'), 'Widget Pro')).toBe('701');
    // The page's own title is not cut: what follows can be what makes it another product.
    expect(refuses(at('two'), 'Widget – Refurbished')).toBe('701');
    expect(refuses(at('two'), 'Widget | The Shop')).toBe('701');
    expect(refuses(at('two'), 'Gadget', { platformProductId: '701' })).toBeNull();
    expect(strangerAt(known(), [THREE], at('two'), 'Gadget', T3)).toBeNull();
  });

  it('refuse no longer than they hold', () => {
    const after = (ms: number) => new Date(Date.parse(T2) + ms).toISOString();
    const refused = (ms: number) => strangerAt(known(), [TWO], at('two'), 'Gadget', after(ms));
    expect(refused(ELSEWHERE_HOLD_MS - 1)).toEqual(TWO);
    expect(refused(ELSEWHERE_HOLD_MS)).toBeNull();
  });
});

describe("a request that ended at no product's page", () => {
  const ended = (to: string, from = URL_OWN, prefix = '') => endedAtListingPage(from, prefix, to);

  it('is the home page, a collection, a category or a search', () => {
    for (const to of [
      `${HOST}/`,
      `${HOST}/?utm_source=mail`,
      `${HOST}/collections/all`,
      `${HOST}/fr-ca/collections/tents`,
      `${HOST}/search?q=widget`,
      `${HOST}/catalogsearch/result/?q=widget`,
      `${HOST}/product-category/tents/`,
      `${HOST}/shop/`,
      `${HOST}/category/tents`,
      `${HOST}/categories`,
      `${HOST}/search/tents/widget`,
      `${HOST}/catalogsearch/result/index/widget.html`,
    ])
      expect(ended(to), to).toBe(true);
    expect(ended(`${HOST}/en-ca`, `${HOST}/en-ca/products/widget`, '/en-ca')).toBe(true);
  });

  it('is nothing a product can live at, nor a page of another site', () => {
    for (const to of [
      URL_OWN,
      `${HOST}/products/gadget`,
      `${HOST}/collections/all/products/widget`,
      `${HOST}/?p=12`,
      `${HOST}/?product=widget`,
      `${HOST}/shop/widget`,
      `${HOST}/shop?product=widget`,
      `${HOST}/category/tents/widget`,
      `${HOST}/category/widget.html`,
      `${HOST}/collections/home/widget`,
      `${HOST}/collections/widget.html`,
      `${HOST}/fr-ca/collections/home/widget`,
      `${HOST}/product-category/home/widget/`,
      `${HOST}/pages/widget`,
      'https://other.example/',
      'nonsense',
    ])
      expect(ended(to), to).toBe(false);
    // A listing whose own URL is such a page is never judged.
    expect(ended(`${HOST}/`, `${HOST}/?product=widget`)).toBe(false);
    expect(ended(`${HOST}/`, `${HOST}/collections/tents`)).toBe(false);
  });

  it('is the same page with a session in its path', () => {
    for (const to of [
      `${HOST}/;jsessionid=1`,
      `${HOST}/;JSESSIONID=0A1B.node-2!77?utm_source=mail`,
      `${HOST}/;sid=1`,
      `${HOST}/;jsessionid=`,
      `${HOST}/;jsessionid=1;PHPSESSID=2/`,
      `${HOST}/search;jsessionid=1?q=x`,
      `${HOST}/catalogsearch;session_id=1/result?q=x`,
      `${HOST}/shop;jsessionid=1`,
      `${HOST}/collections;jsessionid=1`,
      `${HOST}/collections/all;jsessionid=1`,
      `${HOST}/fr-ca/category;jsessionid=1/tents`,
    ])
      expect(ended(to), to).toBe(true);
    const own = `${HOST}/en-ca/products/widget`;
    expect(ended(`${HOST}/en-ca;jsessionid=1`, own, '/en-ca')).toBe(true);
    expect(ended(`${HOST}/;jsessionid=1`, `${URL_OWN};jsessionid=2`)).toBe(true);
  });

  it('is no such page by a session where a product can live, nor by another path parameter', () => {
    for (const to of [
      `${URL_OWN};jsessionid=1`,
      `${HOST}/collections/all;jsessionid=1/products/widget`,
      `${HOST}/;jsessionid=1/products/widget`,
      `${HOST}/;jsessionid=1?p=12`,
      `${HOST}/shop;jsessionid=1?product=widget`,
      `${HOST}/shop;jsessionid=1/widget`,
      `${HOST}/category;jsessionid=1/tents/widget`,
      `${HOST}/category/widget.html;jsessionid=1`,
      // The parameter can name the product, as a query of the home page's can.
      `${HOST}/;product=widget`,
      `${HOST}/;jsessionid=1;product=widget`,
      `${HOST}/;jsessionid`,
      // An encoded semicolon is a character of the name.
      `${HOST}/%3Bjsessionid=1`,
    ])
      expect(ended(to), to).toBe(false);
    // A listing that lives at such an address is read there, whatever its session is now.
    for (const own of [`${HOST}/;jsessionid=1`, `${HOST}/search;jsessionid=1?q=widget`])
      for (const to of [own, own.replace('=1', '=2')])
        expect(ended(to, own), `${own} ${to}`).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// Whole checks over a scripted shop.

interface Answer {
  readonly status?: number;
  readonly body?: string;
  /** Where the request ended, when not where it was sent. */
  readonly at?: string;
  /** The host is closed until then, by this answer. */
  readonly closedUntil?: number;
  /** What the request met instead of an answer. */
  readonly met?: FetchOutcome;
}
interface Product {
  readonly id?: number;
  readonly handle?: string;
  readonly title?: string;
  readonly variants?: readonly {
    id: number;
    price: number;
    sku?: string;
    available?: boolean;
    title?: string;
  }[];
}

const js = (p: Product, at?: string): Answer => ({
  body: JSON.stringify({
    id: p.id ?? 900,
    handle: p.handle ?? 'widget',
    title: p.title ?? 'Widget',
    options: ['Title'],
    variants: (p.variants ?? [{ id: 901, price: 10_000, sku: 'W-1' }]).map((v) => ({
      available: true,
      title: 'Default Title',
      ...v,
    })),
  }),
  ...(at === undefined ? {} : { at }),
});
const OWN = js({});
const GADGET: Product = {
  id: 700,
  title: 'Gadget',
  variants: [{ id: 701, price: 1_900, sku: 'G-1' }],
};
const page = (title: string, price: string, at?: string): Answer => ({
  body: `<!doctype html><html lang="en-CA"><head><title>${title}</title>
<script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: title,
    offers: {
      '@type': 'Offer',
      price,
      priceCurrency: 'CAD',
      availability: 'https://schema.org/InStock',
    },
  })}</script></head><body><h1>${title}</h1></body></html>`,
  ...(at === undefined ? {} : { at }),
});
const HTML: Answer = { body: '<!doctype html><html><body>Hello</body></html>' };
const NOT_FOUND: Answer = { status: 404, body: '' };

let tmp: TempDb;
let clock: Clock;
let logs: SweepLogRecord[];
let requests: string[];
let answers: { js: Answer; page: Answer };

beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
  logs = [];
  requests = [];
  answers = { js: OWN, page: NOT_FOUND };
});
afterEach(() => tmp.dispose());

const shop: Fetcher = {
  get: async (request): Promise<FetcherResult> => {
    requests.push(`${request.rung} ${request.url}`);
    const api = request.rung === 'api';
    const own = !api || /\.js$|graphql|wp-json/.test(new URL(request.url).pathname);
    const answer = !own ? NOT_FOUND : api ? answers.js : answers.page;
    const closedUntil = answer.closedUntil ?? null;
    if (answer.met) return { outcome: answer.met, response: null, robots: null, closedUntil };
    const status = answer.status ?? 200;
    const contentType = api ? 'application/json' : 'text/html; charset=utf-8';
    const text = answer.body ?? '';
    return {
      outcome: { kind: status === 404 ? 'not_found' : 'ok', rung: request.rung },
      response: {
        status,
        finalUrl: answer.at ?? request.url,
        headers: { 'content-type': contentType },
        setCookies: ['cart_currency=CAD; path=/'],
        contentType,
        body: new TextEncoder().encode(text),
        text,
      },
      robots: null,
      closedUntil,
    };
  },
};

function listingAt(url = URL_OWN, platform: 'shopify' | 'woo' | 'magento' = 'shopify') {
  const storeId = insertStore(tmp.db, { host: 'shop.example.ca' });
  if (platform !== 'shopify') {
    tmp.db.orm.update(schema.store).set({ platform }).where(eq(schema.store.id, storeId)).run();
  }
  return listingIn(storeId, url);
}

function listingIn(storeId: number, url: string) {
  const id = insertListing(tmp.db, clock, { storeId, url });
  // As a pasted link is saved: its URL as the title until a read states one.
  tmp.db.orm.update(schema.listing).set({ title: url }).where(eq(schema.listing.id, id)).run();
  follow(tmp.db, insertWatch(tmp.db, clock), id);
  return id;
}

async function read(
  id: number,
  next: Partial<typeof answers> = {},
  after = HOUR,
  extra: Partial<SweepDeps> = {},
) {
  answers = { ...answers, ...next };
  clock.advance(after);
  requests.length = 0;
  const deps = { ...depsOf(tmp, clock, new Script().read, logs), fetcher: shop };
  const { readListing: _scripted, endpointReaders: _none, ...real } = deps;
  return (await checkListing({ ...real, ...extra }, id, { force: true })).outcome;
}
const keptId = (id: number) => listingRow(tmp.db, id)?.platformProductId;
const prices = (id: number) => observationsOf(tmp.db, id).map((o) => o.sticker);
const failure = () => logs.filter((l) => l.event === 'failed_read').at(-1);
const goneNow = (id: number) =>
  tmp.db.orm
    .update(schema.listing)
    .set({ goneAt: clock.iso() })
    .where(eq(schema.listing.id, id))
    .run();

describe('the address was given to another product', () => {
  it("keeps the product id of the listing's first answer, and stores no price of a stranger", async () => {
    const id = listingAt();
    expect((await read(id)).kind).toBe('read');
    expect(keptId(id)).toBe('900');

    const outcome = await read(id, { js: js(GADGET), page: page('Gadget', '19.00') });
    expect(outcome).toMatchObject({ kind: 'failed', reason: 'no_price', gone: null });
    // The page there is the other product's too, so it is not asked.
    expect(requests).toEqual([`api ${URL_OWN}.js`]);
    expect(prices(id)).toEqual([10_000]);
    expect(listingRow(tmp.db, id)).toMatchObject({ title: 'Widget', platformProductId: '900' });
    expect(failure()).toMatchObject({
      detail: `platform_json: another product answers for the listing: the platform states product 700 at ${URL_OWN}, the listing is product 900`,
      candidates: [],
    });

    // The shop puts the listing's product back.
    expect((await read(id, { js: OWN }, 12 * HOUR)).kind).toBe('read');
    expect(prices(id)).toEqual([10_000, 10_000]);
  });

  it('refuses it whatever the reader made of its price', async () => {
    const id = listingAt(`${URL_OWN}?variant=901`);
    await read(id);
    // The stranger has no variant 901: that refusal is not about the listing's product.
    const outcome = await read(id, { js: js(GADGET), page: page('Gadget', '19.00') });
    expect(outcome).toMatchObject({ kind: 'failed', reason: 'no_price', gone: null });
    expect(failure()).toMatchObject({ candidates: [] });
  });

  it('is still the listing when the shop made its product again: by a variant id, or by its SKU', async () => {
    const id = listingAt();
    await read(id);
    const again = js({
      id: 910,
      title: 'New name',
      variants: [{ id: 911, price: 9_000, sku: 'W-1' }],
    });
    expect((await read(id, { js: again })).kind).toBe('read');
    expect(keptId(id)).toBe('910');
    // The variant id the listing adopted first is still its own.
    const third = js({ id: 920, variants: [{ id: 901, price: 8_000, sku: 'other' }] });
    expect((await read(id, { js: third })).kind).toBe('read');
    expect(keptId(id)).toBe('920');
    expect(prices(id)).toEqual([10_000, 9_000, 8_000]);
  });

  it('is still the listing when only a title it has had says so, and each time the log does too', async () => {
    const id = listingAt();
    await read(id);
    const byTitle = () => logs.filter((l) => l.event === 'product_id_by_title');
    // Retitled with its ids kept: its own by the product id.
    await read(id, { js: js({ title: 'Widget Pro' }) });
    expect(byTitle()).toEqual([]);
    // Made again under the later title, with no SKU.
    const bare = [{ id: 911, price: 9_000 }];
    const again = js({ id: 910, title: 'WIDGET pro', variants: bare });
    expect((await read(id, { js: again })).kind).toBe('read');
    expect(keptId(id)).toBe('910');
    // And under the first one, with another SKU: whether it is the same product nothing says.
    const third = js({ id: 920, variants: [{ id: 921, price: 8_000, sku: 'X-9' }] });
    expect((await read(id, { js: third })).kind).toBe('read');
    expect(keptId(id)).toBe('920');
    expect(prices(id)).toEqual([10_000, 10_000, 9_000, 8_000]);
    const record = { level: 'info', event: 'product_id_by_title', at: expect.any(String) };
    const same = { ...record, listingId: id, platform: 'shopify', wasGone: false };
    // The whole record: no address, no title, no text of the shop's.
    expect(byTitle()).toEqual([
      { ...same, skus: 'missing' },
      { ...same, skus: 'differ' },
    ]);
    // Once the new id is kept, it is the id that decides.
    await read(id, { js: third });
    expect(byTitle()).toHaveLength(2);
  });

  it("is not made the listing by a search that read it: only the sweep's titles count", async () => {
    const id = listingAt();
    await read(id);
    const title = { listingId: id, title: 'Gadget' };
    const row = tmp.db.orm.insert(schema.listingTitle).values(title).returning().get();
    const { id: _, ...own } = observationsOf(tmp.db, id)[0] as ObservationRow;
    const bySearch = { ...own, observedAt: clock.iso(), origin: 'search', statedTitleId: row.id };
    tmp.db.orm
      .insert(schema.priceObservation)
      .values(bySearch as typeof schema.priceObservation.$inferInsert)
      .run();
    expect(titlesOf(tmp.db, { id })).toEqual(['Widget']);
    expect((await read(id, { js: js(GADGET) })).kind).toBe('failed');
  });

  it('is not made the listing by the title of another listing: two followed products swap addresses', async () => {
    const widget = listingAt();
    const storeId = listingRow(tmp.db, widget)?.storeId as number;
    const gadget = listingIn(storeId, `${HOST}/products/gadget`);
    await read(widget);
    await read(gadget, { js: js({ ...GADGET, handle: 'gadget' }) });
    expect([keptId(widget), keptId(gadget)]).toEqual(['900', '700']);

    // Each address now answers with the other's product, under a title only the other listing had.
    expect((await read(widget, { js: js(GADGET) })).kind).toBe('failed');
    expect((await read(gadget, { js: js({ handle: 'gadget' }) })).kind).toBe('failed');
    expect([keptId(widget), keptId(gadget)]).toEqual(['900', '700']);
    expect([prices(widget), prices(gadget)]).toEqual([[10_000], [1_900]]);
  });

  it('is not made the listing by being refused: its title is not kept', async () => {
    const id = listingAt();
    await read(id);
    for (let i = 0; i < 3; i++)
      expect((await read(id, { js: js(GADGET) }, 12 * HOUR)).kind).toBe('failed');
    expect(keptId(id)).toBe('900');
    expect(prices(id)).toEqual([10_000]);
  });

  it('keeps no id its column does not take, and reads the price all the same', async () => {
    const id = listingAt();
    const withId = (token: string) => ({ body: OWN.body?.replace('"id":900', `"id":${token}`) });
    for (const token of ['7'.repeat(65), '"\\u00007"', '"7 7"']) {
      expect((await read(id, { js: withId(token) })).kind, token).toBe('read');
      expect(keptId(id), token).toBeNull();
    }
    await read(id, { js: withId('7'.repeat(64)) });
    expect(keptId(id)).toBe('7'.repeat(64));
    expect(prices(id)).toEqual([10_000, 10_000, 10_000, 10_000]);
  });

  it('never refuses by a SKU, a title or a variant id', async () => {
    const id = listingAt();
    await read(id);
    const changed = js({ title: 'Gadget', variants: [{ id: 777, price: 7_000, sku: 'G-1' }] });
    expect((await read(id, { js: changed })).kind).toBe('read');
    expect(prices(id)).toEqual([10_000, 7_000]);
  });
});

describe('the address leads to another product', () => {
  const ELSEWHERE = `${HOST}/products/gadget.js`;
  const stranger = js({ ...GADGET, handle: 'gadget' }, ELSEWHERE);

  it("takes the listing's own page where it is still there, with no figure of the stranger", async () => {
    const id = listingAt();
    await read(id);
    const outcome = await read(id, { js: stranger, page: page('Widget', '95.00') });
    expect(outcome.kind).toBe('read');
    expect(requests).toEqual([`api ${URL_OWN}.js`, `http ${URL_OWN}`]);
    expect(prices(id)).toEqual([10_000, 9_500]);
    const candidates = observationsOf(tmp.db, id).at(-1)?.rawCandidates ?? [];
    expect(candidates.filter((c) => c.method === 'platform_json')).toEqual([]);
    expect(keptId(id)).toBe('900');
  });

  it('refuses the page that ended there too, and keeps it as the moved page', async () => {
    const id = listingAt();
    await read(id);
    const to = `${HOST}/products/gadget`;
    const outcome = await read(id, { js: stranger, page: page('Gadget', '19.00', `${to}?x=1`) });
    expect(outcome).toMatchObject({ kind: 'failed', gone: { kind: 'moved', to } });
    expect(prices(id)).toEqual([10_000]);
    expect(failure()).toMatchObject({
      detail: `the page read is not the listing's: its request ended at ${to}, which the platform says is another product`,
    });
  });

  it('is confirmed gone by a redirect home once the endpoint states another product', async () => {
    const id = listingAt();
    await read(id);
    const next = { js: stranger, page: page('Welcome', '5.00', `${HOST}/`) };
    await read(id, next);
    await read(id, next, 12 * HOUR);
    const outcome = await read(id, next, 12 * HOUR);
    expect(outcome).toMatchObject({
      gone: { kind: 'gone', reason: 'redirected_home', reads: 3, confirmed: true },
    });
    expect(prices(id)).toEqual([10_000]);
  });
});

// A read refused as another product's is a failed read like any other to the drop rule (P2-S5): it
// says nothing of the listing's price, and the reads beside it were each taken for the listing's own.
describe('a drop, with a refused answer between its two low reads', () => {
  const GADGET_AT = `${HOST}/products/gadget`;
  const stranger = js({ ...GADGET, handle: 'gadget' }, `${GADGET_AT}.js`);
  const low = js({ variants: [{ id: 901, price: 8_000, sku: 'W-1' }] });

  const refusals: [string, Partial<typeof answers>][] = [
    ['other_id_here', { js: js(GADGET) }],
    ['other_id_elsewhere', { js: stranger, page: page('Gadget', '19.00', GADGET_AT) }],
    ['not_a_product_page', { js: NOT_FOUND, page: page('Deal', '5.00', `${HOST}/`) }],
  ];
  it.each(refusals)('%s: told once its own product answers low again', async (cause, between) => {
    const id = listingAt();
    for (let i = 0; i < 6; i++) await read(id);
    await read(id, { js: low });
    await read(id, between);
    expect(checkRow(tmp.db, id)?.lastError).toBe(cause);
    expect(eventsOf(tmp.db)).toHaveLength(0);
    await read(id, { js: low });
    expect(eventsOf(tmp.db).map((e) => e.observationId)).toEqual([
      observationsOf(tmp.db, id).at(-1)?.id,
    ]);
  });

  it.each(refusals)('%s, then another low price: waits for the next read', async (_c, between) => {
    const id = listingAt();
    for (let i = 0; i < 6; i++) await read(id);
    await read(id, { js: low });
    await read(id, between);
    const lower = js({ variants: [{ id: 901, price: 7_000, sku: 'W-1' }] });
    await read(id, { js: lower });
    expect(eventsOf(tmp.db)).toHaveLength(0);
    await read(id, { js: lower });
    expect(eventsOf(tmp.db)).toHaveLength(1);
  });

  /** Seven reads of its own at 100.00, the last six from its page, then the other product's page. */
  const led = { js: NOT_FOUND, page: page('Gadget', '19.00', GADGET_AT) };
  async function ledOnce() {
    const id = listingAt();
    await read(id);
    for (let i = 0; i < 6; i++) await read(id, { js: NOT_FOUND, page: page('Widget', '100.00') });
    expect((await read(id, led)).kind).toBe('read');
    return id;
  }

  // The known gap of the rule: a page redirected to another product is read while the endpoint has
  // never said whose it is.
  it('the other product read twice from its page, the endpoint silent throughout: told', async () => {
    const id = await ledOnce();
    expect(eventsOf(tmp.db)).toHaveLength(0);
    await read(id, led);
    expect(eventsOf(tmp.db)).toHaveLength(1);
    expect(prices(id).slice(-2)).toEqual([1_900, 1_900]);
  });

  it('the endpoint naming the other product between, or before both: not told', async () => {
    const id = await ledOnce();
    expect((await read(id, { js: stranger })).kind).toBe('failed');
    for (let i = 0; i < 3; i++) expect((await read(id, led)).kind).toBe('failed');
    expect(eventsOf(tmp.db)).toHaveLength(0);
    expect(prices(id).slice(-2)).toEqual([10_000, 1_900]);
  });
});

describe("a page the endpoint has called another product's, while it is silent (P2-S31)", () => {
  const GADGET_AT = `${HOST}/products/gadget`;
  const stranger = js({ ...GADGET, handle: 'gadget' }, `${GADGET_AT}.js`);
  const led = { js: NOT_FOUND, page: page('Gadget', '19.00', GADGET_AT) };
  const pagesOf = (id: number) => listingRow(tmp.db, id)?.otherProduct?.elsewhere;
  /** A listing whose endpoint has named the other product once, its own page being still there. */
  async function named() {
    const id = listingAt();
    await read(id);
    expect((await read(id, { js: stranger, page: page('Widget', '95.00') })).kind).toBe('read');
    expect(pagesOf(id)).toEqual([{ id: '700', url: GADGET_AT, since: clock.iso() }]);
    return id;
  }

  it('is refused, at any address of that page, with the cause and the id of the refusal before', async () => {
    const id = await named();
    const since = clock.iso();
    for (const to of [
      GADGET_AT,
      `${HOST}/en-ca/products/gadget?variant=701`,
      `${HOST}/collections/all/products/gadget/`,
    ])
      for (const silent of [NOT_FOUND, HTML]) {
        const outcome = await read(id, { js: silent, page: page('Gadget', '19.00', to) });
        expect(outcome, to).toMatchObject({ kind: 'failed', cause: 'other_id_elsewhere' });
        expect(listingRow(tmp.db, id)?.otherProduct).toEqual({
          refused: { id: '700', at: clock.iso() },
          elsewhere: [{ id: '700', url: GADGET_AT, since }],
        });
      }
    expect(prices(id)).toEqual([10_000, 9_500]);
  });

  it("is read where it shows the listing's adopted title: a product made again at a new address", async () => {
    const id = listingAt();
    await read(id);
    const to = `${HOST}/products/widget-1`;
    const variants = [{ id: 911, price: 9_000, sku: 'W-2' }];
    const again = js({ id: 910, handle: 'widget-1', title: 'Gizmo', variants }, `${to}.js`);
    // As before the rule: named by the endpoint in this check, the page is refused.
    expect((await read(id, { js: again, page: page('Widget', '90.00', to) })).kind).toBe('failed');
    expect((await read(id, { js: NOT_FOUND })).kind).toBe('read');
    expect((await read(id, { page: page('Widget Pro', '90.00', to) })).kind).toBe('failed');
    expect(prices(id)).toEqual([10_000, 9_000]);
  });

  const BARE = js({ variants: [{ id: 901, price: 10_000 }] });
  it.each([
    ['the same SKU', OWN, 'W-1', 'Gizmo', 'read'],
    ['the same in another case', OWN, ' w-1', 'Gizmo', 'read'],
    ['none on the new one', OWN, undefined, 'Gizmo', 'read'],
    ['none on the listing', BARE, 'W-2', 'Gizmo', 'read'],
    ['a new SKU, its title edited', OWN, 'W-2', 'Widget, new edition', 'read'],
    // The price of the rule: a new number, a new SKU and another name are another product's.
    ['a new SKU and another name', OWN, 'W-2', 'Gizmo', 'failed'],
  ] as const)(
    'a product made again, %s: while the endpoint is silent',
    async (_, first, sku, title, outcome) => {
      const to = `${HOST}/products/widget-1`;
      const silent = { js: NOT_FOUND, page: page(title, '90.00', to) };
      const id = listingAt();
      await read(id, { js: first });
      const variant = { id: 911, price: 9_000 };
      const variants = [sku === undefined ? variant : { ...variant, sku }];
      const again = { id: 910, handle: 'widget-1', title, variants };
      // While the endpoint names the new number, the page is refused as ever.
      const named = await read(id, { ...silent, js: js(again, `${to}.js`) });
      expect(named).toMatchObject({ kind: 'failed', cause: 'other_id_elsewhere' });
      expect(pagesOf(id) ?? []).toHaveLength(outcome === 'read' ? 0 : 1);
      expect((await read(id, silent)).kind).toBe(outcome);
    },
  );

  it("is refused where its title is the listing's with words after it", async () => {
    const id = await named();
    const used = page('Widget – Refurbished', '60.00', GADGET_AT);
    expect((await read(id, { js: NOT_FOUND, page: used })).kind).toBe('failed');
  });

  it('offers the person the product the endpoint names now, else the one it named at that page', async () => {
    const id = await named();
    const GIZMO_AT = `${HOST}/products/gizmo`;
    const gizmo = {
      id: 500,
      handle: 'gizmo',
      title: 'Gizmo',
      variants: [{ id: 501, price: 2_000, sku: 'Z-1' }],
    };
    const offered = () => listingRow(tmp.db, id)?.otherProduct?.refused?.id;
    // The endpoint leads to a third product while the page still ends at the second.
    await read(id, { ...led, js: js(gizmo, `${GIZMO_AT}.js`) });
    expect(offered()).toBe('500');
    await read(id, led);
    expect(offered()).toBe('700');
    await read(id, { js: NOT_FOUND, page: page('Gizmo', '20.00', GIZMO_AT) });
    expect(offered()).toBe('500');
  });

  it('of a record written before the SKUs were asked stays so until the endpoint speaks of it again', async () => {
    const id = listingAt();
    await read(id);
    const elsewhere = [{ id: '700', url: GADGET_AT, since: clock.iso() }];
    tmp.db.orm.update(schema.listing).set({ otherProduct: { elsewhere } }).run();
    expect((await read(id, led)).kind).toBe('failed');
    const bare = { ...GADGET, handle: 'gadget', variants: [{ id: 701, price: 1_900 }] };
    expect((await read(id, { js: js(bare, `${GADGET_AT}.js`) })).kind).toBe('failed');
    expect(pagesOf(id)).toBeUndefined();
    expect((await read(id, led)).kind).toBe('read');
  });

  it("ends with the endpoint's own word of that page, not with one at the listing's address", async () => {
    const id = await named();
    expect((await read(id, { js: OWN })).kind).toBe('read');
    expect((await read(id, led)).kind).toBe('failed');
    const moved = js({ handle: 'gadget' }, `${GADGET_AT}.js`);
    expect((await read(id, { js: moved })).kind).toBe('read');
    expect(listingRow(tmp.db, id)?.otherProduct).toBeNull();
    expect((await read(id, led)).kind).toBe('read');
  });

  it('holds for a week in which the shop shows nothing else, though the endpoint names it again', async () => {
    const id = await named();
    const since = clock.iso();
    const day = async (next: Partial<typeof answers>) => (await read(id, next, DAY)).kind;
    for (let i = 0; i < 6; i++)
      expect(await day({ ...led, js: i % 2 === 0 ? NOT_FOUND : stranger })).toBe('failed');
    expect(pagesOf(id)).toEqual([{ id: '700', url: GADGET_AT, since }]);
    expect(await day(led)).toBe('read');
    // While the endpoint names it, it is refused as ever, and that starts no new week.
    expect(await day({ js: stranger })).toBe('failed');
    expect(await day(led)).toBe('read');
    expect(pagesOf(id)).toEqual([{ id: '700', url: GADGET_AT, since }]);
  });

  it("holds for a week more from each time the listing's own product is shown at its address", async () => {
    for (const own of [{ js: OWN }, { js: NOT_FOUND, page: page('Widget', '95.00') }]) {
      answers = { js: OWN, page: NOT_FOUND };
      const id = await named();
      await read(id, own, 6 * DAY);
      expect((await read(id, led, 6 * DAY)).kind).toBe('failed');
      // Its page read at that other address shows nothing at the listing's own.
      expect((await read(id, led, DAY)).kind).toBe('read');
      expect((await read(id, led, HOUR)).kind).toBe('read');
      tmp.dispose();
      tmp = new TempDb();
    }
  });

  it('starts no new week by an answer of its own product at a third address, nor by a clock set back', async () => {
    const id = await named();
    const since = clock.iso();
    const third = js({ handle: 'widget-2' }, `${HOST}/products/widget-2.js`);
    expect((await read(id, { js: third }, DAY)).kind).toBe('read');
    expect(pagesOf(id)).toMatchObject([{ since }]);
    await read(id, led, -3 * DAY);
    expect(pagesOf(id)).toMatchObject([{ since: clock.iso() }]);
  });

  it("takes the listing's SKU from the endpoint's word of its own product, at another address too", async () => {
    const id = listingAt();
    await read(id, { js: js({ variants: [{ id: 901, price: 10_000 }] }) });
    await read(id, { js: js({ handle: 'widget-2' }, `${HOST}/products/widget-2.js`) });
    expect(listingRow(tmp.db, id)?.sku).toBe('W-1');
  });

  it("is judged by the listing's own SKU, not by one read at another address before it was named", async () => {
    const id = listingAt();
    const bare = js({ variants: [{ id: 901, price: 10_000 }] });
    await read(id, { js: bare });
    const withSku = (to?: string): Answer => {
      const shown = page('Gadget', '19.00', to);
      return { ...shown, body: shown.body?.replace('"name"', '"sku":"G-1","name"') ?? '' };
    };
    expect((await read(id, { js: NOT_FOUND, page: withSku(GADGET_AT) })).kind).toBe('read');
    expect(listingRow(tmp.db, id)?.sku ?? null).toBeNull();
    // At the listing's own address it is taken, as before.
    expect((await read(id, { js: NOT_FOUND, page: withSku() })).kind).toBe('read');
    expect(listingRow(tmp.db, id)?.sku).toBe('G-1');
  });

  it('takes its SKU at another address too while the product id is not known', async () => {
    const id = listingAt();
    const shown = page('Gadget', '19.00', GADGET_AT);
    const body = shown.body?.replace('"name"', '"sku":"G-1","name"') ?? '';
    expect((await read(id, { js: NOT_FOUND, page: { ...shown, body } })).kind).toBe('read');
    expect(listingRow(tmp.db, id)).toMatchObject({ platformProductId: null, sku: 'G-1' });
  });

  it('is not asked of any other page: a redirect to a new address of its own is followed', async () => {
    const id = await named();
    const renamed = page('Widget, new edition', '90.00', `${HOST}/products/widget-new`);
    expect((await read(id, { js: NOT_FOUND, page: renamed })).kind).toBe('read');
    expect(prices(id).at(-1)).toBe(9_000);
  });

  it('does not bring a gone listing back', async () => {
    const id = await named();
    goneNow(id);
    const gone = listingRow(tmp.db, id)?.goneAt;
    expect((await read(id, led)).kind).toBe('failed');
    expect(listingRow(tmp.db, id)?.goneAt).toBe(gone);
  });

  it('neither counts towards gone nor starts that count again', async () => {
    const id = await named();
    for (let i = 0; i < 5; i++)
      expect(await read(id, led, 12 * HOUR)).toMatchObject({ gone: { kind: 'moved' } });
    const missing = { js: NOT_FOUND, page: NOT_FOUND };
    await read(id, missing, 12 * HOUR);
    await read(id, missing, 12 * HOUR);
    await read(id, led, 12 * HOUR);
    expect(listingRow(tmp.db, id)?.goneAt).toBeNull();
    expect(await read(id, missing, 12 * HOUR)).toMatchObject({
      gone: { kind: 'gone', reads: 3, confirmed: true },
    });
  });

  describe('the next check after it', () => {
    /** How long after this read the next check comes. */
    const wait = (id: number) => Date.parse(checkRow(tmp.db, id)?.nextCheckAt ?? '') - clock.ms;
    const errors = (id: number) => listingRow(tmp.db, id)?.consecutiveErrors;

    it('comes after 30 minutes, then after an hour however many stand in a row, and each counts', async () => {
      const id = await named();
      // Refused by what the endpoint said before, and by what it says in this check.
      const silent = [NOT_FOUND, stranger, NOT_FOUND, NOT_FOUND, stranger, NOT_FOUND, stranger];
      for (const [i, js] of silent.entries()) {
        await read(id, { ...led, js });
        expect(wait(id)).toBe(i === 0 ? 30 * MIN : HOUR);
        expect(errors(id)).toBe(i + 1);
        expect(checkRow(tmp.db, id)?.lastError).toBe('other_id_elsewhere');
      }
    });

    it('after any other failure backs off by the whole count, as before', async () => {
      const id = await named();
      for (let i = 0; i < 3; i++) await read(id, led);
      await read(id, { js: NOT_FOUND, page: HTML });
      expect([errors(id), wait(id)]).toEqual([4, 4 * HOUR]);
      await read(id, led);
      expect([errors(id), wait(id)]).toEqual([5, HOUR]);
      expect(await read(id, { js: js(GADGET) })).toMatchObject({ cause: 'other_id_here' });
      expect([errors(id), wait(id)]).toEqual([6, 6 * HOUR]);
    });

    it('is no sooner than the setting, nor than the host opens', async () => {
      const id = await named();
      await read(id, led, HOUR, { checkIntervalMs: () => 2 * HOUR });
      expect(wait(id)).toBe(2 * HOUR);
      const closing = { ...led.page, closedUntil: clock.ms + 6 * HOUR };
      expect((await read(id, { ...led, page: closing })).kind).toBe('failed');
      expect(wait(id)).toBe(5 * HOUR);
    });

    it('is no sooner than a Retry-After allows', async () => {
      const id = await named();
      const limited = {
        met: { kind: 'rate_limited', rung: 'api', retryAfterMs: 45 * MIN },
      } as const;
      expect(await read(id, { ...led, js: limited })).toMatchObject({
        cause: 'other_id_elsewhere',
      });
      expect(wait(id)).toBe(45 * MIN);
    });

    it('waits for a host that is closed before anything is asked, and nothing is counted', async () => {
      const id = await named();
      await read(id, led);
      const closed = {
        met: { kind: 'refused_by_policy', rung: 'http', reason: 'host_limit' },
        closedUntil: clock.ms + 6 * HOUR,
      } as const;
      expect((await read(id, { js: closed, page: closed })).kind).toBe('deferred');
      expect([errors(id), wait(id)]).toEqual([1, 5 * HOUR]);
    });

    it('is not brought forward where robots.txt keeps the page from being asked', async () => {
      const id = await named();
      await read(id, led);
      await read(id, led);
      const met = { kind: 'refused_by_policy', rung: 'http', reason: 'robots' } as const;
      for (const [js, after] of [
        [NOT_FOUND, 2 * HOUR],
        [stranger, 4 * HOUR],
      ] as const) {
        expect(await read(id, { js, page: { met } })).toMatchObject({ cause: 'refused_by_policy' });
        expect(wait(id)).toBe(after);
      }
    });

    it('is still a week later on a gone listing', async () => {
      const id = await named();
      goneNow(id);
      await read(id, led);
      expect(wait(id)).toBe(7 * DAY);
    });

    it('does not keep the lookup from being queued: three such reads over a day', async () => {
      const id = await named();
      const lookup = () => tmp.db.orm.select().from(schema.watch).get()?.lookupState;
      await read(id, led, DAY);
      await read(id, led, 12 * HOUR);
      expect(lookup()).toBe('done');
      expect(await read(id, led, 12 * HOUR)).toMatchObject({ cause: 'other_id_elsewhere' });
      expect(lookup()).toBe('queued');
    });
  });
});

describe('the reason a refused read is stored with (P2-S14)', () => {
  const GADGET_AT = `${HOST}/products/gadget`;
  const stranger = js({ ...GADGET, handle: 'gadget' }, `${GADGET_AT}.js`);
  const ld = (value: object): Answer => ({
    body: `<!doctype html><html><head><script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org',
      ...value,
    })}</script></head><body></body></html>`,
  });
  const offer = (price: string, over: object = {}) => ({
    '@type': 'Offer',
    price,
    priceCurrency: 'CAD',
    availability: 'https://schema.org/InStock',
    ...over,
  });
  const SEVERAL = ld({
    '@graph': ['95.00', '80.00'].map((price) => ({
      '@type': 'Product',
      name: 'Widget',
      offers: offer(price),
    })),
  });
  /** Two variants and nothing that says which: the reader takes one by default. */
  const TWO = ld({
    '@type': 'ProductGroup',
    name: 'Widget',
    hasVariant: ['Red', 'Blue'].map((color, i) => ({
      '@type': 'Product',
      name: `Widget ${color}`,
      sku: `W-${color}`,
      color,
      offers: offer(`${90 + i}.00`),
    })),
  });

  /** Several variants under one range of prices: nothing says which costs what, so none is taken. */
  const RANGE = ld({
    '@type': 'Product',
    name: 'Widget',
    offers: {
      '@type': 'AggregateOffer',
      lowPrice: '90.00',
      highPrice: '99.00',
      priceCurrency: 'CAD',
    },
  });

  /** What each read of a followed listing is stored with, on the listing and on its store. */
  const causeOf = async (next: Partial<typeof answers>, url = URL_OWN) => {
    const id = listingAt(url);
    await read(id);
    const outcome = await read(id, next);
    const stored = checkRow(tmp.db, id)?.lastError;
    expect(outcome).toMatchObject({ kind: 'failed', cause: stored });
    expect(storeRow(tmp.db, listingRow(tmp.db, id)?.storeId as number)?.lastError).toBe(stored);
    expect(prices(id)).toEqual([10_000]);
    // Once its own product answers, the reason is gone.
    expect((await read(id, { js: OWN }, DAY)).kind).toBe('read');
    expect(checkRow(tmp.db, id)?.lastError).toBeNull();
    tmp.dispose();
    tmp = new TempDb();
    return stored;
  };
  const eachIs = async (cause: string, cases: Record<string, Partial<typeof answers>>) => {
    for (const [what, next] of Object.entries(cases)) expect(await causeOf(next), what).toBe(cause);
  };

  it("is another product id at the listing's own address", async () => {
    await eachIs('other_id_here', {
      'the endpoint': { js: js(GADGET), page: page('Gadget', '19.00') },
    });
    // The address is the page's, not the link's text: one that names a variant is the same page.
    expect(await causeOf({ js: js(GADGET) }, `${URL_OWN}?variant=901`)).toBe('other_id_here');
  });

  it('is another product id at another address, where the page did not answer at its own', async () => {
    await eachIs('other_id_elsewhere', {
      'a page that ended there': { js: stranger, page: page('Gadget', '19.00', GADGET_AT) },
      'one that ended there without a price': { js: stranger, page: { ...HTML, at: GADGET_AT } },
    });
  });

  it('is a page of no product, whatever it showed and whatever the endpoint said', async () => {
    await eachIs('not_a_product_page', {
      'the home page': { js: NOT_FOUND, page: page('Deal', '5.00', `${HOST}/`) },
      'a collection': { js: NOT_FOUND, page: page('Deal', '5.00', `${HOST}/collections/all`) },
      'one without a price': { js: NOT_FOUND, page: { ...HTML, at: `${HOST}/collections/all` } },
      'one with several': { js: NOT_FOUND, page: { ...SEVERAL, at: `${HOST}/search?q=widget` } },
      'after another product': { js: stranger, page: page('Deal', '5.00', `${HOST}/`) },
    });
  });

  // P2-W7: such a page may show prices, and none of a variant that is surely the one followed.
  it('is a variant not found, on a page that is not another product’s', async () => {
    await eachIs('variant_not_found', {
      'a variant taken by default': { js: NOT_FOUND, page: TWO },
      'one on its own page, the endpoint led elsewhere': { js: stranger, page: TWO },
      'one at a third address': { js: stranger, page: { ...TWO, at: `${HOST}/products/third` } },
      'variants of which none can be taken': { js: NOT_FOUND, page: RANGE },
    });
    const without = js({ variants: [{ id: 902, price: 12_000, sku: 'W-2' }] });
    expect(await causeOf({ js: without }, `${URL_OWN}?variant=901`)).toBe('variant_not_found');
  });

  it('is what answered before what that page lacked, where it gave only a range (P2-W7)', async () => {
    const at = (url: string) => ({ ...RANGE, at: url });
    expect(await causeOf({ js: stranger, page: at(GADGET_AT) })).toBe('other_id_elsewhere');
    const list = at(`${HOST}/collections/all`);
    expect(await causeOf({ js: NOT_FOUND, page: list })).toBe('not_a_product_page');
  });

  it('is as it was for every other failure', async () => {
    await eachIs('no_price', {
      'a page without a price': { js: NOT_FOUND, page: HTML },
      // The page was read, at the listing's own address, and showed none: the endpoint led elsewhere.
      'its own page, the endpoint led elsewhere': { js: stranger, page: HTML },
      'the same with a tracking parameter': {
        js: stranger,
        page: { ...HTML, at: `${URL_OWN}?utm_source=x` },
      },
      'one below a collection': { js: NOT_FOUND, page: { ...HTML, at: `${HOST}/collections/a/b` } },
      'an endpoint that states its own product without one': {
        js: js({ variants: [{ id: 901, price: 0, sku: 'W-1' }] }),
        page: HTML,
      },
    });
    await eachIs('multiple_prices', {
      'several prices': { js: NOT_FOUND, page: SEVERAL },
      'several on its own page, the endpoint led elsewhere': { js: stranger, page: SEVERAL },
    });
    // The page itself could not be had: that is why, also where the endpoint led elsewhere or the
    // request ended at a list.
    await eachIs('not_found', {
      'a 404': { js: NOT_FOUND, page: NOT_FOUND },
      'a 404 after another product': { js: stranger, page: NOT_FOUND },
      'a 404 at a collection': {
        js: NOT_FOUND,
        page: { ...NOT_FOUND, at: `${HOST}/collections/all` },
      },
    });
  });
});

describe('the address leads to a page below a collection', () => {
  it("is read there, since a shop can keep its product pages below one, but not at the collection's own page", async () => {
    const id = listingAt();
    await read(id);
    const moved = `${HOST}/collections/home/widget`;
    const there = { js: NOT_FOUND, page: page('Widget', '95.00', moved) };
    expect((await read(id, there)).kind).toBe('read');
    const above = { js: NOT_FOUND, page: page('Widget', '19.00', `${HOST}/collections/home`) };
    expect((await read(id, above)).kind).toBe('failed');
    expect(prices(id)).toEqual([10_000, 9_500]);
  });
});

describe('where no product id is known, every read is taken as before the rule', () => {
  it('a listing whose first answer came from another address keeps none', async () => {
    const id = listingAt();
    const elsewhere = js({ ...GADGET, handle: 'gadget' }, `${HOST}/products/gadget.js`);
    expect((await read(id, { js: elsewhere })).kind).toBe('read');
    expect(keptId(id)).toBeNull();
    // Nothing is judged: the right product, once it answers, is read.
    expect((await read(id, { js: OWN })).kind).toBe('read');
    expect(keptId(id)).toBeNull();
    expect(prices(id)).toEqual([1_900, 10_000]);
  });

  it('a stranger that answers after the page was read is not taken for the listing', async () => {
    const id = listingAt();
    await read(id, { js: NOT_FOUND, page: page('Widget | The Shop', '100.00') });
    await read(id, { js: js(GADGET) });
    expect(keptId(id)).toBeNull();
    // The stranger's title is one of the listing's now, but not the one it adopted: still none.
    await read(id, { js: js(GADGET) });
    expect(keptId(id)).toBeNull();
    // Its variant's id was adopted with its price, and the right product's contradicts it: with no
    // id kept nothing is judged, and the right product is read.
    expect((await read(id, { js: OWN })).kind).toBe('read');
    expect(keptId(id)).toBeNull();
  });

  it('a row written before the column fills it at its next own answer', async () => {
    const id = listingAt();
    await read(id);
    tmp.db.orm
      .update(schema.listing)
      .set({ platformProductId: null })
      .where(eq(schema.listing.id, id))
      .run();
    await read(id);
    expect(keptId(id)).toBe('900');
    expect(await read(id, { js: js(GADGET) })).toMatchObject({ kind: 'failed' });
  });
});

describe('a listing confirmed gone', () => {
  const gone = async () => {
    const id = listingAt();
    await read(id);
    goneNow(id);
    return id;
  };

  it('is not brought back by an answer that states no product of its own', async () => {
    const id = await gone();
    for (const [what, answer] of [
      ['another product', js(GADGET)],
      ['an HTML page', HTML],
      ['an empty object', { body: '{}' }],
      ['a product without variants', js({ variants: [] })],
    ] as const) {
      const outcome = await read(id, { js: answer, page: NOT_FOUND }, 8 * DAY);
      expect(outcome, what).toMatchObject({ kind: 'failed' });
      expect(listingRow(tmp.db, id)?.goneAt, what).not.toBeNull();
    }
    expect(prices(id)).toEqual([10_000]);
  });

  it('is not brought back by a priced home page or collection its address leads to', async () => {
    const id = await gone();
    for (const at of [
      `${HOST}/`,
      `${HOST}/collections/all`,
      `${HOST}/;jsessionid=1`,
      `${HOST}/search;jsessionid=1?q=x`,
    ]) {
      const outcome = await read(id, { js: NOT_FOUND, page: page('Deal', '5.00', at) }, 8 * DAY);
      expect(outcome, at).toMatchObject({ kind: 'failed', gone: { goneAt: expect.any(String) } });
      expect(listingRow(tmp.db, id)?.goneAt, at).not.toBeNull();
    }
  });

  it('is brought back by a product made again under its title, priced or not', async () => {
    const id = await gone();
    const again = { id: 910, variants: [{ id: 911, price: 9_000 }] };
    expect((await read(id, { js: js(again) }, 8 * DAY)).kind).toBe('read');
    expect(listingRow(tmp.db, id)).toMatchObject({ goneAt: null, platformProductId: '910' });
    goneNow(id);
    const unpriced = js({ id: 930, variants: [{ id: 931, price: 0 }] });
    expect(await read(id, { js: unpriced, page: NOT_FOUND }, 8 * DAY)).toMatchObject({
      kind: 'failed',
      gone: { kind: 'back' },
    });
    // Logged also where no read is stored, and so no id kept.
    expect(logs.filter((l) => l.event === 'product_id_by_title')).toMatchObject([
      { skus: 'missing', wasGone: true },
      { skus: 'missing', wasGone: true },
    ]);
    expect(keptId(id)).toBe('910');
  });

  it('is brought back by its own product, priced or not', async () => {
    const id = await gone();
    expect((await read(id, {}, 8 * DAY)).kind).toBe('read');
    expect(listingRow(tmp.db, id)?.goneAt).toBeNull();
    goneNow(id);
    const unpriced = js({ variants: [{ id: 901, price: 0, sku: 'W-1' }] });
    const outcome = await read(id, { js: unpriced, page: NOT_FOUND }, 8 * DAY);
    expect(outcome).toMatchObject({ kind: 'failed', gone: { kind: 'back' } });
    expect(listingRow(tmp.db, id)?.goneAt).toBeNull();
  });
});

describe('a live listing', () => {
  const RUN = {
    goneSince: '2026-11-20T09:00:00.000Z',
    goneReason: 'not_found',
    goneReads: 1,
  } as const;
  const withRun = async () => {
    const id = listingAt();
    await read(id);
    tmp.db.orm
      .update(schema.listingCheck)
      .set(RUN)
      .where(eq(schema.listingCheck.listingId, id))
      .run();
    return id;
  };

  it('starts its count of gone reads again on an endpoint that answers anything, as before', async () => {
    const id = await withRun();
    await read(id, { js: HTML, page: NOT_FOUND });
    expect(checkRow(tmp.db, id)).toMatchObject({ goneSince: null, goneReads: null });
  });

  it('stores no price of the home page, and starts its count again as that read did', async () => {
    const id = await withRun();
    const outcome = await read(id, { js: NOT_FOUND, page: page('Deal', '5.00', `${HOST}/`) });
    expect(outcome).toMatchObject({ kind: 'failed', reason: 'no_price', gone: null });
    expect(prices(id)).toEqual([10_000]);
    expect(checkRow(tmp.db, id)).toMatchObject({ goneSince: null, goneReads: null });
    expect(failure()).toMatchObject({
      detail: `the page read is not the listing's: its request ended at ${HOST}/, which is no product's page`,
    });
  });
});

describe('the other platforms', () => {
  const woo = (id: number, price: string, parent?: number): Answer => ({
    body: JSON.stringify([
      {
        id,
        ...(parent === undefined ? {} : { parent }),
        name: id === 12 ? 'Tent' : 'Stove',
        slug: 'tent',
        type: 'simple',
        sku: '',
        prices: { price, regular_price: price, currency_code: 'CAD', currency_minor_unit: 2 },
        is_in_stock: true,
        is_purchasable: true,
        attributes: [],
        variations: [],
      },
    ]),
  });
  const magento = (id: number, value: number): Answer => ({
    body: JSON.stringify({
      data: {
        products: {
          items: [
            {
              __typename: 'SimpleProduct',
              id,
              name: id === 12 ? 'Tent' : 'Stove',
              sku: `S-${id}`,
              url_key: 'tent',
              stock_status: 'IN_STOCK',
              price_range: {
                minimum_price: { final_price: { value, currency: 'CAD' } },
                maximum_price: { final_price: { value, currency: 'CAD' } },
              },
            },
          ],
        },
        currency: { base_currency_code: 'CAD' },
      },
    }),
  });

  const SHOPS = [
    ['woo', `${HOST}/product/tent/`, woo(12, '10000'), woo(77, '1900')],
    ['magento', `${HOST}/tent.html`, magento(12, 100), magento(77, 19)],
  ] as const;

  it('keep the product id of a listing that has its ids from before the column', async () => {
    for (const [platform, url, own, other] of SHOPS) {
      const id = listingAt(url, platform);
      await read(id, { js: own });
      // As the update leaves the row: the external id, which here is the product's own, and no more.
      tmp.db.orm
        .update(schema.listing)
        .set({ platformProductId: null })
        .where(eq(schema.listing.id, id))
        .run();
      expect(listingRow(tmp.db, id)?.externalId, platform).toBe('12');
      expect((await read(id, { js: own })).kind, platform).toBe('read');
      expect(keptId(id), platform).toBe('12');
      // So the listing is protected from then on.
      expect(await read(id, { js: other }), platform).toMatchObject({ kind: 'failed' });
      expect(prices(id), platform).toEqual([10_000, 10_000]);
      tmp.dispose();
      tmp = new TempDb();
    }
  });

  it("shows the listing's address in the log without its query, which can hold a session", async () => {
    const id = listingAt(`${HOST}/product/tent/?token=SECRET`, 'woo');
    await read(id, { js: woo(12, '10000') });
    expect(await read(id, { js: woo(77, '1900') })).toMatchObject({ kind: 'failed' });
    expect(failure()).toMatchObject({
      detail: `platform_json: another product answers for the listing: the platform states product 77 at ${HOST}/product/tent/, the listing is product 12`,
    });
    expect(JSON.stringify(logs)).not.toContain('SECRET');
  });

  it('refuses a WooCommerce post and a Magento entity of another id at the same address', async () => {
    for (const [platform, url, own, other] of SHOPS) {
      const id = listingAt(url, platform);
      expect((await read(id, { js: own })).kind, platform).toBe('read');
      expect(keptId(id), platform).toBe('12');
      expect(await read(id, { js: other }), platform).toMatchObject({ kind: 'failed' });
      expect(prices(id), platform).toEqual([10_000]);
      tmp.dispose();
      tmp = new TempDb();
    }
  });
});
