// What a link watch's lookup sends of a page's title when the page is gone (S§5.8 "Gone listings",
// P2-L1): the stored title with control, invisible and bidi characters and line breaks as one space,
// neither refused nor cut, unlike a pasted page's title in a search (S§5.6). The results are still
// judged against the title as stored, and a name watch's own words are sent as they are.
import { schema } from '@agentic-dasher/db';
import type { Fetcher } from '@agentic-dasher/fetch';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDirectoryDiscovery } from '../../src/directory/discover.ts';
import {
  type Candidate,
  createWatchService,
  type Discover,
  type DiscoverRequest,
} from '../../src/watches/index.ts';
import {
  CA,
  Clock,
  follow,
  insertListing,
  insertStore,
  insertWatch,
  listingRow,
  TempDb,
  watchRow,
} from '../sweep/harness.ts';

const HOST = 'shop.example.ca';
const GONE = `https://${HOST}/products/gone`;
const MOVED = `https://${HOST}/products/moved`;

let tmp: TempDb;
let clock: Clock;
let storeId: number;
let asked: DiscoverRequest[];
let answer: Candidate[];

beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
  storeId = insertStore(tmp.db, { host: HOST });
  asked = [];
  answer = [];
});
afterEach(() => tmp.dispose());

const scripted: Discover = async (request) => {
  asked.push(request);
  return answer;
};

const serviceWith = (discover: Discover) =>
  createWatchService({ db: tmp.db, now: clock.now, market: () => CA, discover });

/** A watch on a link whose page is confirmed gone, its listing holding this title; not run yet. */
function goneWatch(title: string, over: Partial<typeof schema.watch.$inferInsert> = {}) {
  const listingId = insertListing(tmp.db, clock, { storeId, url: GONE, currency: 'CAD' });
  tmp.db.orm
    .update(schema.listing)
    .set({ title, goneAt: clock.iso() })
    .where(eq(schema.listing.id, listingId))
    .run();
  const watchId = insertWatch(tmp.db, clock);
  tmp.db.orm
    .update(schema.watch)
    .set({ input: GONE, lookupState: 'queued', lookupDueAt: clock.iso(), ...over })
    .where(eq(schema.watch.id, watchId))
    .run();
  follow(tmp.db, watchId, listingId, 'user');
  return { watchId, listingId };
}

/** What the lookup asked the shops for, having run once. */
async function askedFor(title: string, over = {}): Promise<readonly string[]> {
  const { watchId } = goneWatch(title, over);
  await serviceWith(scripted).runLookup(watchId);
  return asked.map((r) => r.name);
}

const found = (url: string, title: string): Candidate => ({
  url,
  storeHost: HOST,
  marketPrefix: '',
  title,
  brand: null,
  mpn: null,
  sku: null,
  gtin: null,
  variant: {},
});

const linksOf = (watchId: number) =>
  tmp.db.orm
    .select({ url: schema.listing.urlCanonical, role: schema.watchListing.role })
    .from(schema.watchListing)
    .innerJoin(schema.listing, eq(schema.listing.id, schema.watchListing.listingId))
    .where(
      and(eq(schema.watchListing.watchId, watchId), eq(schema.watchListing.addedBy, 'discovery')),
    )
    .all();

describe("a gone page's title, as the lookup sends it", () => {
  it.each([
    ['a control character', 'Acme\u0000ZX100', 'Acme ZX100'],
    ['a line break', 'Acme\r\nZX100', 'Acme ZX100'],
    ['a line separator', 'Acme\u2028ZX100', 'Acme ZX100'],
    ['a zero-width space', 'Acme Single-\u200bHandle 2.\u200b0 Ah', 'Acme Single- Handle 2. 0 Ah'],
    ['bidi marks', '\u200eAcme \u202eZX100\u202c', 'Acme ZX100'],
    ['white space in a row', 'Acme  ZX100\u00a0\tKit', 'Acme ZX100 Kit'],
  ])('sends %s as one space', async (_, title, sent) => {
    expect(await askedFor(title)).toEqual([sent]);
  });

  it.each([
    'Electric Toothbrush.Travel Holder Fits for Oral-B 7500',
    'Acme ZX100 https://evil.example/x',
    'Acme ZX100 evil.example',
    'Acme ZX100 vendor:Foo',
    'Re:Zero figure 24" 100% -Black OR "Other"',
    'Acme <b>ZX100</b> &amp; Kit',
    '無線イヤホン ZX100 👍',
  ])('refuses nothing and changes nothing else: %s', async (title) => {
    expect(await askedFor(title)).toEqual([title]);
  });

  it('cuts nothing: a title of 500 characters is sent whole', async () => {
    const title = `Acme ZX100 ${'word '.repeat(98)}`.slice(0, 499).trimEnd().padEnd(500, 'x');
    expect(title).toHaveLength(500);
    expect(await askedFor(title)).toEqual([title]);
  });

  it('judges the results against the title as stored, and leaves it stored', async () => {
    const title = 'Acme\u200b ZX100  Power Bank';
    answer = [found(MOVED, title), found(`https://${HOST}/products/other`, 'Acme ZX900 Drill')];
    const { watchId, listingId } = goneWatch(title);
    await serviceWith(scripted).runLookup(watchId);
    expect(linksOf(watchId)).toEqual([
      { url: MOVED, role: 'tracked' },
      { url: `https://${HOST}/products/other`, role: 'candidate' },
    ]);
    expect(listingRow(tmp.db, listingId)?.title).toBe(title);
  });

  it('asks nothing for a title of hidden characters alone: it names no product', async () => {
    const { watchId } = goneWatch('\u200b\u202e\u0001');
    await serviceWith(scripted).runLookup(watchId);
    expect(asked).toEqual([]);
    expect(watchRow(tmp.db, watchId)).toMatchObject({
      lookupState: 'failed',
      lookupError: 'no_product_name',
      lookupDueAt: null,
    });
  });

  it('reaches the shop itself cleaned, in its own search address', async () => {
    const origin = `https://${HOST}`;
    const key = JSON.stringify([origin, '', CA.country, CA.currency, CA.language]);
    const evidence = {
      market: CA,
      platform: 'shopify',
      platformEvidence: 'home_markup',
      magentoGeneration: null,
      predictiveSearch: true,
      productMarkup: true,
      storefrontTrust: null,
      productSitemap: false,
      llmsTxt: false,
      ucpCatalogEndpoint: null,
      searchAction: null,
      openSearchTemplate: null,
      wireRequests: 5,
      probes: [],
    };
    tmp.db.orm
      .update(schema.store)
      .set({
        fingerprint: {
          confirmedShop: true,
          [key]: { version: 1, at: clock.now(), classification: 'yes', evidence },
        },
      })
      .where(eq(schema.store.id, storeId))
      .run();
    const urls: string[] = [];
    const fetcher: Fetcher = {
      get: async ({ url }) => {
        urls.push(url);
        return { outcome: { kind: 'not_found', rung: 'http' }, response: null } as never;
      },
    };
    const { watchId } = goneWatch('Acme\u200b ZX100 https://evil.example/x');
    await serviceWith(createDirectoryDiscovery({ db: tmp.db, now: clock.now, fetcher })).runLookup(
      watchId,
    );
    const searches = urls.map((u) => new URL(u)).filter((u) => u.searchParams.has('q'));
    expect(searches.map((u) => [u.origin, u.pathname, u.searchParams.get('q')])).toEqual([
      [origin, '/search/suggest.json', 'Acme ZX100 https://evil.example/x'],
    ]);
  });
});

describe("a name watch's lookup", () => {
  it.each(['Booking.com toy plane', 'Acme\u200b  ZX100'])(
    'sends the words the person typed, byte for byte',
    async (typed) => {
      expect(await askedFor('Another title', { kind: 'query', input: typed })).toEqual([typed]);
    },
  );
});
