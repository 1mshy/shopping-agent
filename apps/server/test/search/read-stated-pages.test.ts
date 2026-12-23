// What the real readers give of a page's condition, through both writers (migration 0016). They give
// `new`, `refurbished` and `unknown` only: a bare "used" or "damaged" has no grade and stays
// `unknown` (packages/sources structured/vocab.ts, the owner's ruling), as a page that says nothing
// does. So a stored `unknown` never means that the page stated no condition.
import { schema } from '@agentic-dasher/db';
import type { Fetcher } from '@agentic-dasher/fetch';
import { readListing } from '@agentic-dasher/sources';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkListing } from '../../src/sweep/index.ts';
import { CA, Clock, follow, insertListing, insertStore, insertWatch } from '../sweep/harness.ts';
import { hits, World } from './harness.ts';

const URL_W = 'https://w.example.ca/products/widget-pro';
const TITLE = 'Widget Pro';

const jsonLd = (condition: string | null) => `<!DOCTYPE html><html lang="en"><head>
<title>${TITLE}</title><script type="application/ld+json">${JSON.stringify({
  '@context': 'https://schema.org',
  '@type': 'Product',
  name: TITLE,
  offers: {
    '@type': 'Offer',
    price: '100.00',
    priceCurrency: 'CAD',
    availability: 'https://schema.org/InStock',
    url: URL_W,
    ...(condition === null ? {} : { itemCondition: condition }),
  },
})}</script></head><body><h1>${TITLE}</h1></body></html>`;
const openGraph = (condition: string) => `<!DOCTYPE html><html lang="en"><head>
<title>${TITLE}</title><meta property="og:type" content="product" />
<meta property="og:title" content="${TITLE}" /><meta property="og:url" content="${URL_W}" />
<meta property="product:price:amount" content="100.00" />
<meta property="product:price:currency" content="CAD" />
<meta property="product:availability" content="in stock" />
<meta property="product:condition" content="${condition}" /></head><body><h1>${TITLE}</h1></body></html>`;

/** Each page form, and the condition the readers give of it. */
const PAGES: readonly (readonly [string, string, 'new' | 'refurbished' | 'unknown'])[] = [
  ['JSON-LD UsedCondition', jsonLd('https://schema.org/UsedCondition'), 'unknown'],
  ['JSON-LD DamagedCondition', jsonLd('https://schema.org/DamagedCondition'), 'unknown'],
  ['JSON-LD "Used - Good"', jsonLd('Used - Good'), 'unknown'],
  ['JSON-LD "For parts"', jsonLd('For parts'), 'unknown'],
  ['OpenGraph used', openGraph('used'), 'unknown'],
  ['no condition', jsonLd(null), 'unknown'],
  ['JSON-LD NewCondition', jsonLd('https://schema.org/NewCondition'), 'new'],
  ['OpenGraph new', openGraph('new'), 'new'],
  [
    'JSON-LD RefurbishedCondition',
    jsonLd('https://schema.org/RefurbishedCondition'),
    'refurbished',
  ],
  ['OpenGraph refurbished', openGraph('refurbished'), 'refurbished'],
];

let w: World;
beforeEach(() => {
  w = new World();
});
afterEach(() => w.dispose());

const serving = (page: string): Fetcher => ({
  get: async (request) => ({
    outcome: { kind: 'ok', rung: request.rung },
    response: {
      status: 200,
      finalUrl: request.url,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      setCookies: [],
      contentType: 'text/html; charset=utf-8',
      body: new TextEncoder().encode(page),
      text: page,
    },
    robots: null,
    closedUntil: null,
  }),
});
async function search(page: string) {
  w.clock.ms += 60_000;
  w.webAnswers.set(TITLE, { outcome: { hits: hits('searxng:duckduckgo', URL_W) } });
  const started = w
    .build({ fetcher: serving(page), readListing })
    .start({ input: TITLE, origin: 'user' });
  if (!started.ok) throw new Error('not started');
  await w.finish(started.searchRunId);
}
function tracked(): number {
  const clock = new Clock();
  const storeId = insertStore(w.db, { host: 'w.example.ca', platform: 'unknown' });
  const id = insertListing(w.db, clock, { storeId, url: URL_W, condition: 'unknown' });
  follow(w.db, insertWatch(w.db, clock), id);
  return id;
}
async function sweep(page: string, listingId: number) {
  w.clock.ms += 30 * 60_000;
  const { outcome } = await checkListing(
    {
      db: w.db,
      fetcher: serving(page),
      now: w.clock.now,
      market: () => CA,
      readListing,
      endpointReaders: [],
      logger: () => {},
    },
    listingId,
    { force: true },
  );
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
      condition: o.statedCondition,
      title: titles.find((t) => t.id === o.statedTitleId)?.title,
    }));
};

describe('a page read by the real readers', () => {
  it.each(PAGES)('%s, through a search and through the sweep', async (_, page, condition) => {
    const row = { sticker: 10_000, condition, title: TITLE };
    await search(page);
    expect(stored()).toEqual([{ ...row, origin: 'search' }]);
    w.dispose();
    w = new World();
    await sweep(page, tracked());
    expect(stored()).toEqual([{ ...row, origin: null }]);
  });

  it('that turns from new to used is recorded as `unknown`, not as new, and the listing stays new', async () => {
    const id = tracked();
    await sweep(jsonLd('https://schema.org/NewCondition'), id);
    await sweep(jsonLd('https://schema.org/UsedCondition'), id);
    expect(stored().map((o) => o.condition)).toEqual(['new', 'unknown']);
    expect(w.db.orm.select().from(schema.listing).get()?.condition).toBe('new');
  });
});
