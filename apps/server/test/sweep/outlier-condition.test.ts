// P2-C3-f2: with which listings the alerts' outlier check compares a price (S§5.8 "Alert rules").
// A price needs its second read when it is odd among the goods that share the listing's adopted
// condition (the first one), or among those that share the condition it stated last. One other shop
// at 200.00 unless a test says otherwise; the target is 160.00 and there is no drop rule.
import { schema } from '@agentic-dasher/db';
import type { Condition } from '@agentic-dasher/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { saveRead } from '../../src/search/store.ts';
import { CODE_ONLY_VERSIONS } from '../../src/sweep/identity.ts';
import { checkListing, evaluateObservation } from '../../src/sweep/index.ts';
import {
  CA,
  Clock,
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
  TempDb,
} from './harness.ts';

const SILENT = 'unknown';
let tmp: TempDb;
let clock: Clock;
let watchId: number;
let own: number;
let other: number;

/** A shop's page the watch follows; unless said otherwise, no read has stated its condition yet. */
function shop(condition: 'new' | 'unknown' = 'unknown'): number {
  const id = insertListing(tmp.db, clock, { storeId: insertStore(tmp.db), condition });
  follow(tmp.db, watchId, id);
  return id;
}

beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
  watchId = insertWatch(tmp.db, clock, {
    rules: { dropBasisPoints: null, targetPrice: { amountMinor: 16_000, currency: 'CAD' } },
  });
  own = shop();
  other = shop();
});
afterEach(() => tmp.dispose());

type Read = readonly [Condition, number, ('CAD' | 'USD')?];

/** The sweep reads the page once for each, 30 minutes apart; what the price rule said of the last. */
async function sweep(id: number, ...reads: Read[]): Promise<string | null | undefined> {
  let said: string | null | undefined;
  for (const [condition, sticker, currency = 'CAD'] of reads) {
    clock.advance(30 * MIN);
    const read = readOf({ condition, sticker, currency });
    const result = { kind: 'read', read, methods: [], candidates: read.candidates } as const;
    const checked = await checkListing(
      depsOf(tmp, clock, async () => result),
      id,
      { force: true },
    );
    if (checked.outcome.kind !== 'read') throw new Error(checked.outcome.kind);
    const price = checked.outcome.evaluations[0]?.price;
    said = price?.fired ? 'ALERT' : price?.silence;
  }
  return said;
}
/** The prices the watch was alerted of, in order. */
const told = () =>
  eventsOf(tmp.db).map(
    (e) =>
      observationsOf(tmp.db, e.listingId as number).find((o) => o.id === e.observationId)
        ?.effective,
  );

describe('a condition that changed brings goods into the comparison', () => {
  it('own page refurbished, then new, as the other shop: one misread is held', async () => {
    await sweep(other, ['new', 20_000]);
    await sweep(own, ['refurbished', 20_000], ['new', 20_000]);
    expect(await sweep(own, ['new', 1_000])).toBe('outlier_unconfirmed');
    await sweep(own, ['new', 20_000]);
    expect(told()).toEqual([]);
  });

  it('the other shop refurbished, then new, as the own page: one misread is held', async () => {
    await sweep(other, ['refurbished', 20_000], ['new', 20_000]);
    await sweep(own, ['new', 20_000]);
    expect(await sweep(own, ['new', 1_000])).toBe('outlier_unconfirmed');
    await sweep(own, ['new', 20_000]);
    expect(told()).toEqual([]);
  });

  it('a read of the other shop that states nothing takes its condition from nobody', async () => {
    await sweep(other, ['refurbished', 20_000], ['new', 20_000], [SILENT, 20_000]);
    await sweep(own, ['new', 20_000]);
    expect(await sweep(own, ['new', 1_000])).toBe('outlier_unconfirmed');
  });

  it('nor does one of the own page, the misread itself among them', async () => {
    await sweep(other, ['new', 20_000]);
    await sweep(own, ['refurbished', 20_000], ['new', 20_000]);
    expect(await sweep(own, [SILENT, 1_000])).toBe('outlier_unconfirmed');
  });

  it('a page whose kept reads state none counts by its adopted condition, as one from before migration 0016', async () => {
    const old = shop('new');
    await sweep(old, [SILENT, 20_000]);
    await sweep(own, ['refurbished', 20_000], ['new', 20_000]);
    expect(await sweep(own, ['new', 1_000])).toBe('outlier_unconfirmed');
    await sweep(own, ['new', 20_000]);
    // And the other way round: the old page is the one judged.
    await sweep(other, ['refurbished', 20_000], ['new', 20_000]);
    expect(await sweep(old, [SILENT, 1_000])).toBe('outlier_unconfirmed');
  });

  it('a true drop is told, at its second read', async () => {
    await sweep(other, ['refurbished', 20_000], ['new', 20_000]);
    await sweep(own, ['new', 20_000]);
    expect(await sweep(own, ['new', 9_000])).toBe('outlier_unconfirmed');
    expect(await sweep(own, ['new', 9_000])).toBe('ALERT');
    expect(told()).toEqual([9_000]);
  });

  it('a true drop after a misread that was held is told', async () => {
    await sweep(other, ['refurbished', 20_000], ['new', 20_000]);
    await sweep(own, ['new', 20_000], ['new', 1_000], ['new', 20_000], ['new', 9_000]);
    // Before, the misread was told, and while that alert was on its way no price above it was.
    expect(await sweep(own, ['new', 9_000])).toBe('ALERT');
    expect(told()).toEqual([9_000]);
  });
});

describe('a condition that changed takes no goods out of the comparison', () => {
  it('the other shop new, then refurbished: one misread is held', async () => {
    await sweep(other, ['new', 20_000], ['refurbished', 20_000]);
    await sweep(own, ['new', 20_000]);
    expect(await sweep(own, ['new', 1_000])).toBe('outlier_unconfirmed');
    await sweep(own, ['new', 20_000]);
    expect(told()).toEqual([]);
  });

  it('own page new, then refurbished: one misread is held, a true price told at its second read', async () => {
    await sweep(other, ['new', 20_000]);
    await sweep(own, ['new', 20_000], ['refurbished', 20_000]);
    expect(await sweep(own, ['refurbished', 1_000])).toBe('outlier_unconfirmed');
    expect(await sweep(own, ['refurbished', 9_000])).toBe('outlier_unconfirmed');
    expect(await sweep(own, ['refurbished', 9_000])).toBe('ALERT');
  });
});

describe('the two comparisons are made apart', () => {
  it('odd among the adopted condition alone: held, though a shop that is new now makes it ordinary', async () => {
    const third = shop();
    await sweep(other, ['new', 40_000]);
    await sweep(third, ['refurbished', 17_000], ['new', 17_000]);
    await sweep(own, ['new', 40_000]);
    // Of 400.00 alone, 150.00 is under half; of 400.00 and 170.00 together (285.00) it is not.
    expect(await sweep(own, ['new', 15_000])).toBe('outlier_unconfirmed');
  });

  it('odd among the last stated alone: held, though all the shops together make it ordinary', async () => {
    const third = shop();
    await sweep(other, ['new', 20_000]);
    await sweep(third, ['refurbished', 17_000]);
    await sweep(own, ['refurbished', 20_000], ['new', 20_000]);
    // Of 200.00, 95.00 is under half; of 170.00 it is not, nor of the two together (185.00).
    expect(await sweep(own, ['new', 9_500])).toBe('outlier_unconfirmed');
  });

  it('odd among neither: told at once', async () => {
    await sweep(other, ['refurbished', 20_000], ['new', 20_000]);
    await sweep(own, ['new', 20_000]);
    expect(await sweep(own, ['new', 15_000])).toBe('ALERT');
  });
});

describe('what is not compared, as before', () => {
  it('a listing whose reads never stated a condition', async () => {
    await sweep(other, ['new', 20_000]);
    await sweep(own, [SILENT, 20_000]);
    expect(await sweep(own, [SILENT, 9_000])).toBe('ALERT');
  });

  it('two listings whose reads never stated one: that is no condition they share', async () => {
    await sweep(other, [SILENT, 20_000]);
    await sweep(own, [SILENT, 20_000]);
    expect(await sweep(own, [SILENT, 9_000])).toBe('ALERT');
  });

  it('goods whose last condition is another, and always was', async () => {
    await sweep(other, ['refurbished', 20_000]);
    await sweep(own, ['new', 20_000]);
    expect(await sweep(own, ['new', 9_000])).toBe('ALERT');
  });

  it('a shop whose page is gone, though it was new last', async () => {
    await sweep(other, ['refurbished', 20_000], ['new', 20_000]);
    await sweep(own, ['new', 20_000]);
    const { listing } = schema;
    tmp.db.orm.update(listing).set({ goneAt: clock.iso() }).where(eq(listing.id, other)).run();
    expect(await sweep(own, ['new', 9_000])).toBe('ALERT');
  });

  it('a price in another currency', async () => {
    await sweep(own, ['new', 20_000]);
    await sweep(other, ['refurbished', 20_000, 'USD'], ['new', 20_000, 'USD']);
    expect(await sweep(own, ['new', 9_000])).toBe('ALERT');
  });

  it("a condition that only a search's read stated, where the sweep has stated one", async () => {
    await sweep(other, ['refurbished', 20_000]);
    await sweep(own, ['new', 20_000]);
    clock.advance(MIN);
    const url = listingRow(tmp.db, other)?.urlCanonical as string;
    saveRead(tmp.db, url, readOf({ condition: 'new', sticker: 20_000 }), clock.iso());
    expect(await sweep(own, ['new', 9_000])).toBe('ALERT');
  });
});

it('the own condition is the one stated up to the read being judged, not after it', async () => {
  await sweep(other, ['new', 20_000]);
  await sweep(
    own,
    ['refurbished', 20_000],
    ['new', 20_000],
    ['new', 1_000],
    ['refurbished', 20_000],
  );
  const misread = observationsOf(tmp.db, own).find((o) => o.effective === 1_000);
  const judged = evaluateObservation(
    { db: tmp.db, now: clock.now, market: CA, versions: CODE_ONLY_VERSIONS, log: () => {} },
    { listingId: own, observationId: misread?.id as number, failedBeforeAt: null },
  );
  expect(judged[0]?.price?.silence).toBe('outlier_unconfirmed');
});

describe('known limits (S§5.8)', () => {
  it('a true drop that lasts for one read is not told, as where no condition ever changed', async () => {
    await sweep(other, ['refurbished', 20_000], ['new', 20_000]);
    await sweep(own, ['new', 20_000], ['new', 9_000], ['new', 20_000]);
    expect(told()).toEqual([]);
  });

  it('a misread that stays is told where the true alert before it was not', async () => {
    await sweep(other, ['refurbished', 20_000], ['new', 20_000]);
    // 90.00 was the price; 95.00 is a misread, made twice.
    await sweep(own, ['new', 20_000], ['new', 9_000], ['new', 20_000], ['new', 9_500]);
    expect(await sweep(own, ['new', 9_500])).toBe('ALERT');
    expect(told()).toEqual([9_500]);
  });

  it('prices read while the page said refurbished still count in the drop baseline of a new one', async () => {
    const drops = insertWatch(tmp.db, clock);
    const id = insertListing(tmp.db, clock, { storeId: insertStore(tmp.db), condition: 'unknown' });
    follow(tmp.db, drops, id);
    const was: Read = ['refurbished', 10_000];
    const is: Read = ['new', 20_000];
    await sweep(id, was, was, was, was, is, is, is);
    // 15% under what the new one cost, but not under the middle of all its reads.
    expect(await sweep(id, ['new', 17_000], ['new', 17_000])).toBe('below_threshold');
  });
});
