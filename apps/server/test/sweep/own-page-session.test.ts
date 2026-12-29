// A listing that its shop sends on to its own address with a session in the path
// (`/product/widget;jsessionid=1`) is at its own page (S§5.8 "Gone listings"): the page answered, or
// its 404 is the listing's own. First the signal of one read, then what a person has of it, through
// the real reader ladder, the sweep and the watch's own lookup. No network.
import { schema } from '@agentic-dasher/db';
import type { Fetcher, FetcherResult } from '@agentic-dasher/fetch';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { endedAtListingPage, goneSignal } from '../../src/sweep/gone.ts';
import { checkListing } from '../../src/sweep/index.ts';
import { createWatchService } from '../../src/watches/index.ts';
import {
  CA,
  Clock,
  checkRow,
  depsOf,
  listingRow,
  MIN,
  PROFILE,
  Script,
  TempDb,
  watchRow,
} from './harness.ts';

const SHOP = 'https://shop.example.ca';
const HOUR = 60 * MIN;

/** The signal of a read of `from` whose page answered (200, no price), or 404, at `to`. */
function signalOf(from: string, to: string, status: 200 | 404, marketPrefix = '') {
  const found = status === 200;
  const outcome = { kind: found ? 'ok' : 'not_found', rung: 'http' } as const;
  return goneSignal(
    { reason: found ? 'no_price' : 'fetch_failed', fetch: found ? null : outcome },
    {
      url: `${SHOP}${from}`,
      marketPrefix,
      page: { outcome, finalUrl: `${SHOP}${to}` },
      // The most that can be held against the page: with it, a redirect home would be gone.
      productEndpoint: 'not_found',
      endpointProven: true,
    },
  );
}

describe('a session in the path of the address a listing was sent on to', () => {
  it.each([
    ['on the end address', '/product/widget', '/product/widget;jsessionid=1'],
    ['on the end address, Shopify', '/products/widget', '/products/widget;jsessionid=1'],
    ['on a page of no known kind', '/widget-p12', '/widget-p12;jsessionid=0A1B.node1'],
    ['on the listing’s own', '/product/widget;jsessionid=1', '/product/widget'],
    ['on both, another one', '/product/widget;jsessionid=1', '/product/widget;jsessionid=2'],
    ['with a trailing slash', '/product/widget/', '/product/widget/;jsessionid=1'],
    ['in the middle of the path', '/tents/widget', '/tents;jsessionid=1/widget'],
    ['with a query of its own', '/item?id=4', '/item;jsessionid=1?id=4'],
    ['an empty one', '/product/widget', '/product/widget;jsessionid='],
    // A listing that lives at the home page or a search, saved with the session of that day.
    ['at the home page', '/;jsessionid=1?p=12', '/;jsessionid=2?p=12'],
    ['at a search', '/search;jsessionid=1?id=4', '/search?id=4'],
  ])('its own page answered, or is gone by its own 404: %s', (_name, from, to) => {
    expect(signalOf(from, to, 200)).toEqual({ kind: 'answered' });
    expect(signalOf(from, to, 404)).toEqual({
      kind: 'gone',
      reason: 'not_found',
      finalUrl: `${SHOP}${to}`,
      endpointNotFound: true,
    });
    // And a price read there is the listing's.
    expect(endedAtListingPage(`${SHOP}${from}`, '', `${SHOP}${to}`)).toBe(false);
  });

  it('the same product under another market or collection path answered, as without the session', () => {
    for (const to of ['/fr-ca/products/widget', '/collections/all/products/widget']) {
      expect(signalOf('/en-ca/products/widget', to, 200, '/en-ca')).toEqual({ kind: 'answered' });
      const dressed = `${to};jsessionid=1`;
      expect(signalOf('/en-ca/products/widget', dressed, 200, '/en-ca')).toEqual({
        kind: 'answered',
      });
      // Its 404 is another page's, as without the session.
      expect(signalOf('/en-ca/products/widget', dressed, 404, '/en-ca').kind).toBe('weak');
    }
  });

  it('the same product under a collection is no collection page, wherever the session stands', () => {
    const to = '/collections/a/products;jsessionid=1/widget';
    expect(signalOf('/products/widget', to, 200)).toEqual({ kind: 'answered' });
    expect(signalOf('/products/widget', to, 404).kind).toBe('weak');
  });

  it.each([
    ['another product', '/product/widget', '/product/other;jsessionid=1'],
    ['another product, Shopify', '/products/widget', '/products/other;jsessionid=1'],
    ['another product, the variant kept', '/products/a?variant=4', '/products/b;sid=1?variant=4'],
    ['another product, an option', '/product/a?color=red', '/product/b;sid=1?color=blue'],
    ['from an address with a session', '/product/widget;sid=1', '/product/other;sid=1'],
    // Not a session: the shop's own name for another product, or for this one's version.
    ['another path parameter', '/product/bolt', '/product/bolt;m8'],
    ['another path parameter with a value', '/product/bolt', '/product/bolt;size=m8'],
    ['an encoded semicolon', '/product/bolt', '/product/bolt%3Bjsessionid=1'],
  ])('another product page stays moved, and its 404 weak: %s', (_name, from, to) => {
    expect(signalOf(from, to, 200)).toEqual({ kind: 'moved', to: `${SHOP}${to.split('?')[0]}` });
    expect(signalOf(from, to, 404).kind).toBe('weak');
  });

  it('a 404 with another query is weak, with a session or without', () => {
    for (const to of ['/products/a?variant=5', '/products/a;jsessionid=1?variant=5']) {
      expect(signalOf('/products/a?variant=4', to, 404).kind, to).toBe('weak');
    }
  });
});

describe('what a watch has of a shop that puts a session in every address', () => {
  let tmp: TempDb;
  let clock: Clock;
  let status: 200 | 404;
  let sessions: number;
  let service: ReturnType<typeof createWatchService>;
  const LINK = `${SHOP}/product/widget`;

  beforeEach(() => {
    tmp = new TempDb();
    clock = new Clock();
    status = 200;
    sessions = 0;
    service = createWatchService({ db: tmp.db, now: clock.now, market: () => CA });
  });
  afterEach(() => tmp.dispose());

  /** The shop: no platform endpoint, and its page is sent on to itself with a new session. */
  const shop: Fetcher = {
    get: async (request): Promise<FetcherResult> => {
      const base = { robots: null, closedUntil: null };
      if (request.rung === 'api') {
        return { ...base, outcome: { kind: 'not_found', rung: 'api' }, response: null };
      }
      sessions += 1;
      const text = '<html><body><h1>Widget</h1><p>Call the store.</p></body></html>';
      return {
        ...base,
        outcome: { kind: status === 200 ? 'ok' : 'not_found', rung: 'http' },
        response: {
          status,
          finalUrl: `${request.url};jsessionid=${sessions}`,
          headers: { 'content-type': 'text/html' },
          setCookies: [],
          contentType: 'text/html',
          body: new TextEncoder().encode(text),
          text,
        },
      };
    },
  };

  async function read(listingId: number, after: number) {
    clock.advance(after);
    const deps = depsOf(tmp, clock, new Script().read, [], { fetcher: shop });
    const { readListing: _scripted, endpointReaders: _none, ...real } = deps;
    return (await checkListing(real, listingId, { force: true })).outcome;
  }

  async function watched() {
    const { watch } = service.create(PROFILE, { input: LINK });
    await service.runLookup(watch.id);
    const link = tmp.db.orm
      .select()
      .from(schema.watchListing)
      .where(eq(schema.watchListing.watchId, watch.id))
      .get();
    return { watchId: watch.id, listingId: link?.listingId as number };
  }

  const pagesOf = (watchId: number) =>
    tmp.db.orm
      .select({ url: schema.listing.urlCanonical, role: schema.watchListing.role })
      .from(schema.watchListing)
      .innerJoin(schema.listing, eq(schema.listing.id, schema.watchListing.listingId))
      .where(eq(schema.watchListing.watchId, watchId))
      .orderBy(schema.watchListing.id)
      .all();

  it('its own page is never offered as a replacement of itself', async () => {
    const { watchId, listingId } = await watched();
    // No price for three days: the daily re-discovery looks for the product again.
    let lookups = 0;
    for (let i = 0; i < 12; i++) {
      expect(await read(listingId, 6 * HOUR)).toMatchObject({ kind: 'failed', gone: null });
      expect(checkRow(tmp.db, listingId)?.movedTo).toBeNull();
      if (watchRow(tmp.db, watchId)?.lookupState === 'queued') lookups += 1;
      await service.runDueLookups(new AbortController().signal);
    }
    expect(lookups).toBeGreaterThan(1);
    expect(pagesOf(watchId)).toEqual([{ url: LINK, role: 'tracked' }]);
  });

  it('its 404 confirms it gone, and its page brings it back', async () => {
    const { listingId } = await watched();
    status = 404;
    await read(listingId, HOUR);
    await read(listingId, 12 * HOUR);
    expect(await read(listingId, 12 * HOUR)).toMatchObject({
      gone: { kind: 'gone', reason: 'not_found', confirmed: true },
    });
    expect(listingRow(tmp.db, listingId)?.goneAt).toBe(clock.iso());
    status = 200;
    expect(await read(listingId, 7 * 24 * HOUR)).toMatchObject({ gone: { kind: 'back' } });
    expect(listingRow(tmp.db, listingId)?.goneAt).toBeNull();
    expect(tmp.db.orm.select().from(schema.watchBlockedUrl).all()).toEqual([]);
  });
});
