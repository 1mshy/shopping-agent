// What the watch page is given to show (S§5.12 Watches), found by the rendered check of 2026-12-01
// (lab/out/ui-check-20261201): a CAD listing whose newest read was in USD showed the USD figure as
// its "current" price; the history line was drawn in the other currency; gone reads not yet
// confirmed, and a confirmation withheld store-wide, were invisible; an unblock kept the failed
// reads that confirmed the page gone, so the next failed read queued a new search at once; a
// variant switch titled the new listing with its internal address and kept the old variant's
// reference. A real temporary SQLite file; reads are scripted; no network.
import { schema } from '@agentic-dasher/db';
import type {
  ListingHistory,
  WatchDetail,
  WatchListingView,
  WatchView,
} from '@agentic-dasher/shared';
import type { ListingReadResult } from '@agentic-dasher/sources';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkListing } from '../../src/sweep/index.ts';
import { createWatchRoutes, createWatchService } from '../../src/watches/index.ts';
import {
  CA,
  Clock,
  checkRow,
  depsOf,
  follow,
  insertListing,
  insertStore,
  insertWatch,
  listingRow,
  MIN,
  readOf,
  resultOf,
  type Scripted,
  TempDb,
  watchRow,
} from '../sweep/harness.ts';

const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

let tmp: TempDb;
let clock: Clock;
let app: ReturnType<typeof createWatchRoutes>;

beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
  const service = createWatchService({ db: tmp.db, now: clock.now, market: () => CA });
  app = createWatchRoutes({
    db: tmp.db,
    watches: service,
    refresh: () => ({ runId: 1, joined: false }),
    now: clock.now,
    marketCountry: () => 'CA',
  });
});
afterEach(() => tmp.dispose());

async function call(method: string, path: string, body?: unknown) {
  const res = await app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function detail(watchId: number): Promise<WatchDetail> {
  const r = await call('GET', `/watches/${watchId}`);
  expect(r.status).toBe(200);
  return r.json as unknown as WatchDetail;
}

async function listingView(watchId: number, listingId: number): Promise<WatchListingView> {
  const view = (await detail(watchId)).listings.find((l) => l.listingId === listingId);
  if (view === undefined) throw new Error(`listing ${listingId} is not on watch ${watchId}`);
  return view;
}

/** A watch following one CAD listing of a Shopify store. */
function watchedListing(options: { storeId?: number; url?: string } = {}) {
  const storeId = options.storeId ?? insertStore(tmp.db);
  const listingId = insertListing(tmp.db, clock, {
    storeId,
    currency: 'CAD',
    ...(options.url ? { url: options.url } : {}),
  });
  const watchId = insertWatch(tmp.db, clock);
  follow(tmp.db, watchId, listingId);
  return { storeId, listingId, watchId };
}

/** One check of the listing `minutes` later, answering `result`. */
async function readAfter(listingId: number, minutes: number, result: ListingReadResult) {
  clock.advance(minutes * MIN);
  return checkListing(
    depsOf(tmp, clock, async () => result),
    listingId,
    { force: true },
  );
}
const step = (s: Scripted) => resultOf(s);
const priced = (currency: 'CAD' | 'USD', sticker: number): ListingReadResult => {
  const read = readOf({ currency, sticker });
  return { kind: 'read', read, methods: [], candidates: read.candidates };
};

describe('a CAD listing whose newest read was in USD (H1)', () => {
  async function cadThenUsd() {
    const w = watchedListing();
    await readAfter(w.listingId, 5, priced('CAD', 11_995));
    const cadAt = clock.iso();
    await readAfter(w.listingId, 12 * 60, priced('CAD', 10_995));
    const lastCadAt = clock.iso();
    await readAfter(w.listingId, 12 * 60, priced('USD', 8_995));
    const usdAt = clock.iso();
    return { ...w, cadAt, lastCadAt, usdAt };
  }

  it("shows the listing's own last price as the older read it is, and the USD read beside it", async () => {
    const { watchId, listingId, lastCadAt, usdAt } = await cadThenUsd();
    const view = await listingView(watchId, listingId);
    expect(view.currency).toBe('CAD');
    // Its "current" price is never a figure in another currency: the CAD read stands, stale.
    expect(view.price).toMatchObject({
      effective: { amountMinor: 10_995, currency: 'CAD' },
      observedAt: lastCadAt,
    });
    expect(view.freshness).toBe('stale');
    expect(view.otherCurrencyRead).toMatchObject({
      effective: { amountMinor: 8_995, currency: 'USD' },
      sticker: { amountMinor: 8_995, currency: 'USD' },
      observedAt: usdAt,
    });
  });

  it('a later CAD read is current again, with nothing in another currency beside it', async () => {
    const { watchId, listingId } = await cadThenUsd();
    await readAfter(listingId, 60, priced('CAD', 11_495));
    const view = await listingView(watchId, listingId);
    expect(view.price?.effective).toEqual({ amountMinor: 11_495, currency: 'CAD' });
    expect(view.freshness).toBe('current');
    expect(view.otherCurrencyRead).toBeNull();
  });

  it("the history names the listing's currency, so the line is drawn in CAD", async () => {
    const { listingId } = await cadThenUsd();
    const r = await call('GET', `/listings/${listingId}/history`);
    const history = r.json as unknown as ListingHistory;
    expect(history.currency).toBe('CAD');
    expect(history.points.map((p) => p.currency)).toEqual(['CAD', 'CAD', 'USD']);
  });

  it('the verdict refusal carries a plain sentence naming both currencies', async () => {
    const { listingId } = await cadThenUsd();
    const r = await call('GET', `/listings/${listingId}`);
    const refusal = r.json.verdictRefusal as { code: string; message?: string };
    expect(refusal.code).toBe('mixed_currency');
    expect(refusal.message).toMatch(/USD/);
    expect(refusal.message).toMatch(/CAD/);
    expect(refusal.message).not.toMatch(/observation \d+/);
  });
});

// A database written by a newer build and then read by this one (P2-W3b added a cause): the code is
// handed on for the page to word, and nothing the server does depends on knowing it.
it('a failed read whose cause this build does not know is served, and ends with a good read', async () => {
  const { watchId, listingId } = watchedListing();
  await readAfter(listingId, 5, priced('CAD', 12_999));
  await readAfter(listingId, 60, step({ fail: 'no_price' }));
  const known = await listingView(watchId, listingId);
  tmp.db.orm
    .update(schema.listingCheck)
    .set({ lastError: 'brand_new_code' as never })
    .where(eq(schema.listingCheck.listingId, listingId))
    .run();
  expect(await listingView(watchId, listingId)).toEqual({ ...known, lastError: 'brand_new_code' });
  await readAfter(listingId, 60, step({ fail: 'no_price' }));
  expect(await listingView(watchId, listingId)).toMatchObject({
    consecutiveErrors: 2,
    lastError: 'no_price',
  });
  await readAfter(listingId, 60, priced('CAD', 12_999));
  expect(await listingView(watchId, listingId)).toMatchObject({
    consecutiveErrors: 0,
    lastError: null,
    freshness: 'current',
  });
});

describe('a gone listing shows its last stock as a past fact (H2)', () => {
  it('gives the date of the read that said in stock', async () => {
    const { watchId, listingId } = watchedListing();
    await readAfter(listingId, 5, priced('CAD', 12_999));
    const inStockAt = clock.iso();
    for (const minutes of [12 * 60, 12 * 60, 12 * 60]) {
      await readAfter(listingId, minutes, step({ fail: 'not_found' }));
    }
    const view = await listingView(watchId, listingId);
    expect(view.gone).not.toBeNull();
    expect(view).toMatchObject({
      availability: 'in',
      availabilityAt: inStockAt,
      lastObservedAt: inStockAt,
      goneRun: null,
    });
  });

  it('a listing never read has no observation date', async () => {
    const { watchId, listingId } = watchedListing();
    expect(await listingView(watchId, listingId)).toMatchObject({
      availability: 'unknown',
      availabilityAt: null,
      lastObservedAt: null,
      otherCurrencyRead: null,
      goneRun: null,
    });
  });
});

describe('gone reads before confirmation (M2; review of PR 59, item 4)', () => {
  it('two 404 reads twelve hours apart: the run shows its reads and its start, not confirmed', async () => {
    const { watchId, listingId } = watchedListing();
    await readAfter(listingId, 5, priced('CAD', 15_999));
    await readAfter(listingId, 60, step({ fail: 'not_found' }));
    const since = clock.iso();
    await readAfter(listingId, 12 * 60, step({ fail: 'not_found' }));
    const view = await listingView(watchId, listingId);
    expect(view.gone).toBeNull();
    expect(view.goneRun).toEqual({ reason: 'not_found', since, reads: 2, storeWide: false });
    // A read that answers ends the run.
    await readAfter(listingId, 60, priced('CAD', 15_999));
    expect((await listingView(watchId, listingId)).goneRun).toBeNull();
  });

  it('says other pages of the store look gone at once now, whatever the run’s length', async () => {
    const storeId = insertStore(tmp.db, { host: 'www.hydro.example', platform: 'shopify' });
    const a = watchedListing({ storeId, url: 'https://www.hydro.example/products/tent-4' });
    const b = watchedListing({ storeId, url: 'https://www.hydro.example/products/tent-6' });
    // Two redirect reads each, half a day apart (sweep/gone.test.ts covers the reads themselves).
    // The view does not judge the confirmation rule again; it states the store's state now.
    const since = clock.iso();
    clock.advance(12 * HOUR);
    for (const id of [a.listingId, b.listingId]) {
      tmp.db.orm
        .update(schema.listingCheck)
        .set({
          lastReadAt: clock.iso(),
          firstErrorAt: since,
          lastError: 'no_price',
          goneSince: since,
          goneReason: 'redirected_listing',
          goneReads: 2,
        })
        .where(eq(schema.listingCheck.listingId, id))
        .run();
    }
    const view = await listingView(a.watchId, a.listingId);
    expect(view.gone).toBeNull();
    expect(view.goneRun).toEqual({
      reason: 'redirected_listing',
      since,
      reads: 2,
      storeWide: true,
    });
    // One page alone is not store-wide.
    tmp.db.orm
      .update(schema.listingCheck)
      .set({ goneSince: null, goneReason: null, goneReads: null })
      .where(eq(schema.listingCheck.listingId, b.listingId))
      .run();
    expect((await listingView(a.watchId, a.listingId)).goneRun?.storeWide).toBe(false);
  });
});

describe('unblock starts the listing afresh (M3; review of PR 59, item 5)', () => {
  it('a listing neither gone nor blocked keeps its failed reads: the call changes nothing and says so', async () => {
    const { watchId, listingId } = watchedListing();
    await readAfter(listingId, 5, priced('CAD', 12_999));
    await readAfter(listingId, 60, step({ fail: 'network_error' }));
    await readAfter(listingId, 60, step({ fail: 'network_error' }));
    const before = checkRow(tmp.db, listingId);
    const r = await call('POST', `/watches/${watchId}/listings/${listingId}/unblock`);
    expect(r.status).toBe(200);
    expect(r.json.changed).toBe(false);
    expect(r.json.listing).toMatchObject({ consecutiveErrors: 2, lastError: 'network_error' });
    expect(listingRow(tmp.db, listingId)?.consecutiveErrors).toBe(2);
    expect(checkRow(tmp.db, listingId)).toEqual(before);
  });

  it('the failed reads that confirmed it gone no longer count: one more failed read queues no search', async () => {
    const { watchId, listingId } = watchedListing();
    await readAfter(listingId, 5, priced('CAD', 12_999));
    for (const minutes of [12 * 60, 12 * 60, 12 * 60]) {
      await readAfter(listingId, minutes, step({ fail: 'not_found' }));
    }
    expect(listingRow(tmp.db, listingId)?.goneAt).toBe(clock.iso());
    // The search the confirmation queued has run.
    tmp.db.orm
      .update(schema.watch)
      .set({ lookupState: 'done', lookupDueAt: null })
      .where(eq(schema.watch.id, watchId))
      .run();
    clock.advance(2 * DAY);
    const r = await call('POST', `/watches/${watchId}/listings/${listingId}/unblock`);
    expect(r.status).toBe(200);
    expect(r.json.changed).toBe(true);
    expect(r.json.listing).toMatchObject({ consecutiveErrors: 0, lastError: null, gone: null });
    expect(listingRow(tmp.db, listingId)?.consecutiveErrors).toBe(0);
    expect(checkRow(tmp.db, listingId)).toMatchObject({ firstErrorAt: null, lastError: null });

    await readAfter(listingId, 5, step({ fail: 'network_error' }));
    expect(listingRow(tmp.db, listingId)?.consecutiveErrors).toBe(1);
    expect(watchRow(tmp.db, watchId)?.lookupState).toBe('done');
  });
});

describe('a variant switch (M4)', () => {
  const PAGE = 'https://www.print.example/products/a1-mini';
  const A1 = { key: 'sku:A1', label: 'A1 mini', named: true, selector: { sku: 'A1' } };
  const COMBO = {
    key: 'sku:COMBO',
    label: 'A1 mini Combo',
    named: true,
    selector: { sku: 'COMBO' },
  };

  it("titles the new listing with the product's title and recomputes the watch's reference", async () => {
    const created = await call('POST', '/watches', { input: PAGE });
    expect(created.status).toBe(201);
    const watchId = (created.json.watch as WatchView).id;
    const listingId = (await detail(watchId)).listings[0]?.listingId as number;
    // The old variant's own reads make the reference (review of PR 59, item 6: with no reads, the
    // reference would be cleared whether or not the old listing still counted).
    for (const [i, sticker] of [24_900, 24_900, 23_900].entries()) {
      const read = readOf({
        title: 'Bambu Lab A1 mini 3D Printer',
        sticker,
        variants: { byDefault: i === 0, chosen: A1, seen: [A1, COMBO] } as never,
      });
      await readAfter(listingId, 60, {
        kind: 'read',
        read,
        methods: [],
        candidates: read.candidates,
      });
    }
    expect((await detail(watchId)).watch.reference).toEqual({
      price: { amountMinor: 24_900, currency: 'CAD' },
      kind: 'median_verified',
    });

    const r = await call('POST', `/watches/${watchId}/listings/${listingId}/variant`, {
      key: 'sku:COMBO',
    });
    expect(r.status).toBe(200);
    const next = r.json.listing as WatchListingView;
    expect(next.title).toBe('Bambu Lab A1 mini 3D Printer');
    expect(next.variant?.label).toBe('A1 mini Combo');
    // The old variant's reads no longer make the reference; the new one has none yet.
    const after = await detail(watchId);
    expect(after.listings.find((l) => l.listingId === listingId)?.role).toBe('excluded');
    expect(after.watch.reference).toBeNull();
  });

  it('a listing whose stored title is its own address shows no title rather than the address', async () => {
    const { watchId, listingId } = watchedListing({ url: `${PAGE}#variant=sku%3ACOMBO` });
    tmp.db.orm
      .update(schema.listing)
      .set({ title: `${PAGE}#variant=sku%3ACOMBO` })
      .where(eq(schema.listing.id, listingId))
      .run();
    expect((await listingView(watchId, listingId)).title).toBe('');
  });
});

describe('a lookup error is a code, never stored text (review of PR 59, item 2)', () => {
  it('a store search that throws gives `discovery_failed`; its message goes to the log, not the view', async () => {
    const logs: Record<string, unknown>[] = [];
    const service = createWatchService({
      db: tmp.db,
      now: clock.now,
      market: () => CA,
      discover: async () => {
        throw new TypeError('fetch failed');
      },
      log: (record) => logs.push(record),
    });
    const routes = createWatchRoutes({
      db: tmp.db,
      watches: service,
      refresh: () => ({ runId: 1, joined: false }),
    });
    const res = await routes.request('/watches', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: 'Acme ZX100' }),
    });
    const watch = ((await res.json()) as { watch: WatchView }).watch;
    const view = (await detail(watch.id)).watch;
    expect(view.lookup).toMatchObject({ state: 'queued', error: 'discovery_failed' });
    expect(JSON.stringify(view)).not.toContain('fetch failed');
    expect(watchRow(tmp.db, watch.id)?.lookupError).toBe('discovery_failed');
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: 'lookup_failed',
        watchId: watch.id,
        error: 'TypeError: fetch failed',
      }),
    );
  });

  it('text stored before the codes is shown by its code, or as `lookup_failed`', async () => {
    const watchId = insertWatch(tmp.db, clock);
    const stored = async (text: string) => {
      tmp.db.orm
        .update(schema.watch)
        .set({ lookupState: 'failed', lookupError: text })
        .where(eq(schema.watch.id, watchId))
        .run();
      return (await detail(watchId)).watch.lookup?.error;
    };
    expect(
      await stored(
        'no discovery source is configured yet: a name is looked up once the store directory can search stores',
      ),
    ).toBe('no_discovery_source');
    expect(await stored('the market is not set')).toBe('market_not_set');
    expect(await stored('archived')).toBe('archived');
    expect(await stored('search provider 503')).toBe('lookup_failed');
    expect(await stored('Directory stores could not be read. Lookup will retry.')).toBe(
      'lookup_failed',
    );
  });
});
