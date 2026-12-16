// Fix round 1 of P2-6a2, ruling 3: a search never reads or writes a listing that a watch follows
// (any role, a watch not archived: active or paused). The sweep stays its only writer, so the
// alert rules, which read a listing's history, decide on the sweep's reads alone. For a followed
// listing the search makes no request and no write: it shows the sweep's latest observation when
// it is priced and at most FOLLOWED_MAX_AGE_MS old, else the listing as found and not verified.
import { schema } from '@agentic-dasher/db';
import { foldStream } from '@agentic-dasher/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { FOLLOWED_MAX_AGE_MS } from '../../src/search/types.ts';
import { checkListing, type SweepDeps } from '../../src/sweep/index.ts';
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
  Script,
} from '../sweep/harness.ts';
import { hits, SEC, World } from './harness.ts';

const ENGINE = 'searxng:duckduckgo';
const URL_W = 'https://w.example.ca/products/widget-pro';
const HOUR = 3_600_000;

describe('a listing a watch follows (S§5.6 "Rules only", S§5.8)', () => {
  let w: World;
  afterEach(() => w.dispose());

  /** A store, a listing at URL_W, and a watch following it; the sweep's reads scripted. */
  function setUp(watch: { paused?: boolean; archived?: boolean } = {}) {
    w = new World();
    const clock = new Clock();
    clock.ms = w.clock.ms - 3 * 86_400_000;
    const storeId = insertStore(w.db, { host: 'w.example.ca' });
    const listingId = insertListing(w.db, clock, { storeId, url: URL_W, currency: 'CAD' });
    const watchId = insertWatch(w.db, clock, {
      rules: { dropBasisPoints: null, targetPrice: { amountMinor: 9_000, currency: 'CAD' } },
      ...watch,
    });
    follow(w.db, watchId, listingId, 'user');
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
    return { storeId, listingId, watchId, script, deps };
  }

  async function search(sticker = 8_500) {
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, URL_W) } });
    w.reads.set(URL_W, [{ read: { title: 'Widget Pro', sticker } }]);
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    const folded = foldStream(w.events(started.searchRunId));
    if (!folded.ok) throw new Error(folded.error);
    return { id: started.searchRunId, blocks: folded.blocks };
  }

  const listingRow = (id: number) =>
    w.db.orm.select().from(schema.listing).where(eq(schema.listing.id, id)).get();

  it("fires no alert from a search: the sweep's history is the sweep's alone", async () => {
    const { listingId, script, deps } = setUp();
    script.push(URL_W, { price: 10_000 }, { fail: 'network_error' }, { price: 10_000 });
    // The sweep reads 10,000, then a read fails (listing_check holds the failed-read marker).
    w.clock.ms -= 2 * HOUR;
    await checkListing(deps, listingId, { force: true });
    w.clock.ms += HOUR;
    await checkListing(deps, listingId, { force: true });
    w.clock.ms += HOUR;
    const checkBefore = checkRow(w.db, listingId);
    const listingBefore = listingRow(listingId);
    const observationsBefore = observationsOf(w.db, listingId).length;
    // A person's search names the page, whose read would say 8,500 (below the 9,000 target).
    await search(8_500);
    expect(w.readCalls).toEqual([]);
    expect(w.requests.filter((r) => r.url.includes('w.example.ca'))).toEqual([]);
    expect(observationsOf(w.db, listingId)).toHaveLength(observationsBefore);
    expect(checkRow(w.db, listingId)).toEqual(checkBefore);
    expect(listingRow(listingId)).toEqual(listingBefore);
    expect(listingRow(listingId)?.consecutiveErrors).toBe(listingBefore?.consecutiveErrors);
    // The watch's next check reads 10,000 again: nothing to alert on.
    w.clock.ms += 60_000;
    await checkListing(deps, listingId, { force: true });
    expect(eventsOf(w.db)).toEqual([]);
  });

  it('shows a fresh followed observation with its own id and time, asking the store nothing', async () => {
    const { listingId, script, deps } = setUp();
    script.push(URL_W, { price: 10_000 });
    w.clock.ms -= 10 * 60_000;
    await checkListing(deps, listingId, { force: true });
    w.clock.ms += 10 * 60_000;
    const sweepRead = observationsOf(w.db, listingId).at(-1);
    if (sweepRead === undefined) throw new Error('the sweep read nothing');
    const { id, blocks } = await search();
    expect(w.readCalls).toEqual([]);
    expect(observationsOf(w.db, listingId)).toHaveLength(1);
    const read = blocks.find((b) => b.type === 'store_read');
    expect(read).toMatchObject({
      state: 'priced',
      observationId: sweepRead.id,
      price: { amountMinor: 10_000, currency: 'CAD' },
    });
    const candidate = blocks.find((b) => b.type === 'candidate');
    expect(candidate).toMatchObject({
      listingId,
      observation: { id: sweepRead.id, observedAt: sweepRead.observedAt },
    });
    expect(blocks.some((b) => b.type === 'verdict' && b.listingId === listingId)).toBe(true);
    expect(JSON.stringify(w.run(id)?.result)).toContain(`"observationId":${sweepRead.id}`);
    const store = w.coverage(id).find((s) => s.host === 'w.example.ca');
    expect(store).toMatchObject({ attempted: true, completed: true, verified: 1 });
    expect(w.coverage(id).find((s) => s.engine === 'searxng-duckduckgo')).toMatchObject({
      verified: 1,
    });
  });

  it('shows a followed listing whose latest observation is older than the bound as not priced', async () => {
    const { listingId, script, deps } = setUp();
    script.push(URL_W, { price: 10_000 });
    w.clock.ms -= FOLLOWED_MAX_AGE_MS + 60_000;
    await checkListing(deps, listingId, { force: true });
    w.clock.ms += FOLLOWED_MAX_AGE_MS + 60_000;
    const { id, blocks } = await search();
    expect(FOLLOWED_MAX_AGE_MS).toBe(60 * 60_000);
    expect(w.readCalls).toEqual([]);
    expect(blocks.find((b) => b.type === 'store_read')).toMatchObject({
      state: 'no_price',
      observationId: null,
      price: null,
    });
    expect(blocks.filter((b) => b.type === 'candidate')).toEqual([]);
    expect(w.coverage(id).find((s) => s.host === 'w.example.ca')).toMatchObject({
      verified: 0,
      foundUnverified: 1,
    });
  });

  it('counts a paused watch as following', async () => {
    const { listingId } = setUp({ paused: true });
    await search();
    expect(w.readCalls).toEqual([]);
    expect(observationsOf(w.db, listingId)).toHaveLength(0);
  });

  it('reads and writes as before a listing only an archived watch linked', async () => {
    const { listingId } = setUp({ archived: true });
    const { blocks } = await search(8_500);
    expect(w.readCalls).toEqual([URL_W]);
    expect(observationsOf(w.db, listingId).map((o) => o.sticker)).toEqual([8_500]);
    expect(blocks.find((b) => b.type === 'store_read')).toMatchObject({ state: 'priced' });
  });

  it('reads and writes as before a listing no watch follows', async () => {
    w = new World();
    const { blocks } = await search(8_500);
    expect(w.readCalls).toEqual([URL_W]);
    const obs = w.db.orm.select().from(schema.priceObservation).all();
    expect(obs.map((o) => o.sticker)).toEqual([8_500]);
    expect(blocks.find((b) => b.type === 'store_read')).toMatchObject({ state: 'priced' });
  });

  it('drops a read in flight when a watch starts following its listing, and writes nothing', async () => {
    w = new World();
    // An earlier search read the page: the listing exists, followed by no watch.
    await search(9_900);
    // A second search, whose read is under way when a watch starts following the listing.
    const row = w.db.orm.select().from(schema.listing).get();
    if (row === undefined) throw new Error('no listing');
    const first = observationsOf(w.db, row.id);
    w.clock.ms += 5 * 60_000;
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, URL_W) } });
    w.reads.set(URL_W, [{ delayMs: 5 * SEC, read: { title: 'Widget Pro', sticker: 7_000 } }]);
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro' });
    if (!started.ok) throw new Error('not started');
    await w.advance(2 * SEC);
    expect(w.readCalls.filter((u) => u === URL_W)).toHaveLength(2);
    const clock = new Clock();
    clock.ms = w.clock.ms;
    const watchId = insertWatch(w.db, clock, {});
    follow(w.db, watchId, row.id, 'user');
    const listingBefore = listingRow(row.id);
    const storeBefore = w.db.orm.select().from(schema.store).all();
    await w.finish(started.searchRunId);
    expect(observationsOf(w.db, row.id)).toEqual(first);
    expect(listingRow(row.id)).toEqual(listingBefore);
    expect(w.db.orm.select().from(schema.store).all()).toEqual(storeBefore);
    // The entry falls back to the rule: the earlier observation, 5 minutes old and priced.
    const folded = foldStream(w.events(started.searchRunId));
    if (!folded.ok) throw new Error(folded.error);
    expect(folded.blocks.find((b) => b.type === 'store_read')).toMatchObject({
      state: 'priced',
      observationId: first[0]?.id,
      price: { amountMinor: 9_900, currency: 'CAD' },
    });
    expect(JSON.stringify(w.run(started.searchRunId)?.result)).not.toContain('7000');
  });
});
