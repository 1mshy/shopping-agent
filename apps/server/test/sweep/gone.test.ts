// Gone product pages (S§5.8 "Gone listings", the owner's ruling of 2026-11-29, tightened on
// 2026-12-01): which failed reads say the page is gone (a 404 or 410 on the page itself; a redirect
// to the store's home or a listing page only when the platform's own product endpoint answered
// 404 or 410 in the same check), how at least three of them spanning a day confirm it, what a page
// that answers does (it starts the count again, and brings a gone listing back), and what a
// confirmation does (the listing is read once a week, its page is blocked for the watches that
// followed it, each watch's lookup is queued, the reference no longer counts it). sail.ca's saved
// answers (re-read of 2026-11-29: Shopify's `.js` 404 with an empty body, and the product page
// redirected to a collection) are served by a scripted fetcher through the real reader ladder.
// No network.
import { schema } from '@agentic-dasher/db';
import type { Fetcher, FetcherResult } from '@agentic-dasher/fetch';
import type { FetchOutcome } from '@agentic-dasher/shared';
import type { EndpointReader, ListingReadResult, ReadVariants } from '@agentic-dasher/sources';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { goneSignal, pageUrlOf, productEndpointOf, type ReadSeen } from '../../src/sweep/gone.ts';
import { checkListing, dueListingIds, runSweep } from '../../src/sweep/index.ts';
import type { SweepLogRecord } from '../../src/sweep/log.ts';
import {
  GONE_CONFIRM_READS,
  GONE_CONFIRM_SPAN_MS,
  GONE_RECHECK_MS,
} from '../../src/sweep/policy.ts';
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
  readOf,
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
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();

describe('the rule as named constants', () => {
  it('three gone reads spanning a day confirm; a gone listing is read again once a week', () => {
    expect(GONE_CONFIRM_READS).toBe(3);
    expect(GONE_CONFIRM_SPAN_MS).toBe(DAY);
    expect(GONE_RECHECK_MS).toBe(7 * DAY);
  });
});

// ---------------------------------------------------------------------------------------------
// The signal of one read.

const SAIL = 'https://www.sail.ca/en-ca/products/the-north-face-wawona-6-tent-6-person-1493003';
const SAIL_LISTING = `${SAIL}?variant=56879252373664`;
const SAIL_JS = `${SAIL}.js`;

const ok = { kind: 'ok', rung: 'http' } as const;
const failedPage = (fetch: FetchOutcome) => ({ reason: 'fetch_failed', fetch });
const noData = { reason: 'no_structured_data', fetch: null };
const seen = (finalUrl: string | null, over: Partial<ReadSeen> = {}): ReadSeen => ({
  url: SAIL_LISTING,
  marketPrefix: '/en-ca',
  page: finalUrl === null ? null : { outcome: ok, finalUrl },
  productEndpoint: null,
  endpointProven: false,
  ...over,
});
/** The product endpoint's 404, on a store where that endpoint is known to answer for products. */
const endpoint404 = { productEndpoint: 'not_found', endpointProven: true } as const;
/** The same 404 where nothing shows the endpoint answers for any product (unknown, headless). */
const unproven404 = { productEndpoint: 'not_found' } as const;

describe('the gone signal of one failed read', () => {
  it('sail.ca: the `.js` 404 and the page redirected to a collection read as gone', () => {
    const signal = goneSignal(
      noData,
      seen(
        'https://www.sail.ca/en-ca/collections/the-north-face?variant=56879252373664',
        endpoint404,
      ),
    );
    expect(signal).toEqual({
      kind: 'gone',
      reason: 'redirected_listing',
      finalUrl: 'https://www.sail.ca/en-ca/collections/the-north-face?variant=56879252373664',
      endpointNotFound: true,
    });
  });

  it('a 404 or 410 on the page itself is gone; after a redirect to another site it is weak', () => {
    const notFound = failedPage({ kind: 'not_found', rung: 'http' });
    const page = (finalUrl: string) => ({
      page: { outcome: { kind: 'not_found', rung: 'http' } as const, finalUrl },
    });
    expect(goneSignal(notFound, seen(null, page(SAIL_LISTING)))).toMatchObject({
      kind: 'gone',
      reason: 'not_found',
      endpointNotFound: false,
    });
    // The ladder's own outcome, without the response (a scripted read): still the page's 404.
    expect(goneSignal(notFound, seen(null))).toMatchObject({ kind: 'gone', reason: 'not_found' });
    expect(
      goneSignal(notFound, seen(null, page(`${SAIL}/?variant=56879252373664&utm_source=x`))),
    ).toMatchObject({ kind: 'gone' });
    // The listing's variant dropped by a redirect: another page.
    expect(goneSignal(notFound, seen(null, page(`${SAIL}/`)))).toMatchObject({ kind: 'weak' });
    expect(goneSignal(notFound, seen(null, page('https://other.example/x')))).toMatchObject({
      kind: 'weak',
    });
  });

  it('a redirect to the home page or a listing page is gone only when the product endpoint answered 404 or 410', () => {
    const cases = [
      [SAIL_LISTING, '/en-ca', 'https://www.sail.ca/en-ca', 'redirected_home'],
      [SAIL_LISTING, '/en-ca', 'https://www.sail.ca/en-ca/', 'redirected_home'],
      [SAIL_LISTING, '/en-ca', 'https://www.sail.ca/', 'redirected_home'],
      [SAIL_LISTING, '/en-ca', 'https://sail.ca/', 'redirected_home'],
      [SAIL_LISTING, '/en-ca', 'https://www.sail.ca/en-ca/search?q=wawona', 'redirected_listing'],
      [SAIL_LISTING, '/en-ca', 'https://www.sail.ca/search?q=wawona', 'redirected_listing'],
      [
        SAIL_LISTING,
        '/en-ca',
        'https://www.sail.ca/fr-ca/collections/tentes',
        'redirected_listing',
      ],
      [SAIL_LISTING, '/en-ca', 'https://www.sail.ca/collections/all', 'redirected_listing'],
      // The review of PR 56: a sold-out product sent to its collection, a maintenance or bot
      // redirect to the home page, a market URL sent to the root, a Woo product sent to the shop.
      [
        'https://shop.example.ca/products/acme-zx100',
        '',
        'https://shop.example.ca/collections/headphones',
        'redirected_listing',
      ],
      [
        'https://shop.example.ca/products/acme-zx100',
        '',
        'https://shop.example.ca/',
        'redirected_home',
      ],
      [
        'https://shop.example.ca/en-ca/products/x',
        '/en-ca',
        'https://shop.example.ca/',
        'redirected_home',
      ],
      [
        'https://shop.example.ca/fr/products/y',
        '',
        'https://shop.example.ca/fr/',
        'redirected_home',
      ],
      [
        'https://shop.example.ca/product/x/',
        '',
        'https://shop.example.ca/shop/',
        'redirected_listing',
      ],
      [
        'https://shop.example.ca/product/tent-6/',
        '',
        'https://shop.example.ca/product-category/tents/',
        'redirected_listing',
      ],
      [
        'https://shop.example.ca/product/tent-6/',
        '',
        'https://shop.example.ca/catalogsearch/result/?q=tent',
        'redirected_listing',
      ],
    ] as const;
    for (const [url, marketPrefix, to, reason] of cases) {
      // Uncorroborated: a weak signal, never a gone read.
      expect(goneSignal(noData, seen(to, { url, marketPrefix })), `${url} → ${to}`).toEqual({
        kind: 'weak',
        reason,
        finalUrl: to,
      });
      // Corroborated by the platform's own product endpoint in the same check: a gone read.
      expect(
        goneSignal(noData, seen(to, { url, marketPrefix, ...endpoint404 })),
        `${url} → ${to} with the endpoint's 404`,
      ).toEqual({ kind: 'gone', reason, finalUrl: to, endpointNotFound: true });
      // A 404 from an endpoint nothing shows to answer for products (a store whose platform is
      // unknown, a headless Shopify store) corroborates nothing: still weak.
      expect(
        goneSignal(noData, seen(to, { url, marketPrefix, ...unproven404 })),
        `${url} → ${to} with an unproven endpoint's 404`,
      ).toEqual({ kind: 'weak', reason, finalUrl: to });
    }
  });

  it("a 404 counts only at the listing's own page; after a redirect to another page it is weak", () => {
    const notFound = failedPage({ kind: 'not_found', rung: 'http' });
    const at = (finalUrl: string) => ({
      page: { outcome: { kind: 'not_found', rung: 'http' } as const, finalUrl },
    });
    const own = 'https://shop.example.ca/en-ca/products/x';
    // The listing's own page, but for differences that name the same page.
    for (const same of [
      own,
      `${own}/`,
      'https://shop.example.ca/EN-CA/Products/X',
      'http://shop.example.ca/en-ca/products/x',
      'https://www.shop.example.ca/en-ca/products/x',
      // Tracking parameters only.
      `${own}?utm_source=mail&fbclid=abc`,
      `${own}?athbdg=L1400&athena=true`,
    ]) {
      expect(
        goneSignal(notFound, seen(null, { url: own, marketPrefix: '/en-ca', ...at(same) })),
        same,
      ).toMatchObject({ kind: 'gone', reason: 'not_found' });
    }
    // The review of 63ae31f: another market, a login page, a renamed product.
    for (const other of [
      'https://shop.example.ca/en-us/products/x',
      'https://shop.example.ca/account/login',
      'https://shop.example.ca/products/x-renamed',
      'https://other.example/products/x',
      // Any other parameter that differs names another page (the third review).
      `${own}?variant=1`,
      `${own}?conditionGroupCode=2`,
      `${own}?athena=Red`,
    ]) {
      expect(
        goneSignal(notFound, seen(null, { url: own, marketPrefix: '/en-ca', ...at(other) })),
        other,
      ).toEqual({ kind: 'weak', reason: 'not_found', finalUrl: other });
    }
    const php = 'https://shop.example.ca/product.php?id=1';
    expect(
      goneSignal(notFound, seen(null, { url: php, marketPrefix: '', ...at(php) })),
    ).toMatchObject({ kind: 'gone', reason: 'not_found' });
    expect(
      goneSignal(
        notFound,
        seen(null, {
          url: php,
          marketPrefix: '',
          ...at('https://shop.example.ca/product.php?id=2'),
        }),
      ),
    ).toMatchObject({ kind: 'weak', reason: 'not_found' });
  });

  it('a session in the path of the home page or a search changes nothing of that, and makes no other page one', () => {
    const own = { url: 'https://shop.example.ca/products/x', marketPrefix: '' };
    for (const [to, reason] of [
      ['https://shop.example.ca/;jsessionid=1', 'redirected_home'],
      ['https://shop.example.ca/search;jsessionid=1?q=x', 'redirected_listing'],
    ] as const) {
      const weak = { kind: 'weak', reason, finalUrl: to };
      expect(goneSignal(noData, seen(to, own)), to).toEqual(weak);
      const gone = { ...weak, kind: 'gone', endpointNotFound: true };
      expect(goneSignal(noData, seen(to, { ...own, ...endpoint404 })), to).toEqual(gone);
    }
    for (const [to, url] of [
      ['https://shop.example.ca/;product=y', own.url],
      ['https://shop.example.ca/;jsessionid=1/products/y', own.url],
      // Not told to be another product by its address without the session, as before.
      ['https://shop.example.ca/collections;jsessionid=1/all/products/y', own.url],
    ] as const) {
      const signal = goneSignal(noData, seen(to, { url, marketPrefix: '', ...endpoint404 }));
      expect(signal, to).toEqual({ kind: 'none' });
    }
    for (const [to, url] of [
      // What is known to be the product page stays one.
      ['https://shop.example.ca/collections/;jsessionid=1/products/x', own.url],
      // The listing lives there, under the session of the day it was saved.
      ['https://shop.example.ca/;jsessionid=2?p=12', 'https://shop.example.ca/;jsessionid=1?p=12'],
    ] as const) {
      const signal = goneSignal(noData, seen(to, { url, marketPrefix: '', ...endpoint404 }));
      expect(signal, to).toEqual({ kind: 'answered' });
    }
  });

  it('a redirect to another product page is moved, never gone', () => {
    expect(
      goneSignal(
        { reason: 'variant_not_found', fetch: null },
        seen(
          'https://www.sail.ca/en-ca/products/the-north-face-wawona-6-2027?variant=56879252373664',
          endpoint404,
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
  });

  it('a page that answered at its own URL, or a product endpoint that answered, is the page there', () => {
    for (const same of [
      SAIL_LISTING,
      `${SAIL}`,
      `${SAIL}/`,
      'https://www.sail.ca/products/the-north-face-wawona-6-tent-6-person-1493003',
      'https://www.sail.ca/en-ca/collections/tents/products/the-north-face-wawona-6-tent-6-person-1493003',
    ]) {
      expect(goneSignal(noData, seen(same)), same).toEqual({ kind: 'answered' });
      // Whatever the endpoint said: the page itself answered.
      expect(goneSignal(noData, seen(same, endpoint404)), same).toEqual({ kind: 'answered' });
    }
    // The endpoint answered for the product (its refusal was final, no page fetch).
    expect(
      goneSignal(
        { reason: 'variant_not_found', fetch: null },
        seen(null, { productEndpoint: 'ok' }),
      ),
    ).toEqual({ kind: 'answered' });
    // The endpoint answered even though the page went to a collection: the product is there.
    expect(
      goneSignal(
        noData,
        seen('https://www.sail.ca/en-ca/collections/the-north-face', { productEndpoint: 'ok' }),
      ),
    ).toEqual({ kind: 'answered' });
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
      expect(goneSignal(read, seen(null, endpoint404)), fetch.kind).toEqual({ kind: 'none' });
      expect(
        goneSignal(read, seen(null, { page: { outcome: fetch, finalUrl: SAIL_LISTING } })),
        fetch.kind,
      ).toEqual({ kind: 'none' });
    }
  });

  it('ambiguous pages are nothing: no redirect, another site, an unknown kind of page', () => {
    // Shopify's `.js` 404 alone (a headless storefront answers it for every product).
    expect(goneSignal(noData, seen(null, endpoint404))).toEqual({ kind: 'none' });
    expect(goneSignal(noData, seen('https://other.example/collections/x', endpoint404))).toEqual({
      kind: 'none',
    });
    expect(
      goneSignal(noData, seen('https://www.sail.ca/en-ca/pages/discontinued', endpoint404)),
    ).toEqual({ kind: 'none' });
    expect(goneSignal(noData, seen('https://www.sail.ca/en-ca/tv/x', endpoint404))).toEqual({
      kind: 'none',
    });
    // A listing URL that was itself a listing page never read a price: not judged.
    expect(
      goneSignal(
        noData,
        seen('https://www.sail.ca/', {
          url: 'https://www.sail.ca/en-ca/collections/tents',
          ...endpoint404,
        }),
      ),
    ).toEqual({ kind: 'none' });
    // No page fetch at all (an endpoint reader's final refusal), no endpoint answer.
    expect(goneSignal(noData, seen(null))).toEqual({ kind: 'none' });
  });

  it("knows the platform's own product endpoint of the listing", () => {
    expect(productEndpointOf(SAIL_LISTING, SAIL_JS)).toBe(true);
    expect(productEndpointOf(SAIL_LISTING, `${SAIL}.json`)).toBe(true);
    expect(
      productEndpointOf(
        SAIL_LISTING,
        'https://sail.ca/products/the-north-face-wawona-6-tent-6-person-1493003.js',
      ),
    ).toBe(true);
    expect(productEndpointOf(SAIL_LISTING, 'https://www.sail.ca/en-ca/cart.js')).toBe(false);
    expect(productEndpointOf(SAIL_LISTING, 'https://www.sail.ca/en-ca/products/other.js')).toBe(
      false,
    );
    expect(
      productEndpointOf(
        SAIL_LISTING,
        'https://other.example/products/the-north-face-wawona-6-tent-6-person-1493003.js',
      ),
    ).toBe(false);
    // The page itself is not its endpoint.
    expect(productEndpointOf(SAIL_LISTING, SAIL_LISTING)).toBe(false);
    // A WooCommerce listing has no endpoint whose 404 says the product is gone.
    expect(
      productEndpointOf(
        'https://shop.example.ca/product/tent-6/',
        'https://shop.example.ca/wp-json/wc/store/v1/products?slug=tent-6',
      ),
    ).toBe(false);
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

/** The product page at its own URL, with no price a reader can take (sold out, a quote form). */
const PRODUCT_NO_PRICE_HTML = `<!doctype html><html lang="en-CA"><head><meta charset="utf-8">
<title>The North Face Wawona 6 | Sail</title></head><body><main><h1>Wawona 6</h1>
<p>Call the store for availability.</p></main></body></html>`;

type PageAnswer =
  | 'collection'
  | 'moved'
  | 'wall'
  | 'server_error'
  | 'product_404'
  | 'product_no_price';

const MOVED_TO = 'https://www.sail.ca/en-ca/products/the-north-face-wawona-6-2027';

/**
 * sail.ca as the re-read of 2026-11-29 saw it: every `api` request answers `api` (the `.js` 404
 * with an empty JSON body by default), then the page answers the next of `answers`.
 */
function sailFetcher(
  answers: PageAnswer[],
  requests: string[],
  api: 'not_found' | 'server_error' = 'not_found',
): Fetcher {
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
        return api === 'not_found'
          ? {
              ...base,
              outcome: { kind: 'not_found', rung: 'api' },
              response: response(404, request.url, 'application/json; charset=utf-8', ''),
            }
          : {
              ...base,
              outcome: { kind: 'server_error', rung: 'api' },
              response: response(503, request.url, 'text/html', 'busy'),
            };
      }
      if (request.url !== SAIL_LISTING) throw new Error(`unexpected request ${request.url}`);
      const answer = answers.shift();
      const html = (finalUrl: string, text: string) => ({
        ...base,
        outcome: { kind: 'ok', rung: 'http' } as const,
        response: response(200, finalUrl, 'text/html; charset=utf-8', text),
      });
      if (answer === 'collection') {
        return html(
          'https://www.sail.ca/en-ca/collections/the-north-face?variant=56879252373664',
          COLLECTION_HTML,
        );
      }
      // Another product, without the listing's variant: the URL rule finds no `?variant=`.
      if (answer === 'moved') return html(`${MOVED_TO}?variant=56879252373664`, COLLECTION_HTML);
      if (answer === 'product_no_price') return html(SAIL_LISTING, PRODUCT_NO_PRICE_HTML);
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

/**
 * How the directory knows a store's platform. sail.ca is a Shopify store; the fixture records it
 * as one, and (`sailListing`) gives it a dated proof that its `.js` endpoint answers for products
 * that exist: another listing of the store read through it the day before. As the directory has it
 * today (platform unknown, no such read), its `.js` 404 is no evidence.
 */
type StorePlatformSeen = {
  readonly platform: 'shopify' | 'unknown';
  readonly platformEvidence: string | null;
};
const SAIL_PROVEN: StorePlatformSeen = {
  platform: 'shopify',
  platformEvidence: 'direct_read https://www.sail.ca',
};

/**
 * A dated proof that the store's product endpoint answers: another listing of the store read
 * through it (a scripted `api` platform_json observation) now; its watch is then archived, so the
 * listing is not read again.
 */
async function endpointAnswered(storeId: number, url: string): Promise<number> {
  const id = insertListing(tmp.db, clock, { storeId, url });
  const watchId = insertWatch(tmp.db, clock);
  follow(tmp.db, watchId, id);
  script.push(url, { price: 25_000 });
  const r = await checkListing(depsOf(tmp, clock, script.read, logs), id, { force: true });
  expect(r.outcome.kind).toBe('read');
  tmp.db.orm
    .update(schema.watch)
    .set({ archivedAt: clock.iso() })
    .where(eq(schema.watch.id, watchId))
    .run();
  return id;
}

async function sailListing(
  platform: StorePlatformSeen = SAIL_PROVEN,
  proof = platform === SAIL_PROVEN,
) {
  const storeId = tmp.db.orm
    .insert(schema.store)
    .values({
      host: 'www.sail.ca',
      marketPrefix: '/en-ca',
      ...platform,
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
  if (proof) await endpointAnswered(storeId, 'https://www.sail.ca/en-ca/products/sibling');
  const listingId = insertListing(tmp.db, clock, { storeId, url: SAIL_LISTING });
  const watchId = insertWatch(tmp.db, clock);
  follow(tmp.db, watchId, listingId);
  return { storeId, listingId, watchId };
}

interface SailOptions {
  readonly api?: 'not_found' | 'server_error';
  readonly endpointReaders?: readonly EndpointReader[];
}

/** One check through the real ladder, `minutes` after the previous one. */
async function sailRead(
  listingId: number,
  answers: PageAnswer[],
  requests: string[],
  minutes = 30,
  options: SailOptions = {},
) {
  clock.advance(minutes * MIN);
  const deps = {
    ...depsOf(tmp, clock, script.read, logs),
    fetcher: sailFetcher(answers, requests, options.api),
  };
  const { readListing: _scripted, endpointReaders: _none, ...real } = deps;
  return checkListing(
    options.endpointReaders === undefined
      ? real
      : { ...real, endpointReaders: options.endpointReaders },
    listingId,
    { force: true },
  );
}

const blocks = () => tmp.db.orm.select().from(schema.watchBlockedUrl).all();

describe("sail.ca's saved answer shape, through the real reader ladder", () => {
  it('is confirmed by three gone reads spanning a day, not two an hour apart; then read once a week', async () => {
    const { listingId, watchId } = await sailListing();
    const requests: string[] = [];
    const answers: PageAnswer[] = Array.from({ length: 5 }, () => 'collection');
    const first = await sailRead(listingId, answers, requests);
    const firstAt = clock.iso();
    expect(requests).toEqual([`api ${SAIL_JS}`, `http ${SAIL_LISTING}`]);
    expect(first.outcome).toMatchObject({
      kind: 'failed',
      reason: 'no_structured_data',
      gone: {
        kind: 'gone',
        reason: 'redirected_listing',
        since: firstAt,
        reads: 1,
        confirmed: false,
        goneAt: null,
      },
    });
    expect(checkRow(tmp.db, listingId)).toMatchObject({
      goneSince: firstAt,
      goneReason: 'redirected_listing',
      goneReads: 1,
    });

    // Two more gone reads, an hour and a half after the first: three reads, but not a day.
    await sailRead(listingId, answers, requests, 30);
    const third = await sailRead(listingId, answers, requests, 60);
    expect(third.outcome).toMatchObject({ gone: { confirmed: false, since: firstAt, reads: 3 } });
    expect(listingRow(tmp.db, listingId)?.goneAt).toBeNull();
    expect(blocks()).toEqual([]);

    // A day after the first: confirmed.
    const fourth = await sailRead(listingId, answers, requests, 22 * 60 + 30);
    const at = clock.iso();
    const weekly = iso(clock.ms + 7 * DAY);
    expect(fourth.outcome).toMatchObject({
      kind: 'failed',
      gone: {
        kind: 'gone',
        reason: 'redirected_listing',
        since: firstAt,
        reads: 4,
        confirmed: true,
        goneAt: at,
      },
      nextCheckAt: weekly,
    });
    expect(listingRow(tmp.db, listingId)?.goneAt).toBe(at);
    expect(checkRow(tmp.db, listingId)).toMatchObject({
      nextCheckAt: weekly,
      goneSince: firstAt,
      goneReason: 'redirected_listing',
      goneReads: 4,
    });
    expect(blocks()).toEqual([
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
      reads: 4,
      blockedFor: [watchId],
      lookupQueued: [watchId],
    });

    // Not read again before its weekly re-read, even when asked.
    const early = await sailRead(listingId, answers, requests, 6 * 24 * 60);
    expect(early.outcome).toEqual({ kind: 'skipped', why: 'gone' });
    expect(requests).toHaveLength(8);
    expect(dueListingIds(tmp.db, clock.iso(), 10)).toEqual([]);

    // A week after: due, read, still gone; the next read is a week later again.
    clock.advance(DAY);
    expect(dueListingIds(tmp.db, clock.iso(), 10)).toEqual([listingId]);
    const again = await sailRead(listingId, answers, requests, 0);
    expect(again.outcome).toMatchObject({
      kind: 'failed',
      gone: { kind: 'gone', confirmed: false, goneAt: at },
      nextCheckAt: iso(clock.ms + 7 * DAY),
    });
    expect(requests).toHaveLength(10);
    expect(listingRow(tmp.db, listingId)?.goneAt).toBe(at);
    expect(observationsOf(tmp.db, listingId)).toEqual([]);
    expect(eventsOf(tmp.db)).toEqual([]);
  });

  it('comes back on its own when its page answers at its own URL', async () => {
    const { listingId, watchId } = await sailListing();
    const requests: string[] = [];
    const answers: PageAnswer[] = ['product_404', 'product_404', 'product_404', 'product_no_price'];
    await sailRead(listingId, answers, requests);
    await sailRead(listingId, answers, requests, 12 * 60);
    const confirmed = await sailRead(listingId, answers, requests, 12 * 60);
    expect(confirmed.outcome).toMatchObject({ gone: { reason: 'not_found', confirmed: true } });
    expect(blocks()).toHaveLength(1);

    clock.advance(7 * DAY);
    const back = await sailRead(listingId, answers, requests, 0);
    expect(back.outcome).toMatchObject({ kind: 'failed', gone: { kind: 'back' } });
    expect(listingRow(tmp.db, listingId)?.goneAt).toBeNull();
    expect(blocks()).toEqual([]);
    const check = checkRow(tmp.db, listingId);
    expect(check).toMatchObject({ goneSince: null, goneReason: null, goneReads: null });
    // Read on the error back-off again, not a week later.
    expect(Date.parse(check?.nextCheckAt as string)).toBeLessThan(clock.ms + DAY);
    expect(logs.find((l) => l.event === 'listing_back')).toMatchObject({ listingId });
    expect(watchRow(tmp.db, watchId)?.lookupState).toBe('queued');
  });

  it('a redirect the product endpoint does not corroborate is a weak signal, never a gone read', async () => {
    const { listingId } = await sailListing();
    const requests: string[] = [];
    const answers: PageAnswer[] = Array.from({ length: 5 }, () => 'collection');
    for (let i = 0; i < 5; i++) {
      // The `.js` answered 503, not 404: the redirect alone says nothing beyond doubt.
      const r = await sailRead(listingId, answers, requests, 12 * 60, { api: 'server_error' });
      expect(r.outcome).toMatchObject({
        kind: 'failed',
        gone: { kind: 'weak', reason: 'redirected_listing' },
      });
    }
    expect(listingRow(tmp.db, listingId)?.goneAt).toBeNull();
    expect(checkRow(tmp.db, listingId)).toMatchObject({ goneSince: null, goneReads: null });
    expect(blocks()).toEqual([]);
    expect(logs.filter((l) => l.event === 'failed_read').at(-1)).toMatchObject({
      gone: { kind: 'weak', reason: 'redirected_listing' },
    });
  });

  it("a 404 of another endpoint (not the product's own) does not corroborate a redirect", async () => {
    const { listingId } = await sailListing();
    const requests: string[] = [];
    const answers: PageAnswer[] = Array.from({ length: 4 }, () => 'collection');
    const cartProbe: EndpointReader = {
      method: 'platform_json',
      applies: () => true,
      read: async (_request, context) => {
        await context.get({ url: 'https://www.sail.ca/en-ca/cart.js', rung: 'api' });
        return { kind: 'not_applicable' };
      },
    };
    for (let i = 0; i < 4; i++) {
      const r = await sailRead(listingId, answers, requests, 12 * 60, {
        endpointReaders: [cartProbe],
      });
      expect(r.outcome).toMatchObject({ gone: { kind: 'weak' } });
    }
    expect(requests.filter((r) => r.startsWith('api'))).toHaveLength(4);
    expect(listingRow(tmp.db, listingId)?.goneAt).toBeNull();
  });

  it('a wall or a 503 is never gone, however long it lasts', async () => {
    const { listingId } = await sailListing();
    const requests: string[] = [];
    const answers: PageAnswer[] = ['wall', 'server_error', 'wall', 'server_error', 'wall'];
    for (let i = 0; i < 5; i++) {
      const r = await sailRead(listingId, answers, requests, 6 * 60);
      expect(r.outcome).toMatchObject({ kind: 'failed', gone: null });
    }
    expect(listingRow(tmp.db, listingId)?.goneAt).toBeNull();
    expect(checkRow(tmp.db, listingId)).toMatchObject({ goneSince: null, goneReason: null });
    expect(blocks()).toEqual([]);
  });

  it('a redirect to another product page records it as moved, never as a gone read', async () => {
    const { listingId } = await sailListing();
    const requests: string[] = [];
    const answers: PageAnswer[] = ['moved', 'moved', 'moved', 'moved'];
    for (const minutes of [30, 12 * 60, 12 * 60, 12 * 60]) {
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
    expect(blocks()).toEqual([]);
  });

  it('a wall between gone reads neither counts nor resets', async () => {
    const { listingId } = await sailListing();
    const requests: string[] = [];
    const answers: PageAnswer[] = ['product_404', 'wall', 'collection', 'product_404'];
    const first = await sailRead(listingId, answers, requests);
    expect(first.outcome).toMatchObject({ gone: { reason: 'not_found', confirmed: false } });
    const walled = await sailRead(listingId, answers, requests, 40);
    expect(walled.outcome).toMatchObject({ gone: null });
    // Two gone reads 80 minutes apart: not confirmed.
    const second = await sailRead(listingId, answers, requests, 40);
    expect(second.outcome).toMatchObject({
      gone: { reason: 'redirected_listing', reads: 2, confirmed: false },
    });
    expect(listingRow(tmp.db, listingId)?.goneAt).toBeNull();
    // A third, a day after the first: confirmed.
    const third = await sailRead(listingId, answers, requests, 23 * 60);
    expect(third.outcome).toMatchObject({ gone: { reads: 3, confirmed: true } });
    expect(listingRow(tmp.db, listingId)?.goneAt).toBe(clock.iso());
  });

  it('a page that answers at its own URL (no price) starts the count again', async () => {
    // The review of PR 56: a 404, then twelve reads over three days where the page answered 200
    // at its own URL with no price, then another 404, was confirmed gone.
    const { listingId } = await sailListing();
    const requests: string[] = [];
    const answers: PageAnswer[] = [
      'product_404',
      ...Array.from({ length: 12 }, (): PageAnswer => 'product_no_price'),
      'product_404',
    ];
    await sailRead(listingId, answers, requests);
    for (let i = 0; i < 12; i++) {
      const r = await sailRead(listingId, answers, requests, 6 * 60);
      expect(r.outcome).toMatchObject({ kind: 'failed', reason: 'no_structured_data', gone: null });
      expect(checkRow(tmp.db, listingId)).toMatchObject({ goneSince: null, goneReads: null });
    }
    const last = await sailRead(listingId, answers, requests, 6 * 60);
    expect(last.outcome).toMatchObject({
      gone: { kind: 'gone', reason: 'not_found', since: clock.iso(), reads: 1, confirmed: false },
    });
    expect(listingRow(tmp.db, listingId)?.goneAt).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
// When a product endpoint's 404 is evidence (the re-review of 63ae31f).

/** A store whose `/products/<handle>.js` answers an HTML 404 and whose product page redirects. */
function redirectingStore(
  to: string,
  requests: string[],
  apiFinal: (url: string) => string = (url) => url,
): Fetcher {
  const response = (status: number, finalUrl: string, text: string) => ({
    status,
    finalUrl,
    headers: { 'content-type': 'text/html; charset=utf-8' },
    setCookies: [],
    contentType: 'text/html; charset=utf-8',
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
          response: response(404, apiFinal(request.url), '<html><h1>Page not found</h1></html>'),
        };
      }
      return {
        ...base,
        outcome: { kind: 'ok', rung: 'http' },
        response: response(200, to, '<html><body><h1>Outdoors</h1></body></html>'),
      };
    },
  };
}

function storeWith(host: string, platform: StorePlatformSeen): number {
  return tmp.db.orm
    .insert(schema.store)
    .values({
      host,
      marketPrefix: '',
      ...platform,
      country: 'CA',
      baseCurrency: 'CAD',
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
}

/** One check through the real ladder against `fetcher`, `minutes` after the previous one. */
async function ladderRead(listingId: number, fetcher: Fetcher, minutes: number) {
  clock.advance(minutes * MIN);
  const {
    readListing: _scripted,
    endpointReaders: _none,
    ...real
  } = {
    ...depsOf(tmp, clock, script.read, logs),
    fetcher,
  };
  return checkListing(real, listingId, { force: true });
}

describe("a product endpoint's 404 corroborates a redirect only where the endpoint is known to answer", () => {
  it('a store of unknown platform: an HTML 404 from `.js` and a sold-out redirect home are never gone', async () => {
    // The re-review's sequence: a restock watch, `.js` probed because the platform is unknown.
    const storeId = storeWith('www.outdoors-example.com', {
      platform: 'unknown',
      platformEvidence: null,
    });
    const url = 'https://www.outdoors-example.com/products/tent-6';
    const listingId = insertListing(tmp.db, clock, { storeId, url });
    const watchId = insertWatch(tmp.db, clock, { restock: true });
    follow(tmp.db, watchId, listingId);
    const requests: string[] = [];
    const fetcher = redirectingStore('https://www.outdoors-example.com/', requests);
    for (const minutes of [30, 12 * 60, 12 * 60, 12 * 60]) {
      const r = await ladderRead(listingId, fetcher, minutes);
      expect(r.outcome).toMatchObject({
        kind: 'failed',
        gone: { kind: 'weak', reason: 'redirected_home' },
      });
    }
    expect(requests.filter((r) => r === `api ${url}.js`)).toHaveLength(4);
    expect(listingRow(tmp.db, listingId)?.goneAt).toBeNull();
    expect(checkRow(tmp.db, listingId)).toMatchObject({ goneSince: null, goneReads: null });
    expect(blocks()).toEqual([]);
  });

  it('a store recorded as Shopify without a working `.js` (headless, or markup only) is never confirmed', async () => {
    for (const [host, evidence] of [
      ['hydrogen.example.com', 'home_markup'],
      ['suggest.example.com', 'shopify_suggest'],
      ['bare.example.com', null],
      // A direct read of another site is not this store's.
      ['other.example.com', 'direct_read https://elsewhere.example.com'],
    ] as const) {
      const storeId = storeWith(host, { platform: 'shopify', platformEvidence: evidence });
      const url = `https://${host}/products/tent-6`;
      const listingId = insertListing(tmp.db, clock, { storeId, url });
      follow(tmp.db, insertWatch(tmp.db, clock, { restock: true }), listingId);
      const fetcher = redirectingStore(`https://${host}/collections/tents`, []);
      for (const minutes of [30, 12 * 60, 12 * 60, 12 * 60]) {
        const r = await ladderRead(listingId, fetcher, minutes);
        expect(r.outcome, host).toMatchObject({ gone: { kind: 'weak' } });
      }
      expect(listingRow(tmp.db, listingId)?.goneAt, host).toBeNull();
    }
  });

  it('a store recorded with `direct_read` but no dated read behind it: two listings, neither confirms', async () => {
    // The third review's sequence: the store went headless (or a bot wall answers 404), so every
    // `.js` 404s and every product page redirects to `/collections/all`.
    const storeId = storeWith('www.hydro.example', {
      platform: 'shopify',
      platformEvidence: 'direct_read https://www.hydro.example',
    });
    const ids = ['tent-4', 'tent-6'].map((h) => {
      const id = insertListing(tmp.db, clock, {
        storeId,
        url: `https://www.hydro.example/products/${h}`,
      });
      follow(tmp.db, insertWatch(tmp.db, clock, { restock: true }), id);
      return id;
    });
    const fetcher = redirectingStore('https://www.hydro.example/collections/all', []);
    for (const minutes of [30, 12 * 60, 12 * 60]) {
      for (const [i, id] of ids.entries()) {
        const r = await ladderRead(id, fetcher, i === 0 ? minutes : 0);
        expect(r.outcome).toMatchObject({ gone: { kind: 'weak' } });
      }
    }
    for (const id of ids) expect(listingRow(tmp.db, id)?.goneAt).toBeNull();
  });

  it('proof older than 14 days before the run is no proof: never confirmed', async () => {
    const storeId = storeWith('www.outdoors-example.com', {
      platform: 'unknown',
      platformEvidence: null,
    });
    const url = 'https://www.outdoors-example.com/products/tent-4';
    const listingId = insertListing(tmp.db, clock, { storeId, url });
    follow(tmp.db, insertWatch(tmp.db, clock), listingId);
    // Read through the platform endpoint once, then 15 days later its page redirects.
    clock.advance(MIN);
    script.push(url, { price: 30_000 });
    await checkListing(depsOf(tmp, clock, script.read, logs), listingId, { force: true });
    clock.advance(15 * DAY - 30 * MIN);
    const fetcher = redirectingStore('https://www.outdoors-example.com/collections/tents', []);
    for (const minutes of [30, 12 * 60, 12 * 60, 12 * 60]) {
      const r = await ladderRead(listingId, fetcher, minutes);
      expect(r.outcome).toMatchObject({ gone: { kind: 'weak' } });
    }
    expect(listingRow(tmp.db, listingId)?.goneAt).toBeNull();
  });

  it('fresh proof, but two listings of the store gone by redirect together: confirmation withheld', async () => {
    const storeId = storeWith('www.hydro.example', { platform: 'shopify', platformEvidence: null });
    await endpointAnswered(storeId, 'https://www.hydro.example/products/proof');
    const ids = ['tent-4', 'tent-6'].map((h) => {
      const id = insertListing(tmp.db, clock, {
        storeId,
        url: `https://www.hydro.example/products/${h}`,
      });
      follow(tmp.db, insertWatch(tmp.db, clock, { restock: true }), id);
      return id;
    });
    const fetcher = redirectingStore('https://www.hydro.example/collections/all', []);
    let last: Awaited<ReturnType<typeof ladderRead>> | undefined;
    for (const minutes of [30, 12 * 60, 12 * 60]) {
      for (const [i, id] of ids.entries()) {
        last = await ladderRead(id, fetcher, i === 0 ? minutes : 0);
        expect(last.outcome).toMatchObject({ gone: { kind: 'gone', confirmed: false } });
      }
    }
    expect(last?.outcome).toMatchObject({
      gone: { kind: 'gone', reads: 3, confirmed: false, withheld: 'store_wide' },
    });
    for (const id of ids) {
      expect(listingRow(tmp.db, id)?.goneAt).toBeNull();
      // Read on its normal (error back-off) schedule, not a week later.
      expect(Date.parse(checkRow(tmp.db, id)?.nextCheckAt as string)).toBeLessThan(clock.ms + DAY);
    }
    expect(blocks()).toEqual([]);
    expect(logs.filter((l) => l.event === 'gone_withheld').length).toBeGreaterThan(0);
  });

  it('the store-wide hold lifts when the endpoint answers for another product of the store', async () => {
    const storeId = storeWith('www.hydro.example', { platform: 'shopify', platformEvidence: null });
    await endpointAnswered(storeId, 'https://www.hydro.example/products/proof');
    const ids = ['tent-4', 'tent-6'].map((h) => {
      const id = insertListing(tmp.db, clock, {
        storeId,
        url: `https://www.hydro.example/products/${h}`,
      });
      follow(tmp.db, insertWatch(tmp.db, clock, { restock: true }), id);
      return id;
    });
    const [a, b] = ids as [number, number];
    const fetcher = redirectingStore('https://www.hydro.example/collections/all', []);
    await ladderRead(a, fetcher, 30);
    await ladderRead(b, fetcher, 0);
    await ladderRead(a, fetcher, 12 * 60);
    await ladderRead(b, fetcher, 0);
    const held = await ladderRead(a, fetcher, 12 * 60);
    expect(held.outcome).toMatchObject({ gone: { confirmed: false, withheld: 'store_wide' } });
    // A third listing of the store reads through `.js` during the window.
    await endpointAnswered(storeId, 'https://www.hydro.example/products/lamp');
    const confirmed = await ladderRead(a, fetcher, 60);
    expect(confirmed.outcome).toMatchObject({ gone: { confirmed: true, withheld: null } });
    expect(listingRow(tmp.db, a)?.goneAt).toBe(clock.iso());
  });

  it('an endpoint 404 from another market (a Markets redirect of `.js`) corroborates nothing', async () => {
    const storeId = tmp.db.orm
      .insert(schema.store)
      .values({
        host: 'shop.example.ca',
        marketPrefix: '/en-ca',
        platform: 'shopify',
        // A direct read once recorded: no evidence of its own (S§5.8 needs a dated read).
        platformEvidence: 'direct_read https://shop.example.ca',
        country: 'CA',
        baseCurrency: 'CAD',
        markets: null,
        shipsTo: null,
        searchRoute: null,
        readRoute: null,
        identifiersOffered: null,
        isShop: 'yes',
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
    await endpointAnswered(storeId, 'https://shop.example.ca/en-ca/products/proof');
    const url = 'https://shop.example.ca/en-ca/products/tent';
    const listingId = insertListing(tmp.db, clock, { storeId, url });
    follow(tmp.db, insertWatch(tmp.db, clock), listingId);
    const fetcher = redirectingStore(
      'https://shop.example.ca/en-us/collections/tents',
      [],
      (asked) => asked.replace('/en-ca/', '/en-us/'),
    );
    for (const minutes of [30, 12 * 60, 12 * 60, 12 * 60]) {
      const r = await ladderRead(listingId, fetcher, minutes);
      expect(r.outcome).toMatchObject({ gone: { kind: 'weak' } });
    }
    expect(listingRow(tmp.db, listingId)?.goneAt).toBeNull();
  });

  it('sail.ca as the directory has it today (platform unknown, no direct read) is never confirmed', async () => {
    const { listingId } = await sailListing({ platform: 'unknown', platformEvidence: null });
    const requests: string[] = [];
    const answers: PageAnswer[] = Array.from({ length: 4 }, () => 'collection');
    for (const minutes of [30, 12 * 60, 12 * 60, 12 * 60]) {
      const r = await sailRead(listingId, answers, requests, minutes);
      expect(r.outcome).toMatchObject({ gone: { kind: 'weak', reason: 'redirected_listing' } });
    }
    expect(listingRow(tmp.db, listingId)?.goneAt).toBeNull();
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

/** Three scripted 404 reads spanning exactly a day: the third confirms. Returns its time. */
async function confirm(listingId: number, url: string): Promise<string> {
  await read(listingId, url, { fail: 'not_found' });
  await read(listingId, url, { fail: 'not_found' }, 12 * 60);
  const r = await read(listingId, url, { fail: 'not_found' }, 12 * 60);
  expect(r.outcome).toMatchObject({ gone: { kind: 'gone', confirmed: true } });
  return clock.iso();
}

describe('confirmation', () => {
  it('an observed read between gone reads starts the count again', async () => {
    const { listingId, url } = watched();
    await read(listingId, url, { fail: 'not_found' });
    await read(listingId, url, { price: 10_000 });
    expect(checkRow(tmp.db, listingId)).toMatchObject({
      goneSince: null,
      goneReason: null,
      goneReads: null,
    });
    const again = await read(listingId, url, { fail: 'not_found' }, 45);
    const since = clock.iso();
    expect(again.outcome).toMatchObject({ gone: { confirmed: false, since, reads: 1 } });
    const later = await read(listingId, url, { fail: 'not_found' }, 12 * 60);
    expect(later.outcome).toMatchObject({ gone: { confirmed: false, since, reads: 2 } });
    expect(listingRow(tmp.db, listingId)?.goneAt).toBeNull();
    const confirmed = await read(listingId, url, { fail: 'not_found' }, 12 * 60);
    expect(confirmed.outcome).toMatchObject({ gone: { confirmed: true, since, reads: 3 } });
  });

  it('two gone reads more than a day apart do not confirm (a forward clock step); a third does', async () => {
    const { listingId, url } = watched();
    await read(listingId, url, { fail: 'not_found' });
    const second = await read(listingId, url, { fail: 'not_found' }, 25 * 60);
    expect(second.outcome).toMatchObject({ gone: { reads: 2, confirmed: false } });
    expect(listingRow(tmp.db, listingId)?.goneAt).toBeNull();
    const third = await read(listingId, url, { fail: 'not_found' }, 1);
    expect(third.outcome).toMatchObject({ gone: { reads: 3, confirmed: true } });
  });

  it('a default variant refused on a listing with prices (the page answered) starts the count again', async () => {
    const { listingId } = watched();
    const A: ReadVariants['seen'][number] = {
      key: 'sku:A',
      label: 'A',
      named: true,
      selector: { sku: 'A' },
    };
    const results: ListingReadResult[] = [
      { kind: 'read', read: readOf({ sticker: 10_000 }), methods: [], candidates: [] },
      {
        kind: 'failed',
        reason: 'fetch_failed',
        detail: 'scripted',
        fetch: { kind: 'not_found', rung: 'http' },
        methods: [],
        candidates: [],
      },
      {
        kind: 'read',
        read: readOf({ sticker: 10_000, variants: { byDefault: true, chosen: A, seen: [A] } }),
        methods: [],
        candidates: [],
      },
      {
        kind: 'failed',
        reason: 'fetch_failed',
        detail: 'scripted',
        fetch: { kind: 'not_found', rung: 'http' },
        methods: [],
        candidates: [],
      },
    ];
    const deps = depsOf(tmp, clock, async () => {
      const next = results.shift();
      if (next === undefined) throw new Error('no scripted read left');
      return next;
    });
    const at = async (minutes: number) => {
      clock.advance(minutes * MIN);
      return checkListing(deps, listingId, { force: true });
    };
    await at(30);
    expect((await at(30)).outcome).toMatchObject({ gone: { reads: 1 } });
    const refused = await at(12 * 60);
    expect(refused.outcome).toMatchObject({ kind: 'failed', reason: 'variant_not_found' });
    expect(checkRow(tmp.db, listingId)).toMatchObject({ goneSince: null, goneReads: null });
    const after = await at(13 * 60);
    expect(after.outcome).toMatchObject({ gone: { reads: 1, confirmed: false } });
    expect(listingRow(tmp.db, listingId)?.goneAt).toBeNull();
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
    await confirm(listingId, url);
    const blocked = blocks()
      .map((r) => r.watchId)
      .sort((a, b) => a - b);
    expect(blocked).toEqual([watchId, paused, candidateOf]);
    expect(watchRow(tmp.db, watchId)?.lookupState).toBe('queued');
    // A paused watch's lookup waits for it to resume; a candidate link is not looked for again.
    expect(watchRow(tmp.db, paused)?.lookupState).toBe('queued');
    expect(watchRow(tmp.db, candidateOf)?.lookupState).toBe('done');
    expect(watchRow(tmp.db, archived)?.lookupState).toBe('done');
  });

  it('a lookup already queued is left queued, and asked to run once more after its current run', async () => {
    const { listingId, watchId, url } = watched();
    const dueAt = new Date(clock.ms + 5 * DAY).toISOString();
    tmp.db.orm
      .update(schema.watch)
      .set({ lookupState: 'queued', lookupDueAt: dueAt })
      .where(eq(schema.watch.id, watchId))
      .run();
    const before = watchRow(tmp.db, watchId)?.lookupGeneration as number;
    await confirm(listingId, url);
    expect(listingRow(tmp.db, listingId)?.goneAt).not.toBeNull();
    expect(watchRow(tmp.db, watchId)).toMatchObject({
      lookupState: 'queued',
      lookupDueAt: dueAt,
      lookupGeneration: before + 1,
    });
  });

  it('the sweep reads a gone listing once a week; an observed read brings it back', async () => {
    const { listingId, watchId, url } = watched();
    for (let i = 0; i < 3; i++) await read(listingId, url, { price: 10_000 });
    expect(watchRow(tmp.db, watchId)?.referencePrice).toBe(10_000);
    const at = await confirm(listingId, url);
    expect(checkRow(tmp.db, listingId)?.nextCheckAt).toBe(iso(Date.parse(at) + 7 * DAY));
    expect(blocks()).toHaveLength(1);

    clock.advance(DAY);
    expect((await runSweep(depsOf(tmp, clock, script.read, logs))).checked).toBe(0);
    clock.advance(6 * DAY);
    script.push(url, { price: 9_000 });
    const counts = await runSweep(depsOf(tmp, clock, script.read, logs));
    expect(counts.checked).toBe(1);
    expect(listingRow(tmp.db, listingId)?.goneAt).toBeNull();
    expect(blocks()).toEqual([]);
    expect(checkRow(tmp.db, listingId)).toMatchObject({
      goneSince: null,
      goneReason: null,
      goneReads: null,
      nextCheckAt: iso(clock.ms + 30 * MIN),
    });
    // It counts toward the reference again.
    expect(watchRow(tmp.db, watchId)?.referencePrice).not.toBeNull();
    expect(logs.find((l) => l.event === 'listing_back')).toMatchObject({ listingId });
  });
});

describe("a gone listing and its watches' lookups at the weekly re-read", () => {
  it('queues the lookup again when it ended failed, or when the watch tracks nothing else live', async () => {
    const { listingId, watchId, url } = watched();
    const own = insertListing(tmp.db, clock, { storeId: insertStore(tmp.db) });
    follow(tmp.db, watchId, own);
    const other = insertWatch(tmp.db, clock);
    const live = insertListing(tmp.db, clock, { storeId: insertStore(tmp.db) });
    follow(tmp.db, other, listingId);
    follow(tmp.db, other, live);
    await confirm(listingId, url);
    const end = (id: number, state: 'failed' | 'done', error: string | null) =>
      tmp.db.orm
        .update(schema.watch)
        .set({ lookupState: state, lookupDueAt: null, lookupError: error })
        .where(eq(schema.watch.id, id))
        .run();
    // The replacement search failed for good (discovery answered 503 six times); the other
    // watch's ended done, and it still tracks a live listing.
    end(watchId, 'failed', 'search provider 503');
    end(other, 'done', null);
    clock.advance(7 * DAY);
    const again = await read(listingId, url, { fail: 'not_found' }, 0);
    expect(again.outcome).toMatchObject({
      kind: 'failed',
      gone: { kind: 'gone', confirmed: false },
      rediscoveryQueued: [watchId],
    });
    expect(watchRow(tmp.db, watchId)).toMatchObject({
      lookupState: 'queued',
      lookupDueAt: clock.iso(),
      lookupError: null,
    });
    expect(watchRow(tmp.db, other)?.lookupState).toBe('done');

    // Done, but with no listing left that is tracked and not gone: queued again too.
    end(watchId, 'done', null);
    tmp.db.orm
      .update(schema.watchListing)
      .set({ role: 'excluded', addedBy: 'user' })
      .where(eq(schema.watchListing.listingId, own))
      .run();
    clock.advance(7 * DAY);
    const third = await read(listingId, url, { fail: 'wall' }, 0);
    expect(third.outcome).toMatchObject({ rediscoveryQueued: [watchId] });
    expect(watchRow(tmp.db, watchId)?.lookupState).toBe('queued');
    expect(watchRow(tmp.db, other)?.lookupState).toBe('done');
  });

  it('queues the lookup when the gone page now redirects to another product page (moved)', async () => {
    const { listingId, watchId } = await sailListing();
    const live = insertListing(tmp.db, clock, { storeId: insertStore(tmp.db) });
    follow(tmp.db, watchId, live);
    const requests: string[] = [];
    const answers: PageAnswer[] = ['product_404', 'product_404', 'product_404', 'moved'];
    await sailRead(listingId, answers, requests);
    await sailRead(listingId, answers, requests, 12 * 60);
    await sailRead(listingId, answers, requests, 12 * 60);
    expect(listingRow(tmp.db, listingId)?.goneAt).not.toBeNull();
    tmp.db.orm
      .update(schema.watch)
      .set({ lookupState: 'done', lookupDueAt: null })
      .where(eq(schema.watch.id, watchId))
      .run();
    const moved = await sailRead(listingId, answers, requests, 7 * 24 * 60);
    expect(moved.outcome).toMatchObject({
      gone: { kind: 'moved', to: MOVED_TO },
      rediscoveryQueued: [watchId],
    });
    expect(checkRow(tmp.db, listingId)?.movedTo).toBe(MOVED_TO);
    expect(listingRow(tmp.db, listingId)?.goneAt).not.toBeNull();
    expect(watchRow(tmp.db, watchId)).toMatchObject({
      lookupState: 'queued',
      lookupDueAt: clock.iso(),
    });
  });

  it('queues a watch with two gone listings at most once a week', async () => {
    const { listingId: first, watchId, url: firstUrl } = watched();
    const second = insertListing(tmp.db, clock, { storeId: insertStore(tmp.db) });
    const secondUrl = listingRow(tmp.db, second)?.urlCanonical as string;
    follow(tmp.db, watchId, second);
    await confirm(first, firstUrl);
    await confirm(second, secondUrl);
    const done = () =>
      tmp.db.orm
        .update(schema.watch)
        .set({ lookupState: 'done', lookupDueAt: null })
        .where(eq(schema.watch.id, watchId))
        .run();
    done();
    // The first one's weekly re-read: no listing left that is not gone, so the lookup is queued.
    clock.advance(6 * DAY);
    const a = await read(first, firstUrl, { fail: 'not_found' }, 0);
    expect(a.outcome).toMatchObject({ rediscoveryQueued: [watchId] });
    done();
    // The second one's, a day later in the same week: not queued again for this reason.
    clock.advance(DAY);
    const b = await read(second, secondUrl, { fail: 'not_found' }, 0);
    expect(b.outcome).toMatchObject({ rediscoveryQueued: [] });
    expect(watchRow(tmp.db, watchId)?.lookupState).toBe('done');
  });

  it('a moved page the watch already follows queues nothing; a queued lookup is asked again', async () => {
    const { storeId, listingId, watchId } = await sailListing();
    const live = insertListing(tmp.db, clock, { storeId: insertStore(tmp.db) });
    follow(tmp.db, watchId, live);
    const requests: string[] = [];
    const answers: PageAnswer[] = ['product_404', 'product_404', 'product_404', 'moved', 'moved'];
    await sailRead(listingId, answers, requests);
    await sailRead(listingId, answers, requests, 12 * 60);
    await sailRead(listingId, answers, requests, 12 * 60);
    expect(listingRow(tmp.db, listingId)?.goneAt).not.toBeNull();
    // The lookup is still queued (not run yet) when the re-read finds the page moved.
    const before = watchRow(tmp.db, watchId)?.lookupGeneration ?? 0;
    const first = await sailRead(listingId, answers, requests, 7 * 24 * 60);
    expect(first.outcome).toMatchObject({ gone: { kind: 'moved' }, rediscoveryQueued: [] });
    expect(watchRow(tmp.db, watchId)).toMatchObject({
      lookupState: 'queued',
      lookupGeneration: before + 1,
    });
    // The lookup ran and linked the moved page; next week's re-read finds it moved again.
    const movedId = insertListing(tmp.db, clock, { storeId, url: MOVED_TO });
    follow(tmp.db, watchId, movedId);
    tmp.db.orm
      .update(schema.watch)
      .set({ lookupState: 'done', lookupDueAt: null })
      .where(eq(schema.watch.id, watchId))
      .run();
    const again = await sailRead(listingId, answers, requests, 7 * 24 * 60);
    expect(again.outcome).toMatchObject({ gone: { kind: 'moved' }, rediscoveryQueued: [] });
    expect(watchRow(tmp.db, watchId)?.lookupState).toBe('done');
  });

  it('a paused watch is not queued at the weekly re-read', async () => {
    const { listingId, watchId, url } = watched();
    await confirm(listingId, url);
    tmp.db.orm
      .update(schema.watch)
      .set({
        lookupState: 'failed',
        lookupDueAt: null,
        lookupError: 'search provider 503',
        pausedAt: clock.iso(),
      })
      .where(eq(schema.watch.id, watchId))
      .run();
    // Another watch keeps the listing read.
    const other = insertWatch(tmp.db, clock);
    follow(tmp.db, other, listingId);
    tmp.db.orm
      .update(schema.watch)
      .set({ lookupState: 'done' })
      .where(eq(schema.watch.id, other))
      .run();
    clock.advance(7 * DAY);
    const r = await read(listingId, url, { fail: 'not_found' }, 0);
    expect(r.outcome).toMatchObject({ kind: 'failed', rediscoveryQueued: [other] });
    expect(watchRow(tmp.db, watchId)?.lookupState).toBe('failed');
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

    await confirm(a, urlA);
    expect(listingRow(tmp.db, a)?.goneAt).not.toBeNull();
    // Recomputed at the confirmation, before B is read again.
    expect(watchRow(tmp.db, watchId)?.referencePrice).toBe(20_000);
    await read(b, urlB, { price: 20_000 });
    expect(watchRow(tmp.db, watchId)?.referencePrice).toBe(20_000);

    const events = eventsOf(tmp.db).length;
    const r = await read(a, urlA, { price: 1_000 });
    expect(r.outcome).toEqual({ kind: 'skipped', why: 'gone' });
    expect(eventsOf(tmp.db)).toHaveLength(events);
    // The step scripted for A is still there: the store was not asked.
    expect(script.steps.get(urlA)).toHaveLength(1);
  });

  it("a single listing's reference is cleared when it is confirmed gone", async () => {
    const { listingId, watchId, url } = watched();
    for (let i = 0; i < 3; i++) await read(listingId, url, { price: 10_000 });
    expect(watchRow(tmp.db, watchId)).toMatchObject({
      referencePrice: 10_000,
      referenceKind: 'median_verified',
    });
    await confirm(listingId, url);
    expect(watchRow(tmp.db, watchId)).toMatchObject({ referencePrice: null, referenceKind: null });
  });
});
