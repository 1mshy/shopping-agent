// Fix round 3 of P2-6a2 (no rule changes): pins the edges of the origin rule that the third
// review's mutants showed loose. The gone rule's exception, both ways: a search's read through a
// store's product endpoint is proof that the endpoint answers (sweep/check.ts
// `endpointAnsweredSince` counts any origin), and only for that store (host and market prefix).
// The sweep's "has prices" check (pinning a default variant) counts the sweep's reads only, while
// a search's own counts every origin. On a listing no watch follows, a search adopts as before.
import { schema } from '@agentic-dasher/db';
import type { ListingReadResult, ReadVariants } from '@agentic-dasher/sources';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { saveRead } from '../../src/search/store.ts';
import { storeWideGone } from '../../src/sweep/check.ts';
import { checkListing, type SweepDeps } from '../../src/sweep/index.ts';
import {
  CA,
  Clock,
  follow,
  insertListing,
  insertStore,
  insertWatch,
  noNetwork,
  observationsOf,
  readOf,
  TempDb,
} from '../sweep/harness.ts';

const A1: ReadVariants['seen'][number] = {
  key: 'sku:A1',
  label: 'A1',
  named: true,
  selector: { sku: 'A1' },
};
const B2: ReadVariants['seen'][number] = {
  key: 'sku:B2',
  label: 'B2',
  named: true,
  selector: { sku: 'B2' },
};

let tmp: TempDb;
afterEach(() => tmp.dispose());

const listingOf = (id: number) =>
  tmp.db.orm.select().from(schema.listing).where(eq(schema.listing.id, id)).get();

describe("the gone rule's proof counts a search's endpoint read, for its own store only", () => {
  /** Two followed listings of s.example.ca; the other one has a redirect gone run from runStart. */
  function setUp() {
    tmp = new TempDb();
    const db = tmp.db;
    const clock = new Clock();
    const storeId = insertStore(db, { host: 's.example.ca', platform: 'shopify' });
    const l1 = insertListing(db, clock, {
      storeId,
      url: 'https://s.example.ca/products/one',
      currency: 'CAD',
    });
    const l2 = insertListing(db, clock, {
      storeId,
      url: 'https://s.example.ca/products/two',
      currency: 'CAD',
    });
    follow(db, insertWatch(db, clock), l1);
    follow(db, insertWatch(db, clock), l2);
    clock.advance(60 * 60_000);
    const runStart = clock.iso();
    db.orm
      .update(schema.listingCheck)
      .set({
        goneSince: runStart,
        goneReason: 'redirected_home',
        goneReads: 1,
        lastReadAt: runStart,
        lastError: 'not_found',
        firstErrorAt: runStart,
      })
      .where(eq(schema.listingCheck.listingId, l2))
      .run();
    const store = db.orm.select().from(schema.store).where(eq(schema.store.id, storeId)).get();
    if (store === undefined) throw new Error('no store');
    clock.advance(10 * 60_000);
    return { db, clock, store, l1, runStart };
  }

  it("a search's read through the store's product endpoint lifts the store-wide hold", () => {
    const { db, clock, store, l1, runStart } = setUp();
    expect(storeWideGone(db, store, l1, runStart)).toBe(true);
    const out = saveRead(db, 'https://s.example.ca/products/three', readOf(), clock.iso());
    expect(out.kind).toBe('saved');
    expect(
      db.orm
        .select()
        .from(schema.priceObservation)
        .all()
        .map((o) => o.origin),
    ).toEqual(['search']);
    expect(storeWideGone(db, store, l1, runStart)).toBe(false);
  });

  it('a read filed under another host, or another market prefix of the host, proves nothing', () => {
    const { db, clock, store, l1, runStart } = setUp();
    for (const url of [
      'https://other.example.ca/products/three',
      'https://s.example.ca/en-us/products/three',
    ]) {
      expect(saveRead(db, url, readOf(), clock.iso()).kind, url).toBe('saved');
    }
    expect(db.orm.select().from(schema.store).all()).toHaveLength(3);
    expect(storeWideGone(db, store, l1, runStart)).toBe(true);
  });
});

describe('a default variant, after a search read the listing', () => {
  const URL = 'https://p.example.ca/products/widget';

  it("the sweep's first read pins its default although a search's read is in the history", async () => {
    tmp = new TempDb();
    const db = tmp.db;
    const clock = new Clock();
    // The search reads the page with no default taken: an observation, no pin.
    const saved = saveRead(db, URL, readOf({ title: 'Widget' }), clock.iso());
    if (saved.kind !== 'saved') throw new Error('not saved');
    const listingId = saved.saved.listingId;
    expect(listingOf(listingId)?.variantPin ?? null).toBeNull();
    clock.advance(5 * 60_000);
    follow(db, insertWatch(db, clock), listingId);
    const read = readOf({
      title: 'Widget',
      variants: { byDefault: true, chosen: A1, seen: [A1, B2] },
    });
    const deps: SweepDeps = {
      db,
      fetcher: noNetwork,
      now: clock.now,
      market: () => CA,
      readListing: async (): Promise<ListingReadResult> => ({
        kind: 'read',
        read,
        methods: [],
        candidates: read.candidates,
      }),
      endpointReaders: [],
      logger: () => {},
    };
    clock.advance(60_000);
    const r = await checkListing(deps, listingId, { force: true });
    expect(r.outcome.kind).toBe('read');
    expect(listingOf(listingId)?.variantPin).toMatchObject({ by: 'default', key: 'sku:A1' });
    expect(observationsOf(db, listingId).map((o) => o.origin ?? null)).toEqual(['search', null]);
  });

  it("a search's default is pinned on the first read of a listing no watch follows", () => {
    tmp = new TempDb();
    const out = saveRead(
      tmp.db,
      URL,
      readOf({ title: 'Widget', variants: { byDefault: true, chosen: A1, seen: [A1, B2] } }),
      new Clock().iso(),
    );
    if (out.kind !== 'saved') throw new Error(`refused: ${JSON.stringify(out)}`);
    expect(listingOf(out.saved.listingId)?.variantPin).toMatchObject({
      by: 'default',
      key: 'sku:A1',
    });
  });

  it("a search's default is refused on a listing a search already read (its own history counts)", () => {
    tmp = new TempDb();
    const clock = new Clock();
    const first = saveRead(tmp.db, URL, readOf({ title: 'Widget' }), clock.iso());
    if (first.kind !== 'saved') throw new Error('not saved');
    clock.advance(60_000);
    const before = listingOf(first.saved.listingId);
    const second = saveRead(
      tmp.db,
      URL,
      readOf({ title: 'Widget', variants: { byDefault: true, chosen: B2, seen: [A1, B2] } }),
      clock.iso(),
    );
    expect(second).toEqual({ kind: 'refused', reason: 'variant_not_found' });
    expect(listingOf(first.saved.listingId)).toEqual(before);
    expect(observationsOf(tmp.db, first.saved.listingId)).toHaveLength(1);
  });
});

describe('on an existing listing no watch follows, a search adopts what is unknown, as before', () => {
  it('the title, when the listing holds its URL as its title', () => {
    tmp = new TempDb();
    const clock = new Clock();
    const URL = 'https://t.example.ca/products/widget';
    const first = saveRead(tmp.db, URL, readOf({ title: null }), clock.iso());
    if (first.kind !== 'saved') throw new Error('not saved');
    expect(listingOf(first.saved.listingId)?.title).toBe(URL);
    clock.advance(60_000);
    saveRead(tmp.db, URL, readOf({ title: 'Widget Pro' }), clock.iso());
    expect(listingOf(first.saved.listingId)?.title).toBe('Widget Pro');
  });

  it('the condition, when the listing holds it unknown', () => {
    tmp = new TempDb();
    const clock = new Clock();
    const URL = 'https://c.example.ca/products/widget';
    const first = saveRead(tmp.db, URL, readOf({ condition: 'unknown' }), clock.iso());
    if (first.kind !== 'saved') throw new Error('not saved');
    expect(listingOf(first.saved.listingId)?.condition).toBe('unknown');
    clock.advance(60_000);
    saveRead(tmp.db, URL, readOf({ condition: 'refurbished' }), clock.iso());
    expect(listingOf(first.saved.listingId)?.condition).toBe('refurbished');
  });
});
