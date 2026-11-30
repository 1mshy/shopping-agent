// Gone product pages (S§5.8 "Gone listings", the owner's ruling of 2026-11-29): which failed reads
// say the page is gone, how two of them an hour apart confirm it, and what a confirmation does (the
// listing is read no more, its page is blocked for the watches that followed it, each watch's
// lookup is queued, and the reference no longer counts it). sail.ca's saved answers (re-read of
// 2026-11-29: Shopify's `.js` 404 with an empty body, and the product page redirected to a
// collection) are served by a scripted fetcher through the real reader ladder. No network.
import { schema } from '@agentic-dasher/db';
import type { Fetcher, FetcherResult } from '@agentic-dasher/fetch';
import type { FetchOutcome } from '@agentic-dasher/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { goneSignal, pageUrlOf, type ReadSeen } from '../../src/sweep/gone.ts';
import { checkListing, dueListingIds, runSweep } from '../../src/sweep/index.ts';
import type { SweepLogRecord } from '../../src/sweep/log.ts';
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
  PROFILE,
  Script,
  type Scripted,
  TempDb,
  watchRow,
} from './harness.ts';

let tmp: TempDb;
let clock: Clock;
let script: Script;
let logs: SweepLogRecord[];

beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
  script = new Script();
  logs = [];
});
afterEach(() => tmp.dispose());

const HOUR = 60 * MIN;

// ---------------------------------------------------------------------------------------------
// The signal of one read.

const SAIL = 'https://www.sail.ca/en-ca/products/the-north-face-wawona-6-tent-6-person-1493003';
const SAIL_LISTING = `${SAIL}?variant=56879252373664`;

const ok = { kind: 'ok', rung: 'http' } as const;
const failedPage = (fetch: FetchOutcome) => ({ reason: 'fetch_failed', fetch });
const noData = { reason: 'no_structured_data', fetch: null };
const seen = (finalUrl: string | null, over: Partial<ReadSeen> = {}): ReadSeen => ({
  url: SAIL_LISTING,
  marketPrefix: '/en-ca',
  page: finalUrl === null ? null : { outcome: ok, finalUrl },
  platformNotFound: false,
  ...over,
});

describe('the gone signal of one failed read', () => {
  it('sail.ca: the `.js` 404 and the page redirected to a collection read as gone', () => {
    const signal = goneSignal(
      noData,
      seen('https://www.sail.ca/en-ca/collections/the-north-face?variant=56879252373664', {
        platformNotFound: true,
      }),
    );
    expect(signal).toEqual({
      kind: 'gone',
      reason: 'redirected_listing',
      finalUrl: 'https://www.sail.ca/en-ca/collections/the-north-face?variant=56879252373664',
      platformNotFound: true,
    });
  });

  it('a 404 or 410 on the page itself is gone; after a redirect to another site it is not', () => {
    const notFound = failedPage({ kind: 'not_found', rung: 'http' });
    const page = (finalUrl: string) => ({
      page: { outcome: { kind: 'not_found', rung: 'http' } as const, finalUrl },
    });
    expect(goneSignal(notFound, seen(null, page(SAIL_LISTING)))).toMatchObject({
      kind: 'gone',
      reason: 'not_found',
    });
    // The ladder's own outcome, without the response (a scripted read): still the page's 404.
    expect(goneSignal(notFound, seen(null))).toMatchObject({ kind: 'gone', reason: 'not_found' });
    expect(goneSignal(notFound, seen(null, page('https://sail.ca/en-ca/missing')))).toMatchObject({
      kind: 'gone',
    });
    expect(goneSignal(notFound, seen(null, page('https://other.example/x')))).toEqual({
      kind: 'none',
    });
  });

  it('a redirect to the home page, a search or a category page of the same store is gone', () => {
    for (const [to, reason] of [
      ['https://www.sail.ca/en-ca', 'redirected_home'],
      ['https://www.sail.ca/en-ca/', 'redirected_home'],
      ['https://www.sail.ca/', 'redirected_home'],
      ['https://sail.ca/', 'redirected_home'],
      ['https://www.sail.ca/en-ca/search?q=wawona', 'redirected_listing'],
      ['https://www.sail.ca/search?q=wawona', 'redirected_listing'],
      ['https://www.sail.ca/fr-ca/collections/tentes', 'redirected_listing'],
      ['https://www.sail.ca/collections/all', 'redirected_listing'],
    ] as const) {
      expect(goneSignal(noData, seen(to)), to).toMatchObject({ kind: 'gone', reason });
    }
    const woo = { url: 'https://shop.example.ca/product/tent-6/', marketPrefix: '' };
    expect(
      goneSignal(noData, seen('https://shop.example.ca/product-category/tents/', woo)),
    ).toMatchObject({ kind: 'gone', reason: 'redirected_listing' });
    expect(goneSignal(noData, seen('https://shop.example.ca/shop/', woo))).toMatchObject({
      kind: 'gone',
      reason: 'redirected_listing',
    });
    expect(
      goneSignal(noData, seen('https://shop.example.ca/catalogsearch/result/?q=tent', woo)),
    ).toMatchObject({ kind: 'gone', reason: 'redirected_listing' });
  });

  it('a redirect to another product page is moved, never gone; the same product elsewhere is nothing', () => {
    expect(
      goneSignal(
        { reason: 'variant_not_found', fetch: null },
        seen(
          'https://www.sail.ca/en-ca/products/the-north-face-wawona-6-2027?variant=56879252373664',
        ),
      ),
    ).toEqual({
      kind: 'moved',
      to: 'https://www.sail.ca/en-ca/products/the-north-face-wawona-6-2027',
    });
    const woo = { url: 'https://shop.example.ca/product/tent-6/', marketPrefix: '' };
    expect(goneSignal(noData, seen('https://shop.example.ca/product/tent-6-v2/', woo))).toEqual({
      kind: 'moved',
      to: 'https://shop.example.ca/product/tent-6-v2/',
    });
    for (const same of [
      `${SAIL}`,
      `${SAIL}/`,
      'https://www.sail.ca/products/the-north-face-wawona-6-tent-6-person-1493003',
      'https://www.sail.ca/en-ca/collections/tents/products/the-north-face-wawona-6-tent-6-person-1493003',
    ]) {
      expect(goneSignal(noData, seen(same)), same).toEqual({ kind: 'none' });
    }
  });

  it('walls, rate limits, 5xx, network errors, timeouts and refusals are never gone', () => {
    for (const fetch of [
      { kind: 'wall', rung: 'http', vendor: 'cloudflare', mode: 'challenge' },
      { kind: 'wall', rung: 'http', vendor: null, mode: 'access_denied' },
      { kind: 'rate_limited', rung: 'http', retryAfterMs: 60_000 },
      { kind: 'server_error', rung: 'http' },
      { kind: 'network_error', rung: 'http', code: 'ETIMEDOUT' },
      { kind: 'network_error', rung: 'http', code: 'HTTP_301' },
      { kind: 'refused_by_policy', rung: 'http', reason: 'robots' },
      { kind: 'login_required', rung: 'http' },
      { kind: 'empty', rung: 'http' },
    ] as const satisfies readonly FetchOutcome[]) {
      const read = failedPage(fetch);
      expect(goneSignal(read, seen(null, { platformNotFound: true })), fetch.kind).toEqual({
        kind: 'none',
      });
      expect(
        goneSignal(read, seen(null, { page: { outcome: fetch, finalUrl: SAIL_LISTING } })),
        fetch.kind,
      ).toEqual({ kind: 'none' });
    }
  });

  it('ambiguous pages are nothing: no redirect, another site, an unknown kind of page', () => {
    // Shopify's `.js` 404 alone (a headless storefront answers it for every product).
    expect(goneSignal(noData, seen(SAIL_LISTING, { platformNotFound: true }))).toEqual({
      kind: 'none',
    });
    expect(goneSignal(noData, seen('https://other.example/collections/x'))).toEqual({
      kind: 'none',
    });
    expect(goneSignal(noData, seen('https://www.sail.ca/en-ca/pages/discontinued'))).toEqual({
      kind: 'none',
    });
    expect(goneSignal(noData, seen('https://www.sail.ca/en-ca/tv/x'))).toEqual({ kind: 'none' });
    // A listing URL that was itself a listing page never read a price: not judged.
    expect(
      goneSignal(
        noData,
        seen('https://www.sail.ca/', { url: 'https://www.sail.ca/en-ca/collections/tents' }),
      ),
    ).toEqual({ kind: 'none' });
    // No page fetch at all (an endpoint reader's final refusal).
    expect(goneSignal(noData, seen(null))).toEqual({ kind: 'none' });
  });

  it('keys a page without the `#variant=` of a followed variant', () => {
    expect(pageUrlOf(`${SAIL}#variant=sku%3AA`)).toBe(SAIL);
    expect(pageUrlOf(SAIL_LISTING)).toBe(SAIL_LISTING);
  });
});

// ---------------------------------------------------------------------------------------------
// sail.ca through the real ladder.

const COLLECTION_HTML = `<!doctype html><html lang="en-CA"><head><meta charset="utf-8">
<title>The North Face | Sail</title></head><body><main><h1>The North Face</h1>
<ul class="product-grid"><li><a href="/en-ca/products/the-north-face-borealis-backpack">Borealis
</a></li></ul></main></body></html>`;

type PageAnswer = 'collection' | 'moved' | 'wall' | 'server_error' | 'product_404';

const MOVED_TO = 'https://www.sail.ca/en-ca/products/the-north-face-wawona-6-2027';

/** sail.ca as the re-read of 2026-11-29 saw it: `.js` 404 (empty JSON body), then the page. */
function sailFetcher(answers: PageAnswer[], requests: string[]): Fetcher {
  const response = (status: number, finalUrl: string, contentType: string, text: string) => ({
    status,
    finalUrl,
    headers: { 'content-type': contentType, 'powered-by': 'Shopify' },
    setCookies: ['cart_currency=CAD; path=/; SameSite=Lax'],
    contentType,
    body: new TextEncoder().encode(text),
    text,
  });
  return {
    get: async (request): Promise<FetcherResult> => {
      requests.push(`${request.rung} ${request.url}`);
      const base = { robots: null, closedUntil: null };
      if (request.rung === 'api') {
        return {
          ...base,
          outcome: { kind: 'not_found', rung: 'api' },
          response: response(404, request.url, 'application/json; charset=utf-8', ''),
        };
      }
      if (request.url !== SAIL_LISTING) throw new Error(`unexpected request ${request.url}`);
      const answer = answers.shift();
      if (answer === 'collection') {
        return {
          ...base,
          outcome: { kind: 'ok', rung: 'http' },
          response: response(
            200,
            'https://www.sail.ca/en-ca/collections/the-north-face?variant=56879252373664',
            'text/html; charset=utf-8',
            COLLECTION_HTML,
          ),
        };
      }
      if (answer === 'moved') {
        // Another product, without the listing's variant: the URL rule finds no `?variant=`.
        return {
          ...base,
          outcome: { kind: 'ok', rung: 'http' },
          response: response(
            200,
            `${MOVED_TO}?variant=56879252373664`,
            'text/html; charset=utf-8',
            COLLECTION_HTML,
          ),
        };
      }
      if (answer === 'wall') {
        return {
          ...base,
          outcome: { kind: 'wall', rung: 'http', vendor: 'cloudflare', mode: 'challenge' },
          response: response(403, SAIL_LISTING, 'text/html', '<html>Just a moment...</html>'),
        };
      }
      if (answer === 'server_error') {
        return {
          ...base,
          outcome: { kind: 'server_error', rung: 'http' },
          response: response(503, SAIL_LISTING, 'text/html', '<html>Service unavailable</html>'),
        };
      }
      if (answer === 'product_404') {
        return {
          ...base,
          outcome: { kind: 'not_found', rung: 'http' },
          response: response(404, SAIL_LISTING, 'text/html', '<html>Not found</html>'),
        };
      }
      throw new Error('no page answer left');
    },
  };
}

function sailListing() {
  const storeId = tmp.db.orm
    .insert(schema.store)
    .values({
      host: 'www.sail.ca',
      marketPrefix: '/en-ca',
      platform: 'unknown',
      platformEvidence: null,
      country: null,
      baseCurrency: 'unknown',
      markets: null,
      shipsTo: null,
      searchRoute: null,
      readRoute: null,
      identifiersOffered: null,
      isShop: 'unknown',
      trustTier: 'known',
      trustReasons: [],
      source: 'pasted',
      fingerprintedAt: null,
      consecutiveErrors: 0,
      lastOkAt: null,
      lastErrorAt: null,
      lastError: null,
    })
    .returning()
    .get().id;
  const listingId = insertListing(tmp.db, clock, { storeId, url: SAIL_LISTING });
  const watchId = insertWatch(tmp.db, clock);
  follow(tmp.db, watchId, listingId);
  return { storeId, listingId, watchId };
}

/** One check through the real ladder, `minutes` after the previous one. */
async function sailRead(
  listingId: number,
  answers: PageAnswer[],
  requests: string[],
  minutes = 30,
) {
  clock.advance(minutes * MIN);
  const deps = {
    ...depsOf(tmp, clock, script.read, logs),
    fetcher: sailFetcher(answers, requests),
  };
  const { readListing: _scripted, endpointReaders: _none, ...real } = deps;
  return checkListing(real, listingId, { force: true });
}

describe("sail.ca's saved answer shape, through the real reader ladder", () => {
  it('is gone after two gone reads an hour apart: blocked, no more reads, its lookup queued', async () => {
    const { listingId, watchId } = sailListing();
    const requests: string[] = [];
    const answers: PageAnswer[] = ['collection', 'collection', 'collection'];
    const first = await sailRead(listingId, answers, requests);
    const firstAt = clock.iso();
    expect(requests).toEqual([
      'api https://www.sail.ca/en-ca/products/the-north-face-wawona-6-tent-6-person-1493003.js',
      `http ${SAIL_LISTING}`,
    ]);
    expect(first.outcome).toMatchObject({
      kind: 'failed',
      reason: 'no_structured_data',
      gone: { kind: 'gone', reason: 'redirected_listing', since: firstAt, confirmed: false },
    });
    expect(checkRow(tmp.db, listingId)).toMatchObject({
      goneSince: firstAt,
      goneReason: 'redirected_listing',
    });
    expect(listingRow(tmp.db, listingId)?.goneAt).toBeNull();

    // 30 minutes later: gone again, but not yet an hour after the first.
    const second = await sailRead(listingId, answers, requests);
    expect(second.outcome).toMatchObject({ gone: { confirmed: false, since: firstAt } });
    expect(listingRow(tmp.db, listingId)?.goneAt).toBeNull();
    expect(checkRow(tmp.db, listingId)?.nextCheckAt).not.toBeNull();

    // 90 minutes after the first: confirmed.
    const third = await sailRead(listingId, answers, requests, 60);
    const at = clock.iso();
    expect(third.outcome).toMatchObject({
      kind: 'failed',
      gone: { kind: 'gone', reason: 'redirected_listing', since: firstAt, confirmed: true },
      nextCheckAt: null,
    });
    expect(listingRow(tmp.db, listingId)?.goneAt).toBe(at);
    expect(checkRow(tmp.db, listingId)).toMatchObject({
      nextCheckAt: null,
      goneSince: firstAt,
      goneReason: 'redirected_listing',
    });
    expect(tmp.db.orm.select().from(schema.watchBlockedUrl).all()).toEqual([
      {
        id: 1,
        profileId: PROFILE,
        watchId,
        urlCanonical: SAIL_LISTING,
        listingId,
        reason: 'redirected_listing',
        blockedAt: at,
      },
    ]);
    expect(watchRow(tmp.db, watchId)).toMatchObject({
      lookupState: 'queued',
      lookupQueuedAt: at,
      lookupDueAt: at,
      lookupAttempts: 0,
    });
    expect(logs.find((l) => l.event === 'listing_gone')).toMatchObject({
      listingId,
      reason: 'redirected_listing',
      since: firstAt,
      blockedFor: [watchId],
      lookupQueued: [watchId],
    });

    // Never read again, even when asked, and not due.
    const after = await sailRead(listingId, answers, requests);
    expect(after.outcome).toEqual({ kind: 'skipped', why: 'gone' });
    expect(requests).toHaveLength(6);
    expect(dueListingIds(tmp.db, '9999-01-01T00:00:00.000Z', 10)).toEqual([]);
    expect(observationsOf(tmp.db, listingId)).toEqual([]);
    expect(eventsOf(tmp.db)).toEqual([]);
  });

  it('a wall or a 503 is never gone, however long it lasts', async () => {
    const { listingId } = sailListing();
    const requests: string[] = [];
    const answers: PageAnswer[] = ['wall', 'server_error', 'wall', 'server_error', 'wall'];
    for (let i = 0; i < 5; i++) {
      const r = await sailRead(listingId, answers, requests, 6 * 60);
      expect(r.outcome).toMatchObject({ kind: 'failed', gone: null });
    }
    expect(listingRow(tmp.db, listingId)?.goneAt).toBeNull();
    expect(checkRow(tmp.db, listingId)).toMatchObject({ goneSince: null, goneReason: null });
    expect(tmp.db.orm.select().from(schema.watchBlockedUrl).all()).toEqual([]);
  });

  it('a redirect to another product page records it as moved, never as a gone read', async () => {
    const { listingId } = sailListing();
    const requests: string[] = [];
    const answers: PageAnswer[] = ['moved', 'moved', 'moved'];
    for (const minutes of [30, 61, 61]) {
      const r = await sailRead(listingId, answers, requests, minutes);
      expect(r.outcome).toMatchObject({
        kind: 'failed',
        gone: { kind: 'moved', to: MOVED_TO },
      });
    }
    expect(checkRow(tmp.db, listingId)).toMatchObject({
      movedTo: MOVED_TO,
      goneSince: null,
      goneReason: null,
    });
    expect(listingRow(tmp.db, listingId)?.goneAt).toBeNull();
    expect(tmp.db.orm.select().from(schema.watchBlockedUrl).all()).toEqual([]);
  });

  it('a wall between two gone reads neither counts nor resets: the second confirms', async () => {
    const { listingId } = sailListing();
    const requests: string[] = [];
    const answers: PageAnswer[] = ['product_404', 'wall', 'collection'];
    const first = await sailRead(listingId, answers, requests);
    expect(first.outcome).toMatchObject({ gone: { reason: 'not_found', confirmed: false } });
    const walled = await sailRead(listingId, answers, requests, 40);
    expect(walled.outcome).toMatchObject({ gone: null });
    const last = await sailRead(listingId, answers, requests, 40);
    expect(last.outcome).toMatchObject({
      gone: { reason: 'redirected_listing', confirmed: true },
    });
    expect(listingRow(tmp.db, listingId)?.goneAt).toBe(clock.iso());
  });
});

// ---------------------------------------------------------------------------------------------
// Confirmation with scripted reads.

function watched(options: { paused?: boolean } = {}) {
  const storeId = insertStore(tmp.db);
  const listingId = insertListing(tmp.db, clock, { storeId });
  const watchId = insertWatch(tmp.db, clock, options);
  follow(tmp.db, watchId, listingId);
  return {
    storeId,
    listingId,
    watchId,
    url: listingRow(tmp.db, listingId)?.urlCanonical as string,
  };
}

async function read(listingId: number, url: string, step: Scripted, minutes = 30) {
  clock.advance(minutes * MIN);
  script.push(url, step);
  return checkListing(depsOf(tmp, clock, script.read, logs), listingId, { force: true });
}

describe('confirmation', () => {
  it('an observed read between two gone reads starts the count again', async () => {
    const { listingId, url } = watched();
    await read(listingId, url, { fail: 'not_found' });
    await read(listingId, url, { price: 10_000 });
    expect(checkRow(tmp.db, listingId)).toMatchObject({ goneSince: null, goneReason: null });
    const again = await read(listingId, url, { fail: 'not_found' }, 45);
    const since = clock.iso();
    expect(again.outcome).toMatchObject({ gone: { confirmed: false, since } });
    const later = await read(listingId, url, { fail: 'not_found' }, 30);
    expect(later.outcome).toMatchObject({ gone: { confirmed: false, since } });
    expect(listingRow(tmp.db, listingId)?.goneAt).toBeNull();
    const confirmed = await read(listingId, url, { fail: 'not_found' }, 30);
    expect(confirmed.outcome).toMatchObject({ gone: { confirmed: true, since } });
  });

  it('blocks the page for every watch that followed it, and queues the lookup of each tracking one', async () => {
    const { listingId, watchId, url } = watched();
    const paused = insertWatch(tmp.db, clock, { paused: true });
    follow(tmp.db, paused, listingId);
    const candidateOf = insertWatch(tmp.db, clock);
    tmp.db.orm
      .insert(schema.watchListing)
      .values({
        profileId: PROFILE,
        watchId: candidateOf,
        listingId,
        role: 'candidate',
        addedBy: 'discovery',
      })
      .run();
    const archived = insertWatch(tmp.db, clock, { archived: true });
    follow(tmp.db, archived, listingId);
    await read(listingId, url, { fail: 'not_found' });
    await read(listingId, url, { fail: 'not_found' }, 61);
    const blocked = tmp.db.orm
      .select({ watchId: schema.watchBlockedUrl.watchId })
      .from(schema.watchBlockedUrl)
      .all()
      .map((r) => r.watchId)
      .sort((a, b) => a - b);
    expect(blocked).toEqual([watchId, paused, candidateOf]);
    expect(watchRow(tmp.db, watchId)?.lookupState).toBe('queued');
    // A paused watch's lookup waits for it to resume; a candidate link is not looked for again.
    expect(watchRow(tmp.db, paused)?.lookupState).toBe('queued');
    expect(watchRow(tmp.db, candidateOf)?.lookupState).toBe('done');
    expect(watchRow(tmp.db, archived)?.lookupState).toBe('done');
  });

  it('a lookup already queued is left as it is', async () => {
    const { listingId, watchId, url } = watched();
    const dueAt = new Date(clock.ms + 5 * HOUR).toISOString();
    tmp.db.orm
      .update(schema.watch)
      .set({ lookupState: 'queued', lookupDueAt: dueAt })
      .where(eq(schema.watch.id, watchId))
      .run();
    await read(listingId, url, { fail: 'not_found' });
    await read(listingId, url, { fail: 'not_found' }, 61);
    expect(listingRow(tmp.db, listingId)?.goneAt).not.toBeNull();
    expect(watchRow(tmp.db, watchId)).toMatchObject({ lookupState: 'queued', lookupDueAt: dueAt });
  });

  it('the sweep neither picks a gone listing nor leaves it due', async () => {
    const { listingId, url } = watched();
    await read(listingId, url, { fail: 'not_found' });
    await read(listingId, url, { fail: 'not_found' }, 61);
    tmp.db.orm
      .update(schema.listingCheck)
      .set({ nextCheckAt: clock.iso() })
      .where(eq(schema.listingCheck.listingId, listingId))
      .run();
    clock.advance(MIN);
    const counts = await runSweep(depsOf(tmp, clock, script.read, logs));
    expect(counts.checked).toBe(0);
    expect(checkRow(tmp.db, listingId)?.nextCheckAt).toBeNull();
  });
});

describe('a gone listing and the alert rules', () => {
  it('no longer counts toward the reference once gone, and is never read to alert', async () => {
    const watchId = insertWatch(tmp.db, clock);
    const a = insertListing(tmp.db, clock, { storeId: insertStore(tmp.db) });
    const b = insertListing(tmp.db, clock, { storeId: insertStore(tmp.db) });
    follow(tmp.db, watchId, a);
    follow(tmp.db, watchId, b);
    const urlA = listingRow(tmp.db, a)?.urlCanonical as string;
    const urlB = listingRow(tmp.db, b)?.urlCanonical as string;
    for (let i = 0; i < 3; i++) {
      await read(a, urlA, { price: 10_000 });
      await read(b, urlB, { price: 20_000 });
    }
    const before = watchRow(tmp.db, watchId)?.referencePrice;
    expect(before).not.toBe(20_000);

    await read(a, urlA, { fail: 'not_found' });
    await read(a, urlA, { fail: 'not_found' }, 61);
    expect(listingRow(tmp.db, a)?.goneAt).not.toBeNull();
    await read(b, urlB, { price: 20_000 });
    expect(watchRow(tmp.db, watchId)?.referencePrice).toBe(20_000);

    const events = eventsOf(tmp.db).length;
    const r = await read(a, urlA, { price: 1_000 });
    expect(r.outcome).toEqual({ kind: 'skipped', why: 'gone' });
    expect(eventsOf(tmp.db)).toHaveLength(events);
    // The step scripted for A is still there: the store was not asked.
    expect(script.steps.get(urlA)).toHaveLength(1);
  });
});
