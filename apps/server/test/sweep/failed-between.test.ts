// A read that failed between two low reads (P2-S5): it says nothing of the price, so the later low
// read is confirmed against the good read before it when the two agree within 1%, for the drop rule
// and the outlier rule alike. A shop that refused every second check never had a drop told before.
import { randomBytes } from 'node:crypto';
import { schema } from '@agentic-dasher/db';
import type { ListingRead, ListingReadResult } from '@agentic-dasher/sources';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runOutboxPass } from '../../src/notify/index.ts';
import { createSecretBox } from '../../src/secrets/index.ts';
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
  observationsOf,
  readOf,
  resultOf,
  type Scripted,
  TempDb,
  watchRow,
} from './harness.ts';

/** Reasons of a page that was had, which the harness has no script for. */
const NO_FETCH = ['multiple_prices', 'too_much_work', 'variant_not_found'] as const;
type Step =
  | Scripted
  | { readonly fail: (typeof NO_FETCH)[number] }
  | { readonly usd: number }
  | { readonly says: ListingRead['condition']; readonly price: number };
interface Shop {
  readonly id: number;
  readonly url: string;
}

let tmp: TempDb;
let clock: Clock;

beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
});
afterEach(() => tmp.dispose());

const BASE = { price: 10_000 };
const LOW = { price: 9_000 };
const FAIL = { fail: 'rate_limited' } as const;
const GONE = { fail: 'not_found' } as const;
const DAY = 24 * 60;
const OUT = { price: null, availability: 'out' } as const;
const many = (step: Step, n: number): Step[] => Array.from({ length: n }, () => step);

function resultFor(step: Step): ListingReadResult {
  if ('usd' in step) {
    const r = resultOf({ price: step.usd });
    return r.kind === 'read' ? { ...r, read: { ...r.read, currency: 'USD' } } : r;
  }
  if ('says' in step) {
    const read = readOf({ sticker: step.price, condition: step.says });
    return { kind: 'read', read, methods: [], candidates: read.candidates };
  }
  const reason = 'fail' in step ? NO_FETCH.find((r) => r === step.fail) : undefined;
  if (reason !== undefined) {
    const r = resultOf({ fail: 'no_price' });
    return r.kind === 'failed' ? { ...r, reason } : r;
  }
  return resultOf(step as Scripted);
}

const depsFor = (step: Step) => depsOf(tmp, clock, async () => resultFor(step));

/** One check that ends in `step`, `gap` minutes after the last; why its price rule was silent. */
async function check(shop: Shop, step: Step, gap = 30) {
  clock.advance(gap * MIN);
  const { outcome } = await checkListing(depsFor(step), shop.id, { force: true });
  if (outcome.kind === 'read') return outcome.evaluations[0]?.price?.silence;
  expect(outcome.kind).toBe('failed');
  return 'failed';
}

async function checks(shop: Shop, ...steps: Step[]) {
  const out = [];
  for (const step of steps) out.push(await check(shop, step));
  return out;
}

/** A shop followed by `watchId`. */
function shopOf(watchId: number): Shop {
  const id = insertListing(tmp.db, clock, { storeId: insertStore(tmp.db) });
  follow(tmp.db, watchId, id);
  return { id, url: listingRow(tmp.db, id)?.urlCanonical as string };
}

const priceEvents = () => eventsOf(tmp.db).filter((e) => e.kind === 'price_drop');
const restocks = () => eventsOf(tmp.db).filter((e) => e.kind === 'restock');

describe('a drop at a shop where a check failed between the two low reads', () => {
  it.each([
    'rate_limited',
    'wall',
    'server_error',
    'network_error',
    'not_found',
    'empty',
    'refused_by_policy',
    'login_required',
    'payment_required',
    'no_price',
    'too_much_work',
    'variant_not_found',
    'multiple_prices',
  ] as const)('%s between: told once, resting on the second low read', async (fail) => {
    const shop = shopOf(insertWatch(tmp.db, clock));
    await checks(shop, ...many(BASE, 6), LOW, { fail });
    expect(eventsOf(tmp.db)).toHaveLength(0);
    await check(shop, LOW);
    expect(eventsOf(tmp.db)).toMatchObject([
      { kind: 'price_drop', observationId: observationsOf(tmp.db, shop.id).at(-1)?.id },
    ]);
  });

  it('every second check refused for 20 hours: told once, not again after the cooldown', async () => {
    const shop = shopOf(insertWatch(tmp.db, clock));
    // Enough reads at the old price that the low ones do not become the baseline.
    await checks(shop, ...many(BASE, 40));
    const silences = [];
    for (let i = 0; i < 20; i++) {
      silences.push(await check(shop, LOW));
      await runOutboxPass({
        db: tmp.db,
        secrets: createSecretBox(randomBytes(32)),
        now: clock.now,
        sleep: async () => {},
      });
      await check(shop, FAIL);
    }
    expect(priceEvents()).toHaveLength(1);
    expect(silences.slice(0, 3)).toEqual(['awaiting_confirmation', null, 'cooldown']);
    expect(silences.at(-1)).toBe('unchanged_price');
  });

  // The steps after six reads at 100.00, and the good read among them (the first is 1) whose alert
  // is told: 0 for none. Never more than one.
  it.each<[string, Step[], number]>([
    ['three failures in a row', [LOW, FAIL, FAIL, FAIL, LOW], 2],
    ['eight failures in a row', [LOW, ...many(FAIL, 8), LOW], 2],
    ['the high price between them', [LOW, FAIL, BASE, FAIL, LOW], 0],
    ['the high price between them, then low again', [LOW, FAIL, BASE, FAIL, LOW, FAIL, LOW], 4],
    ['out of stock between them', [LOW, FAIL, OUT, FAIL, LOW], 0],
    ['another currency between them', [LOW, FAIL, { usd: 9_000 }, FAIL, LOW], 0],
    ['the second low read by another read path', [LOW, FAIL, { ...LOW, path: 'json_ld' }], 0],
    ['another read path between them', [LOW, FAIL, { ...LOW, path: 'json_ld' }, FAIL, LOW], 0],
    ['exactly 1% higher after the failure', [LOW, FAIL, { price: 9_090 }], 2],
    ['1% and one cent higher after it', [LOW, FAIL, { price: 9_091 }], 0],
    ['1% and one cent lower after it', [LOW, FAIL, { price: 8_909 }], 0],
    ['another low price, not seen again', [LOW, FAIL, { price: 8_000 }, FAIL, BASE], 0],
    ['another low price, seen again', [LOW, FAIL, { price: 8_000 }, FAIL, { price: 8_000 }], 3],
    ['a drop under the threshold after it', [LOW, FAIL, { price: 9_600 }], 0],
    ['nothing but failures after it', [LOW, FAIL, FAIL, FAIL], 0],
    ['nothing failed, two different low prices', [LOW, { price: 8_000 }], 2],
  ])('%s', async (_name, steps, told) => {
    const shop = shopOf(insertWatch(tmp.db, clock));
    await checks(shop, ...many(BASE, 6), ...steps);
    const good = observationsOf(tmp.db, shop.id).slice(6);
    expect(priceEvents().map((e) => e.observationId)).toEqual(
      told === 0 ? [] : [good[told - 1]?.id],
    );
  });

  // With one read before the two, the first low one among them would halve the drop.
  it.each([
    ['a failure', [FAIL]],
    ['nothing', []],
  ])('%s between: the baseline leaves both low reads out', async (_name, between) => {
    const shop = shopOf(insertWatch(tmp.db, clock));
    await checks(shop, BASE, { price: 9_400 }, ...between);
    expect(await check(shop, { price: 9_400 })).toBeNull();
    expect(priceEvents()).toHaveLength(1);
  });

  it('a check resumed after a crash is confirmed across the failure too, once', async () => {
    const shop = shopOf(insertWatch(tmp.db, clock));
    await checks(shop, ...many(BASE, 6), LOW, FAIL);
    clock.advance(30 * MIN);
    let crashedOn = -1;
    const afterObservationWritten = (id: number) => {
      crashedOn = id;
      throw new Error('process died');
    };
    await expect(
      checkListing({ ...depsFor(LOW), hooks: { afterObservationWritten } }, shop.id, {
        force: true,
      }),
    ).rejects.toThrow('process died');
    expect(eventsOf(tmp.db)).toHaveLength(0);
    await check(shop, LOW);
    expect(priceEvents().map((e) => e.observationId)).toEqual([crashedOn]);
  });

  it('a check resumed after a crash still knows of the failure: another low price waits', async () => {
    const shop = shopOf(insertWatch(tmp.db, clock));
    await checks(shop, ...many(BASE, 6), LOW, FAIL);
    clock.advance(30 * MIN);
    const afterObservationWritten = () => {
      throw new Error('process died');
    };
    const dying = { ...depsFor({ price: 8_000 }), hooks: { afterObservationWritten } };
    await expect(checkListing(dying, shop.id, { force: true })).rejects.toThrow('process died');
    clock.advance(30 * MIN);
    const { resumed } = await checkListing(depsFor(BASE), shop.id, { force: true });
    expect(resumed[0]?.price?.silence).toBe('awaiting_confirmation');
    expect(eventsOf(tmp.db)).toHaveLength(0);
  });

  it.each([
    ['29 days', 29, null],
    ['31 days: the first low read has left the 30 days looked at', 31, 'awaiting_confirmation'],
  ])('refused for %s', async (_name, days, silence) => {
    const watchId = insertWatch(tmp.db, clock);
    const shop = shopOf(watchId);
    await checks(shop, BASE, LOW);
    // A price the person confirmed, so that the reads from before the refusals are no baseline.
    tmp.db.orm
      .update(schema.watch)
      .set({ referencePrice: 10_000, referenceKind: 'user_confirmed' })
      .where(eq(schema.watch.id, watchId))
      .run();
    await check(shop, FAIL);
    expect(await check(shop, LOW, days * DAY)).toBe(silence);
  });
});

// A page that was gone says no more of the price than one that was refused.
describe('a page that was gone between the two low reads', () => {
  /** Low once, then gone at three checks over a day, which confirms it. */
  async function goneAfterLow() {
    const shop = shopOf(insertWatch(tmp.db, clock));
    await checks(shop, ...many(BASE, 6), LOW, GONE);
    await check(shop, GONE, DAY / 2);
    await check(shop, GONE, DAY / 2);
    expect(listingRow(tmp.db, shop.id)?.goneAt).not.toBeNull();
    return shop;
  }

  it('confirmed gone, and back a week later at the same low price: told', async () => {
    const shop = await goneAfterLow();
    expect(await check(shop, LOW, 7 * DAY)).toBeNull();
    expect(listingRow(tmp.db, shop.id)?.goneAt).toBeNull();
    expect(priceEvents()).toHaveLength(1);
  });

  it('confirmed gone, and back at another low price: waits for the next read', async () => {
    const shop = await goneAfterLow();
    expect(await check(shop, { price: 8_000 }, 7 * DAY)).toBe('awaiting_confirmation');
    expect(await check(shop, { price: 8_000 })).toBeNull();
    expect(priceEvents()).toHaveLength(1);
  });
});

// What the goods are is asked after the drop rule (P2-C4-f1), across a failure as without one.
describe('goods of another condition, with a check that failed between', () => {
  const said = (says: ListingRead['condition'], price: number): Step => ({ says, price });

  it('used at 100.00, then new at 90.00 on both sides: no fall of the new ones', async () => {
    const shop = shopOf(insertWatch(tmp.db, clock));
    await checks(shop, ...many(said('used', 10_000), 6), said('new', 9_000), FAIL);
    expect(await check(shop, said('new', 9_000))).toBe('never_dearer_in_condition');
    expect(eventsOf(tmp.db)).toHaveLength(0);
  });

  it('used goods that fell are told, and are no reference price for the watch', async () => {
    const watchId = insertWatch(tmp.db, clock);
    const shop = shopOf(watchId);
    await checks(shop, ...many(said('used', 10_000), 6), said('used', 9_000), FAIL);
    expect(await check(shop, said('used', 9_000))).toBeNull();
    expect(priceEvents()).toHaveLength(1);
    expect(watchRow(tmp.db, watchId)?.referencePrice).toBeNull();
  });

  it('a low read of used goods confirms one of new ones, which were dearer, as with none failed', async () => {
    for (const between of [[], [FAIL]]) {
      const shop = shopOf(insertWatch(tmp.db, clock));
      await checks(shop, ...many(said('new', 10_000), 6), said('used', 9_000), ...between);
      expect(await check(shop, said('new', 9_000))).toBeNull();
    }
  });
});

describe('a price far under the other shops, with a check that failed between', () => {
  /** A watch on one shop and `others` more, all at 100.00. */
  async function among(others: number, rules?: Record<string, unknown>) {
    const watchId = insertWatch(tmp.db, clock, rules ? { rules } : {});
    const shop = shopOf(watchId);
    for (let i = 0; i < others; i++) await check(shopOf(watchId), BASE);
    await checks(shop, ...many(BASE, 6));
    return shop;
  }
  const target = {
    dropBasisPoints: null,
    targetPrice: { amountMinor: 6_000, currency: 'CAD' },
  };

  it.each([
    ['one other shop', 1],
    ['three other shops', 3],
  ])('a drop beside %s is told once the price is read again', async (_name, others) => {
    const shop = await among(others);
    expect(await checks(shop, { price: 4_000 }, FAIL, { price: 4_000 })).toEqual([
      'awaiting_confirmation',
      'failed',
      null,
    ]);
    expect(priceEvents()).toHaveLength(1);
  });

  it('a target reached waits for a read within 1%, across the failure', async () => {
    const shop = await among(3, target);
    expect(
      await checks(shop, { price: 5_000 }, FAIL, { price: 5_051 }, FAIL, { price: 5_101 }),
    ).toEqual(['outlier_unconfirmed', 'failed', 'outlier_unconfirmed', 'failed', null]);
    expect(priceEvents()).toHaveLength(1);
  });

  it('exactly 1% apart confirms it', async () => {
    const shop = await among(3, target);
    expect(await checks(shop, { price: 5_000 }, FAIL, { price: 5_050 })).toEqual([
      'outlier_unconfirmed',
      'failed',
      null,
    ]);
  });

  it('a good read at the usual price between them confirms nothing', async () => {
    const shop = await among(3, target);
    const silences = await checks(shop, { price: 5_000 }, FAIL, BASE, FAIL, { price: 5_000 });
    expect(silences.at(-1)).toBe('outlier_unconfirmed');
    expect(priceEvents()).toHaveLength(0);
  });
});

// The restock rule reads the failed attempt its own way, and P2-S5 changed nothing of it.
describe('the restock rule and a failed check', () => {
  it('sold out, a failure, back in stock: told once', async () => {
    const shop = shopOf(insertWatch(tmp.db, clock, { restock: true }));
    await checks(shop, BASE, OUT, FAIL, BASE, FAIL, BASE);
    expect(restocks()).toHaveLength(1);
  });

  it('a return is not told from another shop’s read while its own last check failed', async () => {
    const watchId = insertWatch(tmp.db, clock, { restock: true });
    const [here, there] = [shopOf(watchId), shopOf(watchId)];
    // A second watch keeps `there` read while the first is paused.
    follow(tmp.db, insertWatch(tmp.db, clock), there.id);
    const pause = (pausedAt: string | null) =>
      tmp.db.orm.update(schema.watch).set({ pausedAt }).where(eq(schema.watch.id, watchId)).run();
    await check(here, BASE);
    await checks(there, BASE, OUT);
    pause(clock.iso());
    await checks(there, BASE, FAIL);
    pause(null);
    await check(here, BASE);
    expect(restocks()).toHaveLength(0);
    await check(there, BASE);
    expect(restocks()).toMatchObject([{ watchId, listingId: there.id }]);
  });
});
