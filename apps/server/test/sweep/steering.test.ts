// Currency steering through the sweep (S§5.2 "Currency steering", S§5.8 Intake; the owner's
// rulings of 2026-11-29, "proven billing only"). The real reader ladder behind checkListing, on
// scripted fetchers that keep cookies the way the real one does (packages/fetch: one shared jar per
// host, unless a request brings a session of its own). Two hand-written stores; every figure is
// invented:
// - a page store in canakit.com's shape (og tags, its own `SwitchCurrency.aspx?cid=` links, a `cid`
//   cookie that picks the currency). Its switch proves nothing about billing, so it is never asked
//   and its listings keep the store's own currency (review of PR 55, H1 and M1);
// - a Shopify store whose `.js` answers in the currency `?currency=` names, else the one its
//   `cart_currency` cookie holds, else USD, and states it in `cart_currency`. A listing is steered
//   to its own adopted currency, else the desired one, and no listing's read sees what another
//   listing's steering set (H2); a store that never takes the currency is not asked again for a
//   while (L2).
// And checkListing's own handling of an optional steering request (L1, L2), on scripted reads.
import { schema } from '@agentic-dasher/db';
import {
  CookieJars,
  type Fetcher,
  type FetcherRequest,
  type FetcherResult,
} from '@agentic-dasher/fetch';
import { shopifyReader } from '@agentic-dasher/sources';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ReadListingFn } from '../../src/sweep/check.ts';
import { checkListing, type SweepDeps } from '../../src/sweep/index.ts';
import type { SweepLogRecord } from '../../src/sweep/log.ts';
import {
  CA,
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
  readOf,
  storeRow,
  TempDb,
  watchRow,
} from './harness.ts';

let tmp: TempDb;
let clock: Clock;
let logs: SweepLogRecord[];

beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
  logs = [];
});
afterEach(() => tmp.dispose());

type Answer = FetcherResult['outcome'];

function answer(
  request: FetcherRequest,
  body: string,
  options: { finalUrl?: string; setCookies?: string[]; contentType?: string } = {},
): FetcherResult {
  const contentType = options.contentType ?? 'text/html; charset=utf-8';
  return {
    outcome: { kind: 'ok', rung: request.rung },
    response: {
      status: 200,
      finalUrl: options.finalUrl ?? request.url,
      headers: { 'content-type': contentType },
      setCookies: options.setCookies ?? [],
      contentType,
      body: new TextEncoder().encode(body),
      text: body,
    },
    robots: null,
    closedUntil: null,
  };
}

const refused = (outcome: Answer): FetcherResult => ({
  outcome,
  response: null,
  robots: null,
  closedUntil: null,
});

/** The jar a request's cookies come from and go to: its own session, else the host's shared one. */
function jarOf(request: FetcherRequest, shared: CookieJars) {
  const session = (request as { session?: CookieJars }).session ?? shared;
  return session.jar(new URL(request.url).hostname);
}

function watched(url: string, currency: 'USD' | 'unknown', storeId: number) {
  const listingId = insertListing(tmp.db, clock, { storeId, url, currency });
  const watchId = insertWatch(tmp.db, clock);
  follow(tmp.db, watchId, listingId);
  return { listingId, watchId };
}

async function sweep(deps: SweepDeps, listingId: number) {
  clock.advance(30 * MIN);
  return checkListing(deps, listingId, { force: true });
}

// --- The page store ------------------------------------------------------------------------------

const CANAKIT = 'https://www.canakit.com';
const PAGE = `${CANAKIT}/raspberry-pi-5-8gb.html`;
const SWITCH = '/Common/System/SwitchCurrency.aspx';

const html = (amount: string, currency: string | null) => `<!DOCTYPE html>
<html lang="en"><head>
<title>Raspberry Pi 5 8GB</title>
<link rel="alternate" hreflang="en-CA" href="${PAGE}" />
<meta property="og:title" content="Raspberry Pi 5 8GB" />
<meta property="og:type" content="product" />
<meta property="og:price:amount" content="${amount}" />
${currency === null ? '' : `<meta property="og:price:currency" content="${currency}" />`}
</head><body><ul>
<li><a href="${SWITCH}?cid=USD">United States</a></li>
<li><a href="${SWITCH}?cid=CAD">Canada</a></li>
</ul></body></html>`;

const USD_PAGE = html('175.00', 'USD');
/** The CAD page states no currency of its own: only the hreflang says Canada (review M1). */
const UNDECLARED_CAD_PAGE = html('$239.95', null);

/** The page store: its page is in the `cid` the request's jar holds (USD with none). */
function pageStore() {
  const shared = new CookieJars();
  const calls: FetcherRequest[] = [];
  const fetcher: Fetcher = {
    async get(request) {
      calls.push(request);
      const jar = jarOf(request, shared);
      const url = new URL(request.url);
      if (url.pathname === SWITCH) {
        jar.store([`cid=${url.searchParams.get('cid')}; path=/`], request.url, clock.now());
        return answer(request, '<html><body>home</body></html>', { finalUrl: `${CANAKIT}/` });
      }
      const cid = /(?:^|; )cid=([A-Z]{3})/.exec(jar.header(request.url, clock.now()) ?? '')?.[1];
      if (cid === undefined) jar.store(['cid=USD; path=/'], request.url, clock.now());
      return answer(request, cid === 'CAD' ? UNDECLARED_CAD_PAGE : USD_PAGE);
    },
  };
  return { fetcher, calls, shared };
}

function pageDeps(fetcher: Fetcher): SweepDeps {
  return {
    db: tmp.db,
    fetcher,
    now: clock.now,
    market: () => CA,
    endpointReaders: [],
    logger: (r) => logs.push(r),
  };
}

describe('the sweep and a page store’s own switch (proven billing only)', () => {
  it('a new listing reads once, keeps the store’s USD, and the switch is never asked', async () => {
    const storeId = insertStore(tmp.db, { host: 'www.canakit.com', platform: 'unknown' });
    const { listingId, watchId } = watched(PAGE, 'unknown', storeId);
    const store = pageStore();
    const r = await sweep(pageDeps(store.fetcher), listingId);
    expect(r.outcome.kind).toBe('read');
    expect(store.calls.map((c) => [c.url, c.rung, c.pageKind, c.budget !== undefined])).toEqual([
      [PAGE, 'http', 'product', true],
    ]);
    expect(observationsOf(tmp.db, listingId).map((o) => [o.currency, o.sticker])).toEqual([
      ['USD', 17_500],
    ]);
    expect(listingRow(tmp.db, listingId)?.currency).toBe('USD');
    expect(watchRow(tmp.db, watchId)?.currency).toBe('USD');
  });

  it('M1: two sweeps of a store whose CAD page would only be inferred from the locale both read USD', async () => {
    const storeId = insertStore(tmp.db, { host: 'www.canakit.com', platform: 'unknown' });
    const { listingId } = watched(PAGE, 'unknown', storeId);
    const store = pageStore();
    await sweep(pageDeps(store.fetcher), listingId);
    await sweep(pageDeps(store.fetcher), listingId);
    expect(observationsOf(tmp.db, listingId).map((o) => [o.currency, o.sticker])).toEqual([
      ['USD', 17_500],
      ['USD', 17_500],
    ]);
    expect(store.calls.filter((c) => c.url.includes(SWITCH))).toHaveLength(0);
    expect(store.shared.jar('www.canakit.com').header(PAGE, clock.now())).toBe('cid=USD');
  });
});

// --- The Shopify store ---------------------------------------------------------------------------

const SHOP = 'https://shop.example.com';
const PI5 = `${SHOP}/products/pi5`;
const PI4 = `${SHOP}/products/pi4`;
const PRICES: Record<string, number> = { USD: 17_500, CAD: 23_995, EUR: 16_000 };

interface ShopOptions {
  /** What `?currency=` answers instead of the steered product. */
  steeredAnswer?: Answer;
  /** The store ignores `?currency=` and keeps the visitor's currency. */
  ignoresParameter?: boolean;
  /** Products whose `.js?currency=` answers 404 (a product-specific answer). */
  steeredGone?: readonly string[];
  /** What the unsteered `.js` answers instead of the product. */
  jsAnswer?: Answer;
}

/**
 * The Shopify store: a `.js` is in the currency `?currency=` names, else the visitor's
 * `cart_currency` cookie, else USD; it states that currency in `cart_currency`. Its options can
 * change between sweeps.
 */
function shopifyStore(initial: ShopOptions = {}) {
  const options: ShopOptions = { ...initial };
  const shared = new CookieJars();
  const calls: FetcherRequest[] = [];
  const fetcher: Fetcher = {
    async get(request) {
      calls.push(request);
      const url = new URL(request.url);
      const asked = url.searchParams.get('currency');
      if (asked !== null && options.steeredAnswer !== undefined) {
        return refused(options.steeredAnswer);
      }
      if (asked !== null && options.steeredGone?.some((p) => url.pathname.includes(p))) {
        return refused({ kind: 'not_found', rung: request.rung });
      }
      if (asked === null && options.jsAnswer !== undefined && url.pathname.endsWith('.js')) {
        return refused(options.jsAnswer);
      }
      if (/\/products\/[^./]+$/.test(url.pathname)) {
        // The product page: always in the store's USD.
        const id = url.pathname.includes('pi5') ? 5 : 4;
        return answer(
          request,
          `<!DOCTYPE html><html><head><title>Pi ${id}</title><meta property="og:type" content="product"><meta property="og:title" content="Raspberry Pi ${id}"><meta property="og:price:amount" content="175.00"><meta property="og:price:currency" content="USD"></head><body></body></html>`,
        );
      }
      if (!url.pathname.endsWith('.js')) {
        return refused({ kind: 'not_found', rung: request.rung });
      }
      const jar = jarOf(request, shared);
      const held = /(?:^|; )cart_currency=([A-Z]{3})/.exec(
        jar.header(request.url, clock.now()) ?? '',
      )?.[1];
      const currency = (options.ignoresParameter ? null : asked) ?? held ?? 'USD';
      const setCookies = [`cart_currency=${currency}; path=/`];
      jar.store(setCookies, request.url, clock.now());
      const price = PRICES[currency] ?? 0;
      const id = url.pathname.includes('pi5') ? 5 : 4;
      const body = JSON.stringify({
        id,
        title: `Raspberry Pi ${id}`,
        variants: [{ id: id * 10, title: 'Default Title', price, available: true, sku: `PI${id}` }],
      });
      return answer(request, body, { setCookies, contentType: 'application/json; charset=utf-8' });
    },
  };
  return { fetcher, calls, shared, options };
}

function shopDeps(fetcher: Fetcher): SweepDeps {
  return { ...pageDeps(fetcher), endpointReaders: [shopifyReader] };
}

const cartCurrency = (jars: CookieJars) =>
  /cart_currency=([A-Z]{3})/.exec(jars.jar('shop.example.com').header(PI5, clock.now()) ?? '')?.[1];

const currencies = (listingId: number) =>
  observationsOf(tmp.db, listingId).map((o) => [o.currency, o.sticker]);

describe('the sweep and Shopify steering (review of PR 55, H2 and L2)', () => {
  it('H2: a listing that adopted USD keeps reading USD, however often another listing on the host is steered to CAD', async () => {
    const storeId = insertStore(tmp.db, { host: 'shop.example.com', platform: 'shopify' });
    const usd = watched(PI4, 'USD', storeId);
    const store = shopifyStore();
    const cad = watched(PI5, 'unknown', storeId);
    for (let i = 0; i < 2; i++) {
      await sweep(shopDeps(store.fetcher), cad.listingId);
      await sweep(shopDeps(store.fetcher), usd.listingId);
    }
    expect(currencies(cad.listingId)).toEqual([
      ['CAD', 23_995],
      ['CAD', 23_995],
    ]);
    expect(currencies(usd.listingId)).toEqual([
      ['USD', 17_500],
      ['USD', 17_500],
    ]);
    expect(listingRow(tmp.db, cad.listingId)?.currency).toBe('CAD');
    expect(listingRow(tmp.db, usd.listingId)?.currency).toBe('USD');
    expect(logs.filter((l) => l.event === 'currency_differs')).toHaveLength(0);
    // The host's shared session never holds what steering set.
    expect(cartCurrency(store.shared)).toBe('USD');
    expect(eventsOf(tmp.db)).toHaveLength(0);
    // The USD listing asked nothing more than its .js; the CAD one its .js, then ?currency=CAD.
    const usdCalls = store.calls.filter((c) => c.url.includes('pi4')).map((c) => c.url);
    expect(usdCalls).toEqual([`${PI4}.js`, `${PI4}.js`]);
  });

  it('L2: a store that never takes ?currency=CAD is not asked again for a new listing', async () => {
    const storeId = insertStore(tmp.db, { host: 'shop.example.com', platform: 'shopify' });
    const pi5 = watched(PI5, 'unknown', storeId);
    const store = shopifyStore({ ignoresParameter: true });
    await sweep(shopDeps(store.fetcher), pi5.listingId);
    const pi4 = watched(PI4, 'unknown', storeId);
    await sweep(shopDeps(store.fetcher), pi4.listingId);
    expect(store.calls.map((c) => c.url)).toEqual([
      `${PI5}.js`,
      `${PI5}.js?currency=CAD`,
      `${PI4}.js`,
    ]);
    expect(currencies(pi4.listingId)).toEqual([['USD', 17_500]]);
  });
});

describe('the sweep and a failed steer (re-review of PR 55, M-A and M-B)', () => {
  it('M-A: a CAD listing whose steer meets a 429 gets a failed read, never a USD observation', async () => {
    const storeId = insertStore(tmp.db, { host: 'shop.example.com', platform: 'shopify' });
    const { listingId } = watched(PI5, 'unknown', storeId);
    const store = shopifyStore();
    await sweep(shopDeps(store.fetcher), listingId);
    store.options.steeredAnswer = {
      kind: 'rate_limited',
      rung: 'api',
      retryAfterMs: 6 * 3_600_000,
    };
    const r2 = await sweep(shopDeps(store.fetcher), listingId);
    expect(r2.outcome.kind).toBe('failed');
    // The steer's wait holds the listing, an hour at most (S§5.1 Pacing; P2-S3), not the 6 h stated.
    expect(checkRow(tmp.db, listingId)?.nextCheckAt).toBe(
      new Date(clock.ms + 3_600_000).toISOString(),
    );
    // Within 24 h of the 429 steering is backed off (third review B2): a failed read, no request.
    store.options.steeredAnswer = undefined;
    const r3 = await sweep(shopDeps(store.fetcher), listingId);
    expect(r3.outcome.kind).toBe('failed');
    clock.advance(24 * 3_600_000);
    await sweep(shopDeps(store.fetcher), listingId);
    expect(currencies(listingId)).toEqual([
      ['CAD', 23_995],
      ['CAD', 23_995],
    ]);
    expect(logs.filter((l) => l.event === 'currency_differs')).toHaveLength(0);
  });

  it('M-B: a new listing whose first steer meets a 429 adopts nothing, then CAD', async () => {
    const storeId = insertStore(tmp.db, { host: 'shop.example.com', platform: 'shopify' });
    const { listingId } = watched(PI5, 'unknown', storeId);
    const store = shopifyStore({
      steeredAnswer: { kind: 'rate_limited', rung: 'api', retryAfterMs: null },
    });
    await sweep(shopDeps(store.fetcher), listingId);
    expect(listingRow(tmp.db, listingId)?.currency).toBe('unknown');
    expect(currencies(listingId)).toEqual([]);
    store.options.steeredAnswer = undefined;
    clock.advance(24 * 3_600_000);
    await sweep(shopDeps(store.fetcher), listingId);
    expect(listingRow(tmp.db, listingId)?.currency).toBe('CAD');
    expect(currencies(listingId)).toEqual([['CAD', 23_995]]);
  });

  it('M-B: a CAD listing is steered again as soon as the store honours CAD after ignoring it', async () => {
    const storeId = insertStore(tmp.db, { host: 'shop.example.com', platform: 'shopify' });
    const { listingId } = watched(PI5, 'unknown', storeId);
    const store = shopifyStore();
    await sweep(shopDeps(store.fetcher), listingId);
    store.options.ignoresParameter = true;
    for (let i = 0; i < 3; i++) await sweep(shopDeps(store.fetcher), listingId);
    store.options.ignoresParameter = false;
    await sweep(shopDeps(store.fetcher), listingId);
    // Sweeps 2-4: the store's own USD read stands (a definitive answer: currency_differs).
    expect(currencies(listingId)).toEqual([
      ['CAD', 23_995],
      ['USD', 17_500],
      ['USD', 17_500],
      ['USD', 17_500],
      ['CAD', 23_995],
    ]);
    expect(listingRow(tmp.db, listingId)?.currency).toBe('CAD');
  });

  it('M-B: one product’s 404 under ?currency= holds nothing: a new listing is steered to CAD', async () => {
    const storeId = insertStore(tmp.db, { host: 'shop.example.com', platform: 'shopify' });
    const pi5 = watched(PI5, 'unknown', storeId);
    const store = shopifyStore({ steeredGone: ['pi5'] });
    await sweep(shopDeps(store.fetcher), pi5.listingId);
    const pi4 = watched(PI4, 'unknown', storeId);
    await sweep(shopDeps(store.fetcher), pi4.listingId);
    expect(currencies(pi4.listingId)).toEqual([['CAD', 23_995]]);
    expect(listingRow(tmp.db, pi4.listingId)?.currency).toBe('CAD');
  });

  it('robots refusing ?currency= (under respect): the store’s currency is read and adopted, an adopted CAD listing gets it as a mismatch, and nothing is held', async () => {
    const storeId = insertStore(tmp.db, { host: 'shop.example.com', platform: 'shopify' });
    const cad = watched(PI4, 'unknown', storeId);
    const store = shopifyStore();
    await sweep(shopDeps(store.fetcher), cad.listingId);
    expect(listingRow(tmp.db, cad.listingId)?.currency).toBe('CAD');

    store.options.steeredAnswer = { kind: 'refused_by_policy', rung: 'api', reason: 'robots' };
    const fresh = watched(PI5, 'unknown', storeId);
    const r1 = await sweep(shopDeps(store.fetcher), fresh.listingId);
    const r2 = await sweep(shopDeps(store.fetcher), fresh.listingId);
    expect([r1.outcome.kind, r2.outcome.kind]).toEqual(['read', 'read']);
    expect(currencies(fresh.listingId)).toEqual([
      ['USD', 17_500],
      ['USD', 17_500],
    ]);
    expect(listingRow(tmp.db, fresh.listingId)?.currency).toBe('USD');
    const r3 = await sweep(shopDeps(store.fetcher), cad.listingId);
    expect(r3.outcome.kind).toBe('read');
    expect(currencies(cad.listingId)).toEqual([
      ['CAD', 23_995],
      ['USD', 17_500],
    ]);
    expect(logs.filter((l) => l.event === 'currency_differs')).toHaveLength(1);

    // Robots allows it again: nothing was held, so a new listing is steered on its next check.
    store.options.steeredAnswer = undefined;
    const later = watched(`${SHOP}/products/pi3`, 'unknown', storeId);
    await sweep(shopDeps(store.fetcher), later.listingId);
    expect(listingRow(tmp.db, later.listingId)?.currency).toBe('CAD');
  });

  it('S1 (M1): a CAD listing whose first .js meets a 429 or a closed host stores no USD from the page', async () => {
    const storeId = insertStore(tmp.db, { host: 'shop.example.com', platform: 'shopify' });
    const { listingId } = watched(PI5, 'unknown', storeId);
    const store = shopifyStore();
    await sweep(shopDeps(store.fetcher), listingId);
    for (const jsAnswer of [
      { kind: 'rate_limited', rung: 'api', retryAfterMs: null },
      { kind: 'refused_by_policy', rung: 'api', reason: 'host_limit' },
    ] as const) {
      store.options.jsAnswer = jsAnswer;
      const r = await sweep(shopDeps(store.fetcher), listingId);
      expect(r.outcome.kind).not.toBe('read');
    }
    expect(currencies(listingId)).toEqual([['CAD', 23_995]]);
  });

  it('S2 (M1): a new listing whose first .js meets a 429 adopts nothing', async () => {
    const storeId = insertStore(tmp.db, { host: 'shop.example.com', platform: 'shopify' });
    const { listingId } = watched(PI5, 'unknown', storeId);
    const store = shopifyStore({
      jsAnswer: { kind: 'rate_limited', rung: 'api', retryAfterMs: null },
    });
    const r = await sweep(shopDeps(store.fetcher), listingId);
    expect(r.outcome.kind).toBe('failed');
    expect(listingRow(tmp.db, listingId)?.currency).toBe('unknown');
    expect(currencies(listingId)).toEqual([]);
  });

  it('M1 narrowed: on a store of unknown platform with no Shopify evidence, a walled .js probe leaves the page’s USD read', async () => {
    const storeId = insertStore(tmp.db, { host: 'shop.example.com', platform: 'unknown' });
    const { listingId } = watched(PI5, 'unknown', storeId);
    const store = shopifyStore({
      jsAnswer: { kind: 'wall', rung: 'api', vendor: null, mode: 'challenge' },
    });
    const r = await sweep(shopDeps(store.fetcher), listingId);
    expect(r.outcome.kind).toBe('read');
    expect(currencies(listingId)).toEqual([['USD', 17_500]]);
    expect(listingRow(tmp.db, listingId)?.currency).toBe('USD');
  });

  it('S3 (M1, B2): a wall on the steer, then the host closed: no USD, and no second steering request within 24 h', async () => {
    const storeId = insertStore(tmp.db, { host: 'shop.example.com', platform: 'shopify' });
    const { listingId } = watched(PI5, 'unknown', storeId);
    const store = shopifyStore();
    await sweep(shopDeps(store.fetcher), listingId);
    store.options.steeredAnswer = { kind: 'wall', rung: 'api', vendor: null, mode: 'challenge' };
    for (let i = 0; i < 4; i++) {
      store.options.jsAnswer =
        i % 2 === 1 ? { kind: 'refused_by_policy', rung: 'api', reason: 'host_limit' } : undefined;
      const r = await sweep(shopDeps(store.fetcher), listingId);
      expect(r.outcome.kind).not.toBe('read');
    }
    expect(currencies(listingId)).toEqual([['CAD', 23_995]]);
    expect(store.calls.filter((c) => c.url.includes('currency=')).map((c) => c.url)).toEqual([
      `${PI5}.js?currency=CAD`,
      `${PI5}.js?currency=CAD`,
    ]);
  });

  // The fourth review of PR 55: a listing with no currency gives up steering only after 3 failed
  // checks AND 24 h since its give-up window began (here first seen: the helper leaves the link's
  // watch_listing.tracked_since null, so the sweep falls back to listing.first_seen_at); the
  // back-off is 6 h.
  const H = 3_600_000;
  /** One check an hour after the last (sweep() itself advances 30 min). */
  const hourly = async (deps: SweepDeps, listingId: number) => {
    clock.advance(30 * MIN);
    return sweep(deps, listingId);
  };

  it('B1: a new listing whose steer keeps failing (503) adopts the store’s USD only on the first check after 24 h', async () => {
    const storeId = insertStore(tmp.db, { host: 'shop.example.com', platform: 'shopify' });
    const { listingId } = watched(PI5, 'unknown', storeId);
    const store = shopifyStore({ steeredAnswer: { kind: 'server_error', rung: 'api' } });
    const kinds: string[] = [];
    for (let k = 0; k < 26 && !kinds.includes('read'); k++) {
      kinds.push((await hourly(shopDeps(store.fetcher), listingId)).outcome.kind);
    }
    // Checks at 1 h … 24 h after the window began (first seen here): the 24th is the first at 24 h.
    expect(kinds.indexOf('read')).toBe(23);
    expect(kinds.slice(0, 23).every((k) => k === 'failed')).toBe(true);
    expect(currencies(listingId)).toEqual([['USD', 17_500]]);
    expect(logs.filter((l) => l.event === 'currency_steering').at(-1)).toMatchObject({
      outcome: 'gave_up',
    });
  });

  it('L2: a permanent wall on ?currency= is asked at most once per 6 h, and the listing adopts USD on the first check after 24 h', async () => {
    const storeId = insertStore(tmp.db, { host: 'shop.example.com', platform: 'shopify' });
    const { listingId } = watched(PI5, 'unknown', storeId);
    const store = shopifyStore({
      steeredAnswer: { kind: 'wall', rung: 'api', vendor: null, mode: 'challenge' },
    });
    const start = clock.ms;
    const asked: number[] = [];
    const kinds: string[] = [];
    for (let k = 0; k < 26 && !kinds.includes('read'); k++) {
      const before = store.calls.length;
      kinds.push((await hourly(shopDeps(store.fetcher), listingId)).outcome.kind);
      if (store.calls.slice(before).some((c) => c.url.includes('currency='))) {
        asked.push((clock.ms - start) / H);
      }
    }
    expect(kinds.indexOf('read')).toBe(23);
    expect(asked).toEqual([1, 7, 13, 19]);
    expect(listingRow(tmp.db, listingId)?.currency).toBe('USD');
  });

  it('R1: one 429 on another listing’s steer never makes a new listing USD: it is steered to CAD once the back-off passes', async () => {
    const storeId = insertStore(tmp.db, { host: 'shop.example.com', platform: 'shopify' });
    const a = watched(PI4, 'unknown', storeId);
    const store = shopifyStore();
    await sweep(shopDeps(store.fetcher), a.listingId);
    store.options.steeredAnswer = { kind: 'rate_limited', rung: 'api', retryAfterMs: null };
    await sweep(shopDeps(store.fetcher), a.listingId);
    store.options.steeredAnswer = undefined;
    const b = watched(PI5, 'unknown', storeId);
    const kinds: string[] = [];
    for (let k = 0; k < 4; k++)
      kinds.push((await sweep(shopDeps(store.fetcher), b.listingId)).outcome.kind);
    expect(kinds).toEqual(['failed', 'failed', 'failed', 'failed']);
    clock.advance(5 * H);
    const r = await sweep(shopDeps(store.fetcher), b.listingId);
    expect(r.outcome.kind).toBe('read');
    expect(currencies(b.listingId)).toEqual([['CAD', 23_995]]);
    expect(listingRow(tmp.db, b.listingId)?.currency).toBe('CAD');
  });

  it('R2: after three transient 503s on the .js, the next check steers to CAD', async () => {
    const storeId = insertStore(tmp.db, { host: 'shop.example.com', platform: 'shopify' });
    const { listingId } = watched(PI5, 'unknown', storeId);
    const store = shopifyStore({ jsAnswer: { kind: 'server_error', rung: 'api' } });
    const kinds: string[] = [];
    for (let k = 0; k < 3; k++)
      kinds.push((await sweep(shopDeps(store.fetcher), listingId)).outcome.kind);
    store.options.jsAnswer = undefined;
    kinds.push((await sweep(shopDeps(store.fetcher), listingId)).outcome.kind);
    expect(kinds).toEqual(['failed', 'failed', 'failed', 'read']);
    expect(store.calls.some((c) => c.url === `${PI5}.js?currency=CAD`)).toBe(true);
    expect(currencies(listingId)).toEqual([['CAD', 23_995]]);
  });

  it('gone (PR 56): a steered .js 404 on every sweep is never gone evidence', async () => {
    const storeId = insertStore(tmp.db, { host: 'shop.example.com', platform: 'shopify' });
    const { listingId } = watched(PI5, 'unknown', storeId);
    const store = shopifyStore();
    await sweep(shopDeps(store.fetcher), listingId);
    store.options.steeredGone = ['pi5'];
    for (let i = 0; i < 4; i++) {
      clock.advance(2 * 24 * 3_600_000);
      const r = await sweep(shopDeps(store.fetcher), listingId);
      expect(r.outcome.kind).toBe('failed');
      if (r.outcome.kind === 'failed') expect(r.outcome.gone?.kind ?? null).not.toBe('gone');
    }
    expect(checkRow(tmp.db, listingId)).toMatchObject({ goneSince: null, goneReads: null });
    expect(listingRow(tmp.db, listingId)?.goneAt).toBeNull();
  });

  it('gone (PR 56): a read failed by steering whose product endpoint answered neither advances nor confirms a gone run', async () => {
    const storeId = insertStore(tmp.db, { host: 'shop.example.com', platform: 'shopify' });
    const { listingId } = watched(PI5, 'unknown', storeId);
    const store = shopifyStore();
    await sweep(shopDeps(store.fetcher), listingId);
    // A run of two 404 reads of the page, then the steer meets a wall (a failed read; back-off).
    tmp.db.orm
      .update(schema.listingCheck)
      .set({ goneSince: new Date(clock.ms).toISOString(), goneReason: 'not_found', goneReads: 2 })
      .where(eq(schema.listingCheck.listingId, listingId))
      .run();
    store.options.steeredAnswer = { kind: 'wall', rung: 'api', vendor: null, mode: 'challenge' };
    for (let i = 0; i < 2; i++) {
      clock.advance(3 * 24 * 3_600_000);
      const r = await sweep(shopDeps(store.fetcher), listingId);
      expect(r.outcome.kind).toBe('failed');
    }
    // The store's own product endpoint answered for the product: the run is over, not advanced.
    expect(checkRow(tmp.db, listingId)).toMatchObject({ goneSince: null, goneReads: null });
    expect(listingRow(tmp.db, listingId)?.goneAt).toBeNull();
  });

  it('L-B: a read’s steering is logged with its outcome and detail', async () => {
    const storeId = insertStore(tmp.db, { host: 'shop.example.com', platform: 'shopify' });
    const { listingId } = watched(PI5, 'unknown', storeId);
    const store = shopifyStore();
    await sweep(shopDeps(store.fetcher), listingId);
    const steering = logs.filter((l) => l.event === 'currency_steering');
    expect(steering).toHaveLength(1);
    expect(steering[0]).toMatchObject({
      level: 'info',
      listingId,
      outcome: 'steered',
      target: 'CAD',
      stated: 'USD',
      via: 'shopify_markets',
      detail: 'Shopify states CAD under ?currency=CAD',
    });
  });
});

// --- checkListing's handling of an optional steering request ----------------------------------

/** A fetcher answering by URL from a table; anything else is a 404. */
function table(routes: Record<string, (request: FetcherRequest) => FetcherResult>): Fetcher {
  return {
    async get(request) {
      const route = routes[request.url];
      return route ? route(request) : refused({ kind: 'not_found', rung: request.rung });
    },
  };
}

describe('checkListing and an optional steering request (review of PR 55, L1 and L2)', () => {
  it('L2: a 429 on an optional request does not delay the listing when the read stood', async () => {
    const storeId = insertStore(tmp.db, { host: 'shop.example.com' });
    const { listingId } = watched(PI5, 'unknown', storeId);
    const fetcher = table({
      [`${PI5}.js?currency=CAD`]: () =>
        refused({ kind: 'rate_limited', rung: 'api', retryAfterMs: 6 * 3600_000 }),
    });
    const read: ReadListingFn = async (_request, _readers, context) => {
      await context.get({ url: `${PI5}.js?currency=CAD`, rung: 'api', optional: true });
      return { kind: 'read', read: readOf(), methods: [], candidates: readOf().candidates };
    };
    const r = await sweep(depsOf(tmp, clock, read, logs, { fetcher }), listingId);
    expect(r.outcome.kind).toBe('read');
    expect(checkRow(tmp.db, listingId)?.nextCheckAt).toBe(
      new Date(clock.ms + 30 * MIN).toISOString(),
    );
  });

  it('L1: on a store with a market prefix, an optional request landing on / costs it no directory evidence', async () => {
    const storeId = insertStore(tmp.db, { host: 'www.canakit.com', platform: 'unknown' });
    tmp.db.orm
      .update(schema.store)
      .set({ marketPrefix: '/en-ca', isShop: 'unknown' })
      .where(eq(schema.store.id, storeId))
      .run();
    const url = `${CANAKIT}/en-ca/raspberry-pi-5-8gb.html`;
    const { listingId } = watched(url, 'unknown', storeId);
    const fetcher = table({
      [url]: (request) => answer(request, USD_PAGE),
      [`${CANAKIT}${SWITCH}?cid=CAD`]: (request) =>
        answer(request, '<html></html>', { finalUrl: `${CANAKIT}/` }),
    });
    const read: ReadListingFn = async (request, _readers, context) => {
      await context.get({ url: request.url, rung: 'http' });
      await context.get({ url: `${CANAKIT}${SWITCH}?cid=CAD`, rung: 'http', optional: true });
      const r = readOf({ method: 'opengraph', rung: 'http', currency: 'USD', sticker: 17_500 });
      return { kind: 'read', read: r, methods: [], candidates: r.candidates };
    };
    const r = await sweep(depsOf(tmp, clock, read, logs, { fetcher }), listingId);
    expect(r.outcome.kind).toBe('read');
    expect(storeRow(tmp.db, storeId)?.isShop).toBe('yes');
  });

  it('the read request carries the listing’s adopted currency (H2)', async () => {
    const storeId = insertStore(tmp.db, { host: 'shop.example.com' });
    const adopted = watched(PI5, 'USD', storeId);
    const fresh = watched(PI4, 'unknown', storeId);
    const seen: (string | undefined)[] = [];
    const read: ReadListingFn = async (request) => {
      seen.push(request.listingCurrency);
      return { kind: 'read', read: readOf({ currency: 'USD' }), methods: [], candidates: [] };
    };
    await sweep(depsOf(tmp, clock, read, logs), adopted.listingId);
    await sweep(depsOf(tmp, clock, read, logs), fresh.listingId);
    expect(seen).toEqual(['USD', 'unknown']);
  });
});
