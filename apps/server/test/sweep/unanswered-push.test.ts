// The sweep after an alert that was sent to its end without an answer (P2-S21b, S§5.11). It may have
// arrived, so its own price is not told again, or the endless alert would be back once a cooldown.
// The next real one must come: while the alert was pending for ever, as before, only a lower price did.
import { schema } from '@agentic-dasher/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkListing } from '../../src/sweep/index.ts';
import {
  Clock,
  depsOf,
  eventsOf,
  follow,
  insertListing,
  insertStore,
  insertWatch,
  listingRow,
  MIN,
  PROFILE,
  Script,
  TempDb,
} from './harness.ts';

let tmp: TempDb;
let clock: Clock;
let script: Script;
let push: number;
let listingId: number;
let url: string;

beforeEach(async () => {
  tmp = new TempDb();
  clock = new Clock();
  script = new Script();
  push = tmp.db.orm
    .insert(schema.channel)
    .values({
      ...{ profileId: PROFILE, type: 'ntfy', config: {}, secretEnc: null, name: 'phone' },
      ...{ createdAt: clock.iso(), disabledAt: null, removedAt: null },
    })
    .returning()
    .get().id;
  listingId = insertListing(tmp.db, clock, { storeId: insertStore(tmp.db) });
  follow(tmp.db, insertWatch(tmp.db, clock), listingId);
  url = listingRow(tmp.db, listingId)?.urlCanonical as string;
  // A baseline long enough that the reference is still the old price a day and a half later.
  await reads(120, 10_000);
  await reads(2, 9_000);
  expect(eventsOf(tmp.db)).toHaveLength(1);
});
afterEach(() => tmp.dispose());

/** One read each half hour. */
async function reads(n: number, price: number): Promise<number> {
  for (let i = 0; i < n; i++) {
    clock.advance(30 * MIN);
    script.push(url, { price });
    await checkListing(depsOf(tmp, clock, script.read), listingId, { force: true });
  }
  return eventsOf(tmp.db).length;
}

/** What the outbox leaves of the newest alert's push at its end. */
function end(reason: 'unanswered' | null): void {
  const newest = eventsOf(tmp.db).at(-1)?.id as number;
  const d = schema.delivery;
  tmp.db.orm
    .update(d)
    .set({
      ...{ state: 'failed', outcome: 'failed', attempts: 12, nextAttemptAt: null },
      ...{ unanswered: reason === null ? null : 12, endReason: reason },
    })
    .where(eq(d.eventId, newest))
    .run();
  expect(tmp.db.orm.select().from(d).where(eq(d.channelId, push)).all().at(-1)?.state).toBe(
    'failed',
  );
}

describe('after an alert that ended without an answer', () => {
  it('the same price is not told again, also when the cooldown is over', async () => {
    expect(await reads(46, 9_000)).toBe(1); // 23 h of tries
    end('unanswered');
    expect(await reads(10, 9_000)).toBe(1);
    // Where the push was refused it is: nothing can have arrived.
    end(null);
    expect(await reads(1, 9_000)).toBe(2);
  });

  it.each([8_500, 9_300])('another price is, at once (%s)', async (price) => {
    expect(await reads(46, 9_000)).toBe(1);
    end('unanswered');
    expect(await reads(2, price)).toBe(2);
  });

  it('within the cooldown only a lower price is, as after any alert', async () => {
    end('unanswered');
    expect(await reads(4, 9_300)).toBe(1);
    expect(await reads(2, 8_500)).toBe(2);
  });
});
