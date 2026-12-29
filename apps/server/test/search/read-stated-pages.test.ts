// What the real readers give of a page's condition, through both writers with every reader each has
// (migration 0016). They give `new`, `refurbished`, `used` (with no grade: P2-C4) and `unknown` only,
// and `unknown` says nothing of the page: it may state no condition, one the readers do not take
// ("damaged": the owner's ruling, packages/sources structured/vocab.ts), or one they do take where
// this read did not take it from, or in a form they do not know.
import { schema } from '@agentic-dasher/db';
import type { Fetcher } from '@agentic-dasher/fetch';
import type { StorePlatform } from '@agentic-dasher/shared';
import { PLATFORM_READERS, readListing } from '@agentic-dasher/sources';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkListing } from '../../src/sweep/index.ts';
import { CA, Clock, follow, insertListing, insertStore, insertWatch } from '../sweep/harness.ts';
import { World } from './harness.ts';

const HOST = 'w.example.ca';
const URL_W = `https://${HOST}/products/widget-pro`;
const TITLE = 'Widget Pro';

const html = (head: string, body = '') => `<!DOCTYPE html><html lang="en"><head>
<title>${TITLE}</title>${head}</head><body><h1>${TITLE}</h1>${body}</body></html>`;
const jsonLdBlock = (condition: unknown) =>
  `<script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: TITLE,
    offers: {
      '@type': 'Offer',
      price: '100.00',
      priceCurrency: 'CAD',
      availability: 'https://schema.org/InStock',
      ...(condition === null ? {} : { itemCondition: condition }),
    },
  })}</script>`;
const openGraphTags = (
  condition: string,
) => `<meta property="og:type" content="product" /><meta property="og:title" content="${TITLE}" />
<meta property="product:price:amount" content="100.00" />
<meta property="product:price:currency" content="CAD" />
<meta property="product:availability" content="in stock" />
<meta property="product:condition" content="${condition}" />`;
const jsonLd = (condition: unknown) => html(jsonLdBlock(condition));
const openGraph = (condition: string) => html(openGraphTags(condition));
const microdata = (condition: string) =>
  html(
    '',
    `<div itemscope itemtype="https://schema.org/Product"><span itemprop="name">${TITLE}</span>
<div itemprop="offers" itemscope itemtype="https://schema.org/Offer">
<meta itemprop="price" content="100.00" /><meta itemprop="priceCurrency" content="CAD" />
<link itemprop="availability" href="https://schema.org/InStock" />
<link itemprop="itemCondition" href="https://schema.org/${condition}" /></div></div>`,
  );

type Given = 'new' | 'refurbished' | 'used' | 'unknown';
/** Each page form, read from the page itself, and the condition the readers give of it. */
const PAGES: readonly (readonly [string, string, Given])[] = [
  ['JSON-LD NewCondition', jsonLd('https://schema.org/NewCondition'), 'new'],
  ['JSON-LD RefurbishedCondition', jsonLd('RefurbishedCondition'), 'refurbished'],
  ['microdata NewCondition', microdata('NewCondition'), 'new'],
  ['microdata RefurbishedCondition', microdata('RefurbishedCondition'), 'refurbished'],
  ['OpenGraph new', openGraph('new'), 'new'],
  ['OpenGraph refurbished', openGraph('refurbished'), 'refurbished'],
  ['JSON-LD UsedCondition', jsonLd('https://schema.org/UsedCondition'), 'used'],
  ['microdata UsedCondition', microdata('UsedCondition'), 'used'],
  ['OpenGraph used', openGraph('used'), 'used'],
  // No condition, or one the readers do not take.
  ['no condition', jsonLd(null), 'unknown'],
  ['JSON-LD DamagedCondition', jsonLd('https://schema.org/DamagedCondition'), 'unknown'],
  ['JSON-LD "Used - Good"', jsonLd('Used - Good'), 'unknown'],
  ['JSON-LD "For parts"', jsonLd('For parts'), 'unknown'],
  // New or used, in a form the readers do not know, or beside the markup the read was taken from.
  ['JSON-LD, the plain word "New"', jsonLd('New'), 'unknown'],
  ['JSON-LD, the plain word "Used"', jsonLd('Used'), 'unknown'],
  ['JSON-LD, a node', jsonLd({ '@id': 'https://schema.org/NewCondition' }), 'unknown'],
  ['JSON-LD, two values', jsonLd(['NewCondition', 'RefurbishedCondition']), 'unknown'],
  [
    'OpenGraph new, beside a silent JSON-LD',
    html(jsonLdBlock(null) + openGraphTags('new')),
    'unknown',
  ],
  ['only text a person reads', html(jsonLdBlock(null), '<p>Condition: New</p>'), 'unknown'],
];

/** A store's platform endpoint: the listing's address, and what the endpoint says of the product. */
const PLATFORMS: readonly (readonly [StorePlatform, string, string, unknown])[] = [
  [
    'shopify',
    URL_W,
    `https://${HOST}/products/widget-pro.js`,
    {
      id: 1,
      title: TITLE,
      handle: 'widget-pro',
      price: 10_000,
      available: true,
      options: [{ name: 'Title', position: 1, values: ['Default Title'] }],
      variants: [
        { id: 2, title: 'Default Title', option1: 'Default Title', price: 10_000, available: true },
      ],
    },
  ],
  [
    'woo',
    `https://${HOST}/product/widget-pro/`,
    `https://${HOST}/wp-json/wc/store/v1/products`,
    [
      {
        id: 34,
        name: TITLE,
        slug: 'widget-pro',
        type: 'simple',
        prices: { price: '10000', currency_code: 'CAD', currency_minor_unit: 2, price_range: null },
        variations: [],
        attributes: [],
        is_purchasable: true,
        is_in_stock: true,
      },
    ],
  ],
  [
    'magento',
    `https://${HOST}/widget-pro.html`,
    `https://${HOST}/graphql`,
    {
      data: {
        products: {
          items: [
            {
              __typename: 'SimpleProduct',
              id: 5,
              name: TITLE,
              url_key: 'widget-pro',
              stock_status: 'IN_STOCK',
              price_range: { minimum_price: { final_price: { value: 100, currency: 'CAD' } } },
            },
          ],
        },
        currency: { base_currency_code: 'CAD' },
      },
    },
  ],
];

let w: World;
let asked: string[];
// Migrates a database from nothing. A hook has a limit of its own, 10 s, which the tests' `LIMIT`
// below does not raise; a starved machine has gone past it.
beforeEach(() => {
  w = new World();
  asked = [];
}, 120_000);
afterEach(() => w.dispose());

/** Serves `page` to a page request; to an endpoint request `answer` when it is `endpoint`, or a 404. */
const serving = (page: string, endpoint?: string, answer?: unknown): Fetcher => ({
  get: async (request) => {
    const { rung } = request;
    asked.push(rung);
    const address = new URL(request.url);
    const here = rung === 'http' || `${address.origin}${address.pathname}` === endpoint;
    const text = rung === 'http' ? page : here ? JSON.stringify(answer) : 'Not found';
    const type = rung === 'http' ? 'text/html; charset=utf-8' : 'application/json';
    return {
      outcome: here ? { kind: 'ok', rung } : { kind: 'not_found', rung },
      response: {
        status: here ? 200 : 404,
        finalUrl: request.url,
        headers: { 'content-type': type },
        setCookies: here && rung === 'api' ? ['cart_currency=CAD; path=/'] : [],
        contentType: type,
        body: new TextEncoder().encode(text),
        text,
      },
      robots: null,
      closedUntil: null,
    };
  },
});
const store = (platform: StorePlatform) => {
  const id = insertStore(w.db, { host: HOST });
  w.db.orm.update(schema.store).set({ platform }).run();
  return id;
};
/** The pasted link's search, which reads its page first. */
async function search(url: string, fetcher: Fetcher, platform: StorePlatform = 'unknown') {
  store(platform);
  w.clock.ms += 60_000;
  const started = w
    .build({ fetcher, readListing, endpointReaders: PLATFORM_READERS })
    .start({ input: url, origin: 'user' });
  if (!started.ok) throw new Error('not started');
  await w.finish(started.searchRunId);
}
function tracked(url: string, platform: StorePlatform = 'unknown'): number {
  const clock = new Clock();
  const id = insertListing(w.db, clock, { storeId: store(platform), url, condition: 'unknown' });
  follow(w.db, insertWatch(w.db, clock), id);
  return id;
}
/** One check of the sweep, which has the three platform readers unless it is given others. */
async function sweep(listingId: number, fetcher: Fetcher) {
  w.clock.ms += 30 * 60_000;
  const deps = { db: w.db, fetcher, now: w.clock.now, market: () => CA, logger: () => {} };
  const { outcome } = await checkListing(deps, listingId, { force: true });
  expect(outcome.kind).toBe('read');
}
const stored = () => {
  const titles = w.db.orm.select().from(schema.listingTitle).all();
  return w.db.orm
    .select()
    .from(schema.priceObservation)
    .all()
    .map((o) => ({
      sticker: o.sticker,
      origin: o.origin,
      rung: o.rung,
      condition: o.statedCondition,
      title: titles.find((t) => t.id === o.statedTitleId)?.title,
    }));
};
/** What a search and the sweep each store of one page. */
async function both(url: string, fetcher: Fetcher, platform?: StorePlatform) {
  await search(url, fetcher, platform);
  const [bySearch, ...more] = stored();
  w.dispose();
  w = new World();
  await sweep(tracked(url, platform), fetcher);
  expect([more, stored().length]).toEqual([[], 1]);
  return [bySearch, stored()[0]];
}

/**
 * The work: a search and a sweep of each page, each on a database of its own, migrated from nothing;
 * a platform's test has six. All of it on a fake clock, so nothing is waited for. Under
 * half a second a test on a quiet machine; 8 s was seen on a starved one, past vitest's own 5 s.
 */
const LIMIT = { timeout: 120_000 };

describe('a page read by the real readers', LIMIT, () => {
  it.each(PAGES)('%s, through a search and through the sweep', async (_, page, condition) => {
    const row = { sticker: 10_000, rung: 'http', condition, title: TITLE };
    expect(await both(URL_W, serving(page))).toEqual([
      { ...row, origin: 'search' },
      { ...row, origin: null },
    ]);
  });

  it.each(PLATFORMS)(
    '%s: its endpoint gives no condition, whatever the page states, which is not fetched',
    async (platform, url, endpoint, answer) => {
      for (const condition of ['NewCondition', 'RefurbishedCondition', 'UsedCondition']) {
        const row = { sticker: 10_000, rung: 'api', condition: 'unknown', title: TITLE };
        const found = await both(url, serving(jsonLd(condition), endpoint, answer), platform);
        expect(found, condition).toEqual([
          { ...row, origin: 'search' },
          { ...row, origin: null },
        ]);
        expect(asked).not.toContain('http');
        w.dispose();
        w = new World();
      }
    },
  );

  it('a listing goes new, unknown, new as its endpoint answers or not: the page never changed', async () => {
    const page = jsonLd('NewCondition');
    const [platform, url, endpoint, answer] = PLATFORMS[0] as (typeof PLATFORMS)[number];
    const id = tracked(url, platform);
    await sweep(id, serving(page));
    await sweep(id, serving(page, endpoint, answer));
    await sweep(id, serving(page));
    expect(stored().map((o) => [o.rung, o.condition])).toEqual([
      ['http', 'new'],
      ['api', 'unknown'],
      ['http', 'new'],
    ]);
  });

  it.each([
    ['used', 'UsedCondition', 'used'],
    ['damaged', 'DamagedCondition', 'unknown'],
  ])(
    'that turns from new to %s is recorded so, and the listing stays new',
    async (_, to, given) => {
      const id = tracked(URL_W);
      await sweep(id, serving(jsonLd('NewCondition')));
      await sweep(id, serving(jsonLd(to)));
      expect(stored().map((o) => o.condition)).toEqual(['new', given]);
      expect(w.db.orm.select().from(schema.listing).get()?.condition).toBe('new');
    },
  );
});
