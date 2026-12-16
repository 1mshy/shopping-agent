// Currency steering's give-up window runs from when a watch began tracking the listing (S§5.2
// "Currency steering", migration 0014 `watch_listing.tracked_since`), not from when a search first
// saw it: unit P2-F4, the follow-up of PR 74's review. Scripted reads capture the request the
// sweep builds; `steeringGivenUp` is the reader's own decision on it.
import { schema } from '@agentic-dasher/db';
import type { ReadRequest } from '@agentic-dasher/sources';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  STEER_GIVE_UP_AFTER,
  STEER_GIVE_UP_AFTER_MS,
  steeringGivenUp,
} from '../../../../packages/sources/src/read/steer.ts';
import { checkListing } from '../../src/sweep/index.ts';
import { listingById, listingSinceOf } from '../../src/sweep/rows.ts';
import {
  Clock,
  depsOf,
  follow,
  insertListing,
  insertStore,
  insertWatch,
  MIN,
  readOf,
  TempDb,
} from './harness.ts';

const H = 60 * MIN;

let tmp: TempDb;
let clock: Clock;

beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
});
afterEach(() => tmp.dispose());

/** Runs one check of the listing and returns the request the sweep handed the reader. */
async function requestOf(listingId: number): Promise<ReadRequest> {
  const seen: ReadRequest[] = [];
  await checkListing(
    depsOf(tmp, clock, async (request) => {
      seen.push(request);
      return {
        kind: 'failed',
        reason: 'no_price',
        detail: 'scripted',
        fetch: null,
        methods: [],
        candidates: [],
      };
    }),
    listingId,
    { force: true },
  );
  expect(seen).toHaveLength(1);
  return seen[0] as ReadRequest;
}

/** A listing a search wrote at the clock's now: no currency, no watch yet. */
function searchedListing(): number {
  return insertListing(tmp.db, clock, { storeId: insertStore(tmp.db), currency: 'unknown' });
}

function failing(listingId: number, n = STEER_GIVE_UP_AFTER): void {
  tmp.db.orm
    .update(schema.listing)
    .set({ consecutiveErrors: n })
    .where(eq(schema.listing.id, listingId))
    .run();
}

const since = (listingId: number) => {
  const l = listingById(tmp.db, listingId);
  if (l === undefined) throw new Error('no listing');
  return listingSinceOf(tmp.db, l);
};

describe('the steering window of a listing a search saw first', () => {
  it('A: runs from the link, not from first seen 48 h before', async () => {
    const listingId = searchedListing();
    clock.advance(48 * H);
    const linkedAt = clock.iso();
    follow(tmp.db, insertWatch(tmp.db, clock), listingId, 'user', linkedAt);
    failing(listingId);
    clock.advance(2 * H);
    const request = await requestOf(listingId);
    expect(request.failedChecks).toBeGreaterThanOrEqual(STEER_GIVE_UP_AFTER);
    expect(request.listingSince).toBe(Date.parse(linkedAt));
    expect(steeringGivenUp(request, clock.now())).toBe(false);

    // 24 h after the link, the failures still standing: given up.
    clock.ms = Date.parse(linkedAt) + STEER_GIVE_UP_AFTER_MS;
    const later = await requestOf(listingId);
    expect(later.listingSince).toBe(Date.parse(linkedAt));
    expect(steeringGivenUp(later, clock.now())).toBe(true);
  });

  it('C: the earliest link of an active watch; an archived watch’s link does not count', async () => {
    const listingId = searchedListing();
    const firstSeen = clock.now();
    clock.advance(10 * H);
    const t1 = clock.iso();
    const first = insertWatch(tmp.db, clock);
    follow(tmp.db, first, listingId, 'user', t1);
    clock.advance(5 * H);
    const t2 = clock.iso();
    const second = insertWatch(tmp.db, clock);
    follow(tmp.db, second, listingId, 'discovery', t2);
    // A paused watch is not active either; its earlier link does not count.
    const paused = insertWatch(tmp.db, clock, { paused: true });
    follow(tmp.db, paused, listingId, 'user', '2026-11-01T00:00:00.000Z');
    expect(since(listingId)).toBe(Date.parse(t1));
    expect((await requestOf(listingId)).listingSince).toBe(Date.parse(t1));

    const archive = (id: number) =>
      tmp.db.orm
        .update(schema.watch)
        .set({ archivedAt: clock.iso() })
        .where(eq(schema.watch.id, id))
        .run();
    archive(first);
    expect(since(listingId)).toBe(Date.parse(t2));
    expect((await requestOf(listingId)).listingSince).toBe(Date.parse(t2));

    // Both archived: the sweep does not follow it (as before 0014); asked, the helper falls back.
    archive(second);
    expect(since(listingId)).toBe(firstSeen);
  });

  it('C: a link that is not tracked does not count', () => {
    const listingId = searchedListing();
    const firstSeen = clock.now();
    clock.advance(H);
    const w = insertWatch(tmp.db, clock);
    tmp.db.orm
      .insert(schema.watchListing)
      .values({
        profileId: 1,
        watchId: w,
        listingId,
        role: 'candidate',
        addedBy: 'discovery',
        trackedSince: clock.iso(),
      })
      .run();
    expect(since(listingId)).toBe(firstSeen);
  });

  it('F: a tracked link with no time, or one that does not parse, falls back to first seen', async () => {
    const listingId = searchedListing();
    const firstSeen = clock.now();
    clock.advance(48 * H);
    const w = insertWatch(tmp.db, clock);
    follow(tmp.db, w, listingId, 'user', null);
    failing(listingId);
    const request = await requestOf(listingId);
    expect(request.listingSince).toBe(firstSeen);
    expect(Number.isFinite(request.listingSince)).toBe(true);

    // The column's CHECK refuses text that is not an instant; written past it by hand anyway.
    tmp.db.exec('PRAGMA ignore_check_constraints = ON');
    try {
      tmp.db.exec(
        `UPDATE watch_listing SET tracked_since = 'garbage' WHERE listing_id = ${listingId}`,
      );
    } finally {
      tmp.db.exec('PRAGMA ignore_check_constraints = OFF');
    }
    const garbage = await requestOf(listingId);
    expect(garbage.listingSince).toBe(firstSeen);
    expect(Number.isFinite(garbage.listingSince)).toBe(true);
  });

  it('G: on a listing its watch created, a sweep sequence is the same as before 0014', async () => {
    // Before 0014 a link had no time (null: the fallback to first seen, today's value); the watch
    // that creates its listing links it at the same instant.
    const run = async (trackedSince: (at: string) => string | null) => {
      tmp.dispose();
      tmp = new TempDb();
      clock = new Clock();
      const storeId = insertStore(tmp.db, { host: 'shop.example.ca' });
      const listingId = insertListing(tmp.db, clock, { storeId, currency: 'unknown' });
      follow(
        tmp.db,
        insertWatch(tmp.db, clock, { rules: { targetPrice: 9_000 } }),
        listingId,
        'user',
        trackedSince(clock.iso()),
      );
      const requests: ReadRequest[] = [];
      const script = [null, null, null, null, 10_000, 8_000];
      for (const step of script) {
        clock.advance(13 * H);
        await checkListing(
          depsOf(tmp, clock, async (request) => {
            requests.push(request);
            if (step === null)
              return {
                kind: 'failed',
                reason: 'no_price',
                detail: 'scripted',
                fetch: null,
                methods: [],
                candidates: [],
              };
            const read = readOf({ sticker: step });
            return { kind: 'read', read, methods: [], candidates: read.candidates };
          }),
          listingId,
          { force: true },
        );
      }
      return {
        requests: requests.map((r) => ({
          since: r.listingSince,
          given: steeringGivenUp(r, clock.now()),
        })),
        checks: tmp.db.orm.select().from(schema.listingCheck).all(),
        listings: tmp.db.orm.select().from(schema.listing).all(),
        observations: tmp.db.orm.select().from(schema.priceObservation).all(),
        events: tmp.db.orm.select().from(schema.notificationEvent).all(),
        deliveries: tmp.db.orm.select().from(schema.delivery).all(),
      };
    };
    const before = await run(() => null);
    const after = await run((at) => at);
    expect(before.observations.length).toBeGreaterThan(0);
    expect(after).toEqual(before);
  });

  it('F: never NaN, even when first seen does not parse either', () => {
    expect(listingSinceOf(tmp.db, { id: 999, firstSeenAt: 'garbage' })).toBeUndefined();
  });
});
