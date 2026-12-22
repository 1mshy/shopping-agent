// Fix round 2 of P2-6a2, the orchestrator's rule for the alert path (it replaces round 1's): every
// observation says who made it (`price_observation.origin`, migration 0012: null for the sweep,
// `search` for a search run), and the watch path reads the sweep's alone (sweep/rows.ts
// `sweepObservation`). A search reads every candidate fresh, a followed listing included, and
// shows its own observation; on a listing a watch follows it writes that observation and nothing
// else. So a search never alerts, never confirms a drop, never makes a restock transition, and
// never moves a reference, a shown price or its freshness.
import { schema } from '@agentic-dasher/db';
import type { ReadVariants } from '@agentic-dasher/sources';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { lastAcceptedAlert } from '../../src/notify/gating.ts';
import { loadAlertRecords } from '../../src/notify/message.ts';
import { refreshReference } from '../../src/sweep/evaluate.ts';
import { CODE_ONLY_VERSIONS } from '../../src/sweep/identity.ts';
import { checkListing, listingState, type SweepDeps, watchState } from '../../src/sweep/index.ts';
import { createWatchRoutes, createWatchService } from '../../src/watches/index.ts';
import {
  CA,
  Clock,
  checkRow,
  eventsOf,
  follow,
  insertListing,
  insertStore,
  insertWatch,
  noNetwork,
  observationsOf,
  PROFILE,
  Script,
  type Scripted,
} from '../sweep/harness.ts';
import { hits, World } from './harness.ts';

const ENGINE = 'searxng:duckduckgo';
const URL_W = 'https://w.example.ca/products/widget-pro';
const MINUTE = 60_000;
const TARGET = { dropBasisPoints: null, targetPrice: { amountMinor: 9_000, currency: 'CAD' } };

describe('a search and the watch path (S§5.6 "Rules only", S§5.8)', () => {
  let w: World;
  afterEach(() => w.dispose());

  const script = new Script();
  const sweep = (): SweepDeps => ({
    db: w.db,
    fetcher: noNetwork,
    now: w.clock.now,
    market: () => CA,
    readListing: script.read,
    endpointReaders: [],
    logger: () => {},
  });
  /** One forced sweep check of the listing, 30 minutes after the last step. */
  async function check(listingId: number, step: Scripted) {
    w.clock.ms += 30 * MINUTE;
    script.steps.delete(URL_W);
    script.push(URL_W, step);
    return checkListing(sweep(), listingId, { force: true });
  }

  /** A person's search whose web hit is `url`, read at the shop as `read`. */
  async function search(url: string, read: Parameters<World['reads']['set']>[1][number]) {
    w.clock.ms += 5 * MINUTE;
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, url) } });
    w.reads.set(url, [read]);
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    return started.searchRunId;
  }
  const priced = (sticker: number) => ({ read: { title: 'Widget Pro', sticker } });

  /** A store and a listing at URL_W, followed by a watch with a 9,000 target. */
  function watched(
    options: { rules?: Record<string, unknown>; restock?: boolean; unknown?: boolean } = {},
  ) {
    w = new World();
    const clock = new Clock();
    clock.ms = w.clock.ms - 3 * 86_400_000;
    const storeId = insertStore(w.db, { host: 'w.example.ca' });
    const listingId = insertListing(w.db, clock, {
      storeId,
      url: URL_W,
      ...(options.unknown ? { currency: 'unknown', condition: 'unknown' } : { currency: 'CAD' }),
    });
    const watchId = insertWatch(w.db, clock, {
      rules: options.rules ?? TARGET,
      ...(options.restock ? { restock: true } : {}),
    });
    follow(w.db, watchId, listingId, 'user');
    return { storeId, listingId, watchId, clock };
  }

  const listingRow = (id: number) =>
    w.db.orm.select().from(schema.listing).where(eq(schema.listing.id, id)).get();
  const origins = () =>
    w.db.orm
      .select()
      .from(schema.priceObservation)
      .all()
      .map((o) => [o.sticker, o.origin ?? null]);

  it("the first review's sequence: no alert, and nothing of the sweep's state is touched", async () => {
    const { listingId } = watched();
    await check(listingId, { price: 10_000 });
    await check(listingId, { fail: 'network_error' });
    const checkBefore = checkRow(w.db, listingId);
    const listingBefore = listingRow(listingId);
    expect(checkBefore?.lastError).not.toBeNull();
    await search(URL_W, priced(8_500));
    // The search read the page (a request to the store), and wrote its observation as its own.
    expect(w.readCalls).toEqual([URL_W]);
    expect(origins()).toEqual([
      [10_000, null],
      [8_500, 'search'],
    ]);
    expect(checkRow(w.db, listingId)).toEqual(checkBefore);
    expect(listingRow(listingId)).toEqual(listingBefore);
    // The failed-read marker is still there when the sweep reads; nothing is resumed, no alert.
    const r = await check(listingId, { price: 10_000 });
    expect(r.resumed).toEqual([]);
    expect(eventsOf(w.db)).toEqual([]);
  });

  it('a search, then a watch of that result: the first check resumes nothing and alerts on nothing', async () => {
    w = new World();
    await search(URL_W, priced(8_500));
    const row = w.db.orm.select().from(schema.listing).get();
    if (row === undefined) throw new Error('no listing');
    expect(origins()).toEqual([[8_500, 'search']]);
    w.clock.ms += 5 * MINUTE;
    const clock = new Clock();
    clock.ms = w.clock.ms;
    const watchId = insertWatch(w.db, clock, { rules: TARGET });
    follow(w.db, watchId, row.id, 'user');
    const r = await check(row.id, { price: 10_000 });
    expect(r.resumed).toEqual([]);
    expect(eventsOf(w.db)).toEqual([]);
  });

  it('archive, search, restore, check: no alert', async () => {
    const { listingId, watchId } = watched();
    await check(listingId, { price: 10_000 });
    const at = new Date(w.clock.ms).toISOString();
    w.db.orm.update(schema.watch).set({ archivedAt: at }).where(eq(schema.watch.id, watchId)).run();
    await search(URL_W, priced(8_500));
    w.db.orm
      .update(schema.watch)
      .set({ archivedAt: null })
      .where(eq(schema.watch.id, watchId))
      .run();
    const r = await check(listingId, { price: 10_000 });
    expect(r.resumed).toEqual([]);
    expect(eventsOf(w.db)).toEqual([]);
  });

  it('a drop that needs a confirming read is not confirmed by a search observation', async () => {
    const { listingId } = watched({ rules: {} });
    for (let i = 0; i < 4; i++) await check(listingId, { price: 10_000 });
    const low = await check(listingId, { price: 9_500 });
    expect(low.outcome.kind === 'read' && low.outcome.evaluations[0]?.price?.silence).toBe(
      'awaiting_confirmation',
    );
    // The search reads the same low price, on the same read path and rung.
    await search(URL_W, priced(9_500));
    const r = await check(listingId, { price: 10_000 });
    expect(r.resumed).toEqual([]);
    expect(eventsOf(w.db)).toEqual([]);
  });

  it('a restock transition is not made by a search observation', async () => {
    const { listingId } = watched({ rules: {}, restock: true });
    await check(listingId, { price: 10_000 });
    await check(listingId, { price: null, availability: 'out' });
    await search(URL_W, priced(10_000));
    await check(listingId, { price: null, availability: 'out' });
    expect(eventsOf(w.db)).toEqual([]);
    // When the sweep itself reads it in stock, the transition is the sweep's: out, then this read.
    const back = await check(listingId, { price: 10_000 });
    const events = eventsOf(w.db);
    expect(events).toHaveLength(1);
    const backId = back.outcome.kind === 'read' ? back.outcome.observationId : -1;
    expect(events[0]).toMatchObject({ kind: 'restock', observationId: backId });
    const searchIds = w.db.orm
      .select()
      .from(schema.priceObservation)
      .all()
      .filter((o) => o.origin === 'search')
      .map((o) => o.id);
    const covered = w.db.orm.select().from(schema.restockCoverage).all();
    for (const c of covered) expect(searchIds).not.toContain(c.throughObservationId);
  });

  /** What the watch path shows of a listing: reference, state, the watch view, the history. */
  async function shown(listingId: number, watchId: number) {
    // The reference as the watch service recomputes it now, with no new sweep read.
    refreshReference(
      { db: w.db, now: w.clock.now, market: CA, versions: CODE_ONLY_VERSIONS, log: () => {} },
      watchId,
    );
    const service = createWatchService({
      db: w.db,
      now: w.clock.now,
      market: () => CA,
      discover: async () => [],
    });
    const routes = createWatchRoutes({
      db: w.db,
      watches: service,
      refresh: () => ({}) as never,
      now: w.clock.now,
    });
    const view = service.get(PROFILE, watchId).listings.find((l) => l.listingId === listingId);
    const json = async (path: string) => (await routes.request(path)).json();
    return {
      reference: w.db.orm.select().from(schema.watch).where(eq(schema.watch.id, watchId)).get()
        ?.referencePrice,
      state: listingState(w.db, listingId),
      watch: watchState(w.db, watchId),
      view: {
        price: view?.price,
        freshness: view?.freshness,
        availability: view?.availability,
        availabilityAt: view?.availabilityAt,
        lastObservedAt: view?.lastObservedAt,
        otherCurrencyRead: view?.otherCurrencyRead,
      },
      history: await json(`/listings/${listingId}/history`),
      detail: await json(`/listings/${listingId}`),
    };
  }

  it("a search observation after the sweep's reads changes nothing the watch shows", async () => {
    const run = async (withSearch: boolean) => {
      const { listingId, watchId } = watched({ rules: {} });
      await check(listingId, { price: 10_000 });
      await check(listingId, { price: 10_500 });
      // Out of stock, lower, and in another currency: every shown field would move.
      if (withSearch) {
        await search(URL_W, {
          read: { title: 'Widget Pro', sticker: 8_000, currency: 'USD', availability: 'out' },
        });
      } else w.clock.ms += 5 * MINUTE;
      return shown(listingId, watchId);
    };
    const without = await run(false);
    w.dispose();
    const withSearch = await run(true);
    expect(withSearch).toEqual(without);
    expect(without.view.freshness).toBe('current');
  });

  it("a search observation between the sweep's reads moves no reference and no history", async () => {
    const run = async (withSearch: boolean) => {
      const { listingId, watchId } = watched({ rules: {} });
      await check(listingId, { price: 10_000 });
      if (withSearch) {
        await search(URL_W, priced(6_000));
        await search(URL_W, priced(6_000));
      }
      for (let i = 0; i < 3; i++) await check(listingId, { price: 10_000 });
      const out = await shown(listingId, watchId);
      const points = (out.history as { points: { effective: number; observedAt: string }[] })
        .points;
      return { reference: out.reference, prices: points.map((p) => p.effective) };
    };
    const withSearch = await run(true);
    w.dispose();
    const without = await run(false);
    expect(withSearch).toEqual(without);
    expect(without.reference).toBe(10_000);
  });

  for (const form of [
    'https://www.w.example.ca/products/widget-pro',
    'https://w.example.ca/products/widget-pro/',
    'http://w.example.ca/products/widget-pro',
    'https://w.example.ca/products/Widget-Pro',
    'https://w.example.ca/products/widget-pro?variant=1',
    'https://w.example.ca/collections/all/products/widget-pro',
    'https://w.example.ca/products/widget-pro?_pos=1&_sid=a&_ss=r',
  ]) {
    it(`a web hit at ${form} writes the search's rows only, which no watch-path reader sees`, async () => {
      const { listingId } = watched();
      await search(form, priced(8_500));
      const all = w.db.orm.select().from(schema.priceObservation).all();
      expect(all.length).toBeGreaterThan(0);
      for (const o of all) expect(o.origin).toBe('search');
      for (const l of w.db.orm.select().from(schema.listing).all()) {
        expect(listingState(w.db, l.id)?.shown, l.urlCanonical).toEqual({ freshness: 'none' });
      }
      const r = await check(listingId, { price: 10_000 });
      expect(r.resumed).toEqual([]);
      expect(eventsOf(w.db)).toEqual([]);
    });
  }

  it('on a followed listing a search writes its observation and touches no listing or store column', async () => {
    const { listingId, storeId } = watched({ unknown: true });
    const listingBefore = listingRow(listingId);
    const storeBefore = w.db.orm
      .select()
      .from(schema.store)
      .where(eq(schema.store.id, storeId))
      .get();
    const seen: ReadVariants['seen'][number] = {
      key: 'sku:A1',
      label: 'A1',
      named: true,
      selector: { sku: 'A1' },
    };
    await search(URL_W, {
      read: {
        title: 'Widget Pro (a new title)',
        sticker: 8_500,
        currency: 'CAD',
        condition: 'new',
        variants: { byDefault: false, chosen: seen, seen: [seen] },
      },
    });
    expect(origins()).toEqual([[8_500, 'search']]);
    expect(listingRow(listingId)).toEqual(listingBefore);
    expect(w.db.orm.select().from(schema.store).where(eq(schema.store.id, storeId)).get()).toEqual(
      storeBefore,
    );
  });

  it('on a followed listing with no pin, a read that took a variant by default writes nothing', async () => {
    const { listingId } = watched();
    const listingBefore = listingRow(listingId);
    const a1: ReadVariants['seen'][number] = {
      key: 'sku:A1',
      label: 'A1 mini',
      named: true,
      selector: { sku: 'A1' },
    };
    const id = await search(URL_W, {
      read: {
        title: 'Widget Pro',
        sticker: 8_500,
        variants: { byDefault: true, chosen: a1, seen: [a1] },
      },
    });
    expect(w.readCalls).toEqual([URL_W]);
    expect(origins()).toEqual([]);
    expect(listingRow(listingId)).toEqual(listingBefore);
    expect(w.coverage(id).find((s) => s.host === 'w.example.ca')).toMatchObject({
      verified: 0,
      foundUnverified: 1,
    });
  });

  it("a search's priced read in the listing's currency is not the listing's latest for the reference", async () => {
    const run = async (withSearch: boolean) => {
      const { listingId, watchId } = watched({ rules: {} });
      for (let i = 0; i < 3; i++) await check(listingId, { price: 10_000 });
      if (withSearch) {
        await search(URL_W, {
          read: { title: 'Widget Pro', sticker: 8_000, currency: 'CAD', availability: 'out' },
        });
      } else w.clock.ms += 5 * MINUTE;
      const out = await shown(listingId, watchId);
      return { reference: out.reference, watch: out.watch };
    };
    const without = await run(false);
    w.dispose();
    const withSearch = await run(true);
    expect(withSearch).toEqual(without);
  });

  it('a paused watch follows; a watch archived does not', async () => {
    for (const state of ['paused', 'archived'] as const) {
      w = new World();
      const clock = new Clock();
      clock.ms = w.clock.ms - 86_400_000;
      const storeId = insertStore(w.db, { host: 'w.example.ca' });
      const listingId = insertListing(w.db, clock, { storeId, url: URL_W, currency: 'unknown' });
      follow(w.db, insertWatch(w.db, clock, { [state]: true }), listingId, 'user');
      await search(URL_W, priced(8_500));
      // Followed (paused): nothing adopted. Not followed (archived): written as before.
      expect(listingRow(listingId)?.currency, state).toBe(state === 'paused' ? 'unknown' : 'CAD');
      expect(origins(), state).toEqual([[8_500, 'search']]);
      w.dispose();
    }
    w = new World();
  });

  it('a listing no watch follows is written as before: adopted fields and its own observation', async () => {
    w = new World();
    const id = await search(URL_W, priced(8_500));
    const l = w.db.orm.select().from(schema.listing).get();
    expect(l).toMatchObject({ urlCanonical: URL_W, currency: 'CAD', title: 'Widget Pro' });
    expect(origins()).toEqual([[8_500, 'search']]);
    expect(w.coverage(id).find((s) => s.host === 'w.example.ca')).toMatchObject({ verified: 1 });
  });
});

describe('the watch path reads no search observation, whatever names it (fix round 2)', () => {
  let w: World;
  afterEach(() => w.dispose());
  const script = new Script();
  const sweep = (): SweepDeps => ({
    db: w.db,
    fetcher: noNetwork,
    now: w.clock.now,
    market: () => CA,
    readListing: script.read,
    endpointReaders: [],
    logger: () => {},
  });
  async function check(listingId: number, step: Scripted) {
    w.clock.ms += 30 * MINUTE;
    script.steps.delete(URL_W);
    script.push(URL_W, step);
    return checkListing(sweep(), listingId, { force: true });
  }
  async function search(read: Parameters<World['reads']['set']>[1][number]) {
    w.clock.ms += 5 * MINUTE;
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, URL_W) } });
    w.reads.set(URL_W, [read]);
    const started = w.build().start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
  }
  function watched(restock: boolean) {
    w = new World();
    const clock = new Clock();
    clock.ms = w.clock.ms - 3 * 86_400_000;
    const storeId = insertStore(w.db, { host: 'w.example.ca' });
    const listingId = insertListing(w.db, clock, { storeId, url: URL_W, currency: 'CAD' });
    const watchId = insertWatch(w.db, clock, { rules: {}, ...(restock ? { restock: true } : {}) });
    follow(w.db, watchId, listingId, 'user');
    return { listingId, watchId };
  }

  it("a search's out-of-stock read is no `out` of a restock transition", async () => {
    const { listingId } = watched(true);
    await check(listingId, { price: 10_000 });
    await search({ read: { title: 'Widget Pro', sticker: null, availability: 'out' } });
    await check(listingId, { price: 10_000 });
    expect(eventsOf(w.db)).toEqual([]);
  });

  it("a search's in-stock read is no `in` of a restock transition: its time is not the transition's", async () => {
    const { listingId, watchId } = watched(true);
    await check(listingId, { price: 10_000 });
    await check(listingId, { price: null, availability: 'out' });
    await search({ read: { title: 'Widget Pro', sticker: 10_000 } });
    // The restock rule is switched on after the search's read and before the sweep's.
    w.clock.ms += MINUTE;
    w.db.orm
      .update(schema.watch)
      .set({ restockEnabledAt: new Date(w.clock.ms).toISOString() })
      .where(eq(schema.watch.id, watchId))
      .run();
    const back = await check(listingId, { price: 10_000 });
    const events = eventsOf(w.db);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'restock',
      observationId: back.outcome.kind === 'read' ? back.outcome.observationId : -1,
    });
  });

  it('an event that named a search observation (made by hand) is read as naming nothing', async () => {
    const { listingId, watchId } = watched(false);
    await check(listingId, { price: 10_000 });
    await search({ read: { title: 'Widget Pro', sticker: 8_000 } });
    const searched = w.db.orm
      .select()
      .from(schema.priceObservation)
      .all()
      .find((o) => o.origin === 'search');
    if (searched === undefined) throw new Error('no search observation');
    const event = w.db.orm
      .insert(schema.notificationEvent)
      .values({
        profileId: PROFILE,
        key: `price_drop:watch:${watchId}:observation:${searched.id}`,
        kind: 'price_drop',
        createdAt: new Date(w.clock.ms).toISOString(),
        watchId,
        listingId,
        observationId: searched.id,
      })
      .returning()
      .get();
    const channel = w.db.orm
      .insert(schema.channel)
      .values({ profileId: PROFILE, type: 'in_app', config: {} })
      .returning()
      .get();
    w.db.orm
      .insert(schema.delivery)
      .values({
        profileId: PROFILE,
        eventId: event.id,
        channelId: channel.id,
        state: 'accepted',
        attempts: 1,
        outcome: 'accepted',
        acceptedAt: new Date(w.clock.ms).toISOString(),
      })
      .run();
    const service = createWatchService({
      db: w.db,
      now: w.clock.now,
      market: () => CA,
      discover: async () => [],
    });
    expect(service.get(PROFILE, watchId).watch.lastAlerts.price_drop?.price).toBeNull();
    expect(watchState(w.db, watchId)?.lastAlert.price_drop).toMatchObject({ price: null });
    expect(lastAcceptedAlert(w.db, { profileId: PROFILE, watchId, kind: 'price_drop' })).toBeNull();
    expect(() =>
      loadAlertRecords(w.db, { ...event, watchId } as Parameters<typeof loadAlertRecords>[1]),
    ).toThrow(/observation is missing/);
  });
});

describe("a search's price is no peer of the outlier rule (fix round 2)", () => {
  let w: World;
  afterEach(() => w.dispose());

  it("a target reached is judged against the other listings' sweep prices, not a search's", async () => {
    const urls = ['a', 'b', 'c'].map((h) => `https://${h}.example.ca/products/widget-pro`);
    const run = async (withSearch: boolean) => {
      w = new World();
      const clock = new Clock();
      clock.ms = w.clock.ms - 3 * 86_400_000;
      const watchId = insertWatch(w.db, clock, { rules: TARGET });
      const ids = urls.map((url) => {
        const storeId = insertStore(w.db, { host: new URL(url).hostname });
        const id = insertListing(w.db, clock, { storeId, url, currency: 'CAD' });
        follow(w.db, watchId, id, 'user');
        return id;
      });
      const script = new Script();
      const deps: SweepDeps = {
        db: w.db,
        fetcher: noNetwork,
        now: w.clock.now,
        market: () => CA,
        readListing: script.read,
        endpointReaders: [],
        logger: () => {},
      };
      for (let round = 0; round < 3; round++) {
        for (const [i, url] of urls.entries()) {
          w.clock.ms += 10 * MINUTE;
          script.push(url, { price: 10_000 });
          await checkListing(deps, ids[i] as number, { force: true });
        }
      }
      if (withSearch) {
        for (const url of urls.slice(1)) {
          w.clock.ms += MINUTE;
          w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, url) } });
          w.reads.set(url, [{ read: { title: 'Widget Pro', sticker: 40_000 } }]);
          const started = w.build().start({ input: 'Widget Pro', origin: 'user' });
          if (!started.ok) throw new Error('not started');
          await w.finish(started.searchRunId);
        }
      }
      w.clock.ms += 10 * MINUTE;
      script.push(urls[0] as string, { price: 8_900 });
      const r = await checkListing(deps, ids[0] as number, { force: true });
      const out = {
        events: eventsOf(w.db).map((e) => e.kind),
        silence: r.outcome.kind === 'read' ? r.outcome.evaluations[0]?.price?.silence : null,
      };
      w.dispose();
      return out;
    };
    const without = await run(false);
    const withSearch = await run(true);
    expect(withSearch).toEqual(without);
    w = new World();
  });
});
