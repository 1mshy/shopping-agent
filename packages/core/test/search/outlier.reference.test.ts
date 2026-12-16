// A brute-force reference for the search result's outlier rule (S§5.5; PR 73, round 4, rules 1 to
// 3), written from the orchestrator's text, never from src/search/outlier.ts, and compared with it
// over random sets. The text, for a listing L with price p at store S:
// - Witnesses. L buyable (in stock or unknown): the buyable listings of other stores; only when no
//   other store has one, the out-of-stock listings of other stores, as weak witnesses. L out of
//   stock: every listing of another store. No witness: L is not judged.
// - t is the plain rule's share for (witness stores + 1): 60% with 4 or more, else 50%.
// - (a) p is under t × the median of the witness listings' prices (the mean of the middle two for
//   an even count), exactly.
// - (b) above = stores with a witness q × t > p; agree = stores with a witness q × t ≤ p and
//   p × t ≤ q.
// - (c) agree 0: above ≥ 1 (≥ 2 with weak witnesses). agree ≥ 1: above > agree + 1, and with weak
//   witnesses also above ≥ 2.
// L is set apart exactly when (a) and (c) hold. Everything is BigInt, cross-multiplied.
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
  readonly witnesses: number;
  readonly witnessStores: number;
  readonly above: number;
  readonly agree: number;
  readonly weak: boolean;
}

function reference(set: readonly OutlierOffer[], l: OutlierOffer): Expected | null {
  const elsewhere = set.filter((x) => x.storeId !== l.storeId);
  let witnesses: OutlierOffer[];
  let weak = false;
  if (l.out) witnesses = elsewhere;
  else {
    witnesses = elsewhere.filter((x) => !x.out);
    if (witnesses.length === 0) {
      witnesses = elsewhere.filter((x) => x.out);
      weak = true;
    }
  }
  if (witnesses.length === 0) return null;
  const witnessStores = new Set(witnesses.map((x) => x.storeId)).size;
  const bp = witnessStores + 1 >= 4 ? 6000n : 5000n;
  const sorted = witnesses.map((x) => BigInt(x.price)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const m = sorted.length;
  const twice =
    m % 2 === 1
      ? 2n * (sorted[(m - 1) / 2] as bigint)
      : (sorted[m / 2 - 1] as bigint) + (sorted[m / 2] as bigint);
  const p = BigInt(l.price);
  // (a) p < bp/10,000 × twice/2.
  const under = p * 20_000n < bp * twice;
  const stores = (keep: (q: bigint) => boolean) =>
    new Set(witnesses.filter((x) => keep(BigInt(x.price))).map((x) => x.storeId)).size;
  const above = stores((q) => q * bp > p * 10_000n);
  const agree = stores((q) => q * bp <= p * 10_000n && p * bp <= q * 10_000n);
  const contradicted =
    agree === 0 ? above >= (weak ? 2 : 1) : above > agree + 1 && (!weak || above >= 2);
  return {
    outlier: under && contradicted,
    thresholdBp: Number(bp),
    median: Number((twice + 1n) / 2n),
    threshold: Number((bp * twice + 19_999n) / 20_000n),
    witnesses: m,
    witnessStores,
    above,
    agree,
    weak,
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
      0n,
      1n,
    ];
    return values.filter((v) => v >= 0n && v <= BigInt(MAX)).map(Number);
  };
  const pool = near(base);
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
        witnesses: d.witnesses,
        witnessStores: d.witnessStores,
        above: d.above,
        agree: d.agree,
        weak: d.weak,
      };

describe('the search result’s outlier rule against a brute-force reference (PR 73, round 4)', () => {
  it(`agrees on every decision and figure over ${SETS} random sets of 1 to 40 offers`, () => {
    const failures: string[] = [];
    const reach = {
      judged: 0,
      unjudged: 0,
      outliers: 0,
      shielded: 0,
      weak: 0,
      weakOutliers: 0,
      agreeAndApart: 0,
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
        const want = reference(set, l);
        const d = got[i];
        if (JSON.stringify(figures(d)) !== JSON.stringify(want)) {
          failures.push(
            `seed ${seed} #${i}: ${JSON.stringify(figures(d))} vs ${JSON.stringify(want)} in ${JSON.stringify(set)}`,
          );
        }
        if (d !== null && d !== undefined && d.median.currency !== 'EUR') {
          failures.push(`seed ${seed} #${i}: currency`);
        }
        if (want === null) {
          reach.unjudged++;
          continue;
        }
        reach.judged++;
        if (want.thresholdBp === 6000) reach.sixty++;
        if (want.weak) reach.weak++;
        if (want.outlier) reach.outliers++;
        if (want.outlier && want.weak) reach.weakOutliers++;
        if (want.outlier && want.agree > 0) reach.agreeAndApart++;
        if (
          !want.outlier &&
          BigInt(l.price) * 20_000n < BigInt(want.thresholdBp) * BigInt(2 * want.median)
        ) {
          reach.shielded++;
        }
      }
    }
    expect(failures.slice(0, 5)).toEqual([]);
    // The generator reaches every branch (floors well under what it reaches; see the PR comment).
    const floor = (key: keyof typeof reach, min: number) =>
      expect(reach[key], JSON.stringify(reach)).toBeGreaterThan(min);
    floor('judged', SETS * 5);
    floor('unjudged', SETS * 0.2);
    floor('outliers', SETS * 0.5);
    floor('shielded', SETS * 0.2);
    floor('weak', SETS * 0.05);
    floor('weakOutliers', SETS * 0.005);
    floor('agreeAndApart', SETS * 0.05);
    floor('sixty', SETS * 2);
    floor('huge', SETS * 0.05);
    floor('sharedStore', SETS * 0.6);
  });
});
