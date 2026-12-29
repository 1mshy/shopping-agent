// A brute-force reference for the search result's outlier rule (S§5.5; PR 73, round 5: "stores
// are the voices, one price each"), written from the orchestrator's text, never from
// src/search/outlier.ts, and compared with it over random sets. The text, for a listing L with
// price p at store S in its comparison set:
// - The contradiction pool: L buyable (in stock or unknown): the buyable listings of other stores;
//   if no other store has one, the out-of-stock listings of other stores, and the pool is weak. L
//   out of stock: all listings of other stores (not weak). No store in the pool: L is not judged.
// - A store's price in the pool is its lowest listing price in that pool.
// - t = the plain rule's share for (stores in the pool + 1): 60% with 4 or more, else 50%.
// - m = the median of the pool's store prices, one per store (the mean of the middle two for an
//   even count).
// - above = pool stores whose price q has q × t > p.
// - agree = other stores with at least one listing of any stock in the comparison set whose price
//   q has q × t ≤ p and p × t ≤ q.
// - far = m is more than 4 times p.
// - L is set apart exactly when p is under t × m and: agree 0, not weak: above ≥ 1; agree 0, weak:
//   above ≥ 2 and far; agree ≥ 1: far and above ≥ agree + 1 (and above ≥ 2 when weak).
// Everything is BigInt, cross-multiplied.
import { describe, expect, it } from 'vitest';
import { judgeOutliers, type OutlierOffer, type SearchOutlier } from '../../src/search/outlier.ts';
import { generator } from './fixtures.ts';

const SETS = 20_000;
const MAX = Number.MAX_SAFE_INTEGER;

interface Expected {
  readonly outlier: boolean;
  readonly thresholdBp: number;
  readonly median: number;
  readonly threshold: number;
  readonly poolStores: number;
  readonly above: number;
  readonly agree: number;
  readonly weak: boolean;
  readonly far: boolean;
}

function reference(
  set: readonly OutlierOffer[],
  l: OutlierOffer,
): { want: Expected; under: boolean } | null {
  const elsewhere = set.filter((x) => x.storeId !== l.storeId);
  let pool: OutlierOffer[];
  let weak = false;
  if (l.out) pool = elsewhere;
  else {
    pool = elsewhere.filter((x) => !x.out);
    if (pool.length === 0) {
      pool = elsewhere.filter((x) => x.out);
      weak = true;
    }
  }
  if (pool.length === 0) return null;
  const storePrice = new Map<number, bigint>();
  for (const x of pool) {
    const q = BigInt(x.price);
    const held = storePrice.get(x.storeId);
    if (held === undefined || q < held) storePrice.set(x.storeId, q);
  }
  const prices = [...storePrice.values()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const k = prices.length;
  const bp = k + 1 >= 4 ? 6000n : 5000n;
  const twice =
    k % 2 === 1
      ? 2n * (prices[(k - 1) / 2] as bigint)
      : (prices[k / 2 - 1] as bigint) + (prices[k / 2] as bigint);
  const p = BigInt(l.price);
  const under = p * 20_000n < bp * twice;
  const above = prices.filter((q) => q * bp > p * 10_000n).length;
  const agree = new Set(
    elsewhere
      .filter((x) => {
        const q = BigInt(x.price);
        return q * bp <= p * 10_000n && p * bp <= q * 10_000n;
      })
      .map((x) => x.storeId),
  ).size;
  // m > 4p ⇔ twice / 2 > 4p.
  const far = twice > 8n * p;
  let setApart: boolean;
  if (agree === 0) setApart = weak ? above >= 2 && far : above >= 1;
  else setApart = far && above >= agree + 1 && (!weak || above >= 2);
  return {
    under,
    want: {
      outlier: under && setApart,
      thresholdBp: Number(bp),
      median: Number((twice + 1n) / 2n),
      threshold: Number((bp * twice + 19_999n) / 20_000n),
      poolStores: k,
      above,
      agree,
      weak,
      far,
    },
  };
}

/**
 * Random sets of 1 to 40 offers at few stores (so a store often lists several), in stock, of
 * unknown stock or out of it, with ties, prices near 0, near 2^53, and on the bounds p ÷ 50% and
 * p ÷ 60% of a base price.
 */
function randomSet(seed: number): OutlierOffer[] {
  const rand = generator(seed * 2_654_435_761 + 17);
  const n = 1 + rand(40);
  const stores = 1 + rand(Math.min(n, 1 + rand(10)));
  const mode = rand(6);
  const base = mode === 0 ? MAX - rand(1000) : 1 + rand(mode === 1 ? 5 : 20_000);
  const near = (b: number): number[] => {
    const big = BigInt(b);
    const values = [
      big,
      big * 2n,
      big * 2n + 1n,
      big * 2n - 1n,
      (big * 10_000n) / 6000n,
      (big * 10_000n) / 6000n + 1n,
      (big * 6000n + 9_999n) / 10_000n,
      (big * 6000n) / 10_000n,
      big / 2n,
      (big + 1n) / 2n,
      big * 10n,
      big * 3n,
      big * 3n + 1n,
      big * 4n,
      big * 4n + 1n,
      big * 8n,
      big * 8n + 1n,
      0n,
      1n,
    ];
    return values.filter((v) => v >= 0n && v <= BigInt(MAX)).map(Number);
  };
  const pool = near(base);
  // One set in eight: a buyable offer at store 1 beside out-of-stock stores priced from 2 to 8
  // times it, so weak pools meet the 4-times step from both sides.
  if (rand(8) === 0) {
    const steps = [2n, 3n, 4n, 5n, 8n];
    const others = Array.from({ length: 1 + rand(4) }, (_, i) => ({
      storeId: 2 + i,
      price: Number(
        BigInt(base % 100_000) * (steps[rand(steps.length)] as bigint) + BigInt(rand(2)),
      ),
      out: true,
    }));
    return [{ storeId: 1, price: base % 100_000, out: false }, ...others];
  }
  // One set in four has buyable offers at store 1 only, so its offers have weak witnesses.
  const onlyOneBuyable = rand(4) === 0;
  return Array.from({ length: n }, () => {
    const storeId = 1 + rand(stores);
    return {
      storeId,
      price:
        mode === 0
          ? Math.max(0, MAX - rand(3) * Math.floor(MAX / 2) - rand(3))
          : rand(4) === 0
            ? rand(6)
            : (pool[rand(pool.length)] as number),
      out: onlyOneBuyable ? storeId !== 1 || rand(3) === 0 : rand(4) === 0,
    };
  });
}

const figures = (d: SearchOutlier | null | undefined) =>
  d === null || d === undefined
    ? d
    : {
        outlier: d.outlier,
        thresholdBp: d.thresholdBp,
        median: d.median.amountMinor,
        threshold: d.threshold.amountMinor,
        poolStores: d.poolStores,
        above: d.above,
        agree: d.agree,
        weak: d.weak,
        far: d.far,
      };

describe('the search result’s outlier rule against a brute-force reference (PR 73, round 5)', () => {
  it(`agrees on every decision and figure over ${SETS} random sets of 1 to 40 offers`, () => {
    const failures: string[] = [];
    const reach = {
      judged: 0,
      unjudged: 0,
      outliers: 0,
      shielded: 0,
      weak: 0,
      weakOutliers: 0,
      weakNearKept: 0,
      agreeAndApart: 0,
      agreeFarKept: 0,
      agreeByOutOfStock: 0,
      sixty: 0,
      huge: 0,
      sharedStore: 0,
    };
    for (let seed = 1; seed <= SETS; seed++) {
      const set = randomSet(seed);
      const got = judgeOutliers(set, 'EUR');
      if (got.length !== set.length) failures.push(`seed ${seed}: ${got.length} decisions`);
      if (new Set(set.map((x) => x.storeId)).size < set.length) reach.sharedStore++;
      if (set.some((x) => x.price > MAX / 4)) reach.huge++;
      for (const [i, l] of set.entries()) {
        const ref = reference(set, l);
        const want = ref?.want ?? null;
        const d = got[i];
        if (JSON.stringify(figures(d)) !== JSON.stringify(want)) {
          failures.push(
            `seed ${seed} #${i}: ${JSON.stringify(figures(d))} vs ${JSON.stringify(want)} in ${JSON.stringify(set)}`,
          );
        }
        if (d !== null && d !== undefined && d.median.currency !== 'EUR') {
          failures.push(`seed ${seed} #${i}: currency`);
        }
        if (ref === null || want === null) {
          reach.unjudged++;
          continue;
        }
        reach.judged++;
        if (want.thresholdBp === 6000) reach.sixty++;
        if (want.weak) reach.weak++;
        if (want.outlier) reach.outliers++;
        if (want.outlier && want.weak) reach.weakOutliers++;
        if (ref.under && want.weak && want.agree === 0 && want.above >= 2 && !want.far) {
          reach.weakNearKept++;
        }
        if (want.outlier && want.agree > 0) reach.agreeAndApart++;
        if (ref.under && want.agree > 0 && want.far && want.above < want.agree + 1) {
          reach.agreeFarKept++;
        }
        if (!l.out && want.agree > 0 && !want.weak) {
          // A store agrees only through an out-of-stock listing while L is judged by buyable ones.
          const p = BigInt(l.price);
          const bp = BigInt(want.thresholdBp);
          const inBand = (x: OutlierOffer) =>
            x.storeId !== l.storeId &&
            BigInt(x.price) * bp <= p * 10_000n &&
            p * bp <= BigInt(x.price) * 10_000n;
          const byStock = new Set(set.filter((x) => inBand(x) && !x.out).map((x) => x.storeId));
          if (set.some((x) => inBand(x) && x.out && !byStock.has(x.storeId))) {
            reach.agreeByOutOfStock++;
          }
        }
        if (!want.outlier && ref.under) reach.shielded++;
      }
    }
    expect(failures.slice(0, 5)).toEqual([]);
    // The generator reaches every branch: floors at about 60% of what it reaches now (judged
    // 260,407, unjudged 107,091, set apart 20,208, under the share but kept 12,977, weak pools
    // 15,028, set apart by a weak pool 1,397, a weak pool kept for want of the 4-times step 782,
    // set apart though another store agrees 9,148, kept beyond 4 times for want of stores above
    // 6,984, a store agreeing only through an out-of-stock listing 31,342, share 60% 134,597, sets
    // near 2^53 2,876, sets where a store lists twice 16,939).
    const floor = (key: keyof typeof reach, min: number) =>
      expect(reach[key], JSON.stringify(reach)).toBeGreaterThan(min);
    floor('judged', 150_000);
    floor('unjudged', 60_000);
    floor('outliers', 12_000);
    floor('shielded', 7_500);
    floor('weak', 9_000);
    floor('weakOutliers', 800);
    floor('weakNearKept', 450);
    floor('agreeAndApart', 5_400);
    floor('agreeFarKept', 4_200);
    floor('agreeByOutOfStock', 18_000);
    floor('sixty', 80_000);
    floor('huge', 1_700);
    floor('sharedStore', 10_000);
    // The work: some 370,000 offers, each judged twice, the second time in BigInt. A second or so
    // on a quiet machine and 15 s on a starved one, so vitest's own 5 s is no sign of a fault here.
  }, 120_000);
});
