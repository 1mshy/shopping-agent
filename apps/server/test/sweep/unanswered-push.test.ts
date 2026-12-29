// The sweep after an alert that was sent to its end without an answer (P2-S21b, S§5.11). It may have
// arrived, so its own price is not told again, or the endless alert would be back once a cooldown.
// The next real one must come: while the alert was pending for ever, as before, only a lower price did.
import { schema } from '@agentic-dasher/db';
import { and, eq } from 'drizzle-orm';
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

const alerts = () => eventsOf(tmp.db).filter((e) => e.kind === 'price_drop');

/** One read each half hour. */
async function reads(n: number, price: number): Promise<number> {
  for (let i = 0; i < n; i++) {
    clock.advance(30 * MIN);
    script.push(url, { price });
    await checkListing(depsOf(tmp, clock, script.read), listingId, { force: true });
  }
  return alerts().length;
}

/** What the outbox leaves of the newest alert's push at its end. */
function end(reason: 'unanswered' | null): void {
  const newest = alerts().at(-1)?.id as number;
  const d = schema.delivery;
  tmp.db.orm
    .update(d)
    .set({
      ...{ state: 'failed', outcome: 'failed', attempts: 12, nextAttemptAt: null },
      ...{ unanswered: reason === null ? null : 12, endReason: reason },
    })
    .where(and(eq(d.eventId, newest), eq(d.channelId, push)))
    .run();
  expect(tmp.db.orm.select().from(d).where(eq(d.channelId, push)).all().at(-1)?.state).toBe(
    'failed',
  );
}

/** Another message that a channel accepted at that time. */
function accepted(channelId: number, at: string): void {
  const { notificationEvent, delivery } = schema;
  const key = `system:${channelId}:${at}`;
  const event = { profileId: PROFILE, key, kind: 'system' as const, createdAt: at, text: 'x' };
  const eventId = tmp.db.orm.insert(notificationEvent).values(event).returning().get().id;
  tmp.db.orm
    .insert(delivery)
    .values({
      ...{ profileId: PROFILE, eventId, channelId, state: 'accepted', attempts: 1 },
      ...{ outcome: 'accepted', nextAttemptAt: null, acceptedAt: at },
    })
    .run();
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

  it('it is told once more when the channel has accepted another message since', async () => {
    await reads(46, 9_000);
    end('unanswered');
    // Neither an acceptance from before the alert nor one by another channel speaks for this one.
    accepted(push, new Date(Date.parse(alerts()[0]?.createdAt as string) - MIN).toISOString());
    const another = tmp.db.orm.select().from(schema.channel).all();
    accepted(another.find((c) => c.id !== push)?.id as number, clock.iso());
    expect(await reads(10, 9_000)).toBe(1);
    accepted(push, clock.iso());
    expect(await reads(1, 9_000)).toBe(2);
    // And not a third time while the channel says nothing.
    await reads(46, 9_000);
    end('unanswered');
    expect(await reads(4, 9_000)).toBe(2);
  });

  it.each([8_500, 9_300])('another price is, at once (%s)', async (price) => {
    expect(await reads(46, 9_000)).toBe(1);
    end('unanswered');
    expect(await reads(2, price)).toBe(2);
  });

  it('its own price waits for the end of the cooldown, also when the channel is well', async () => {
    end('unanswered');
    clock.advance(MIN);
    accepted(push, clock.iso());
    expect(await reads(22, 9_000)).toBe(1); // 11 h and more
    expect(await reads(3, 9_000)).toBe(2);
  });

  it('within the cooldown only a lower price is, as after any alert', async () => {
    end('unanswered');
    expect(await reads(4, 9_300)).toBe(1);
    expect(await reads(2, 8_500)).toBe(2);
  });
});
