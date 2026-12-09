// A brute-force reference for the S§5.5 outlier rule, written from the rule's text and the ruling
// of PR 70's third review, never from outlier.ts. For each listing p of a set of n:
// - nothing is judged with n = 1; the share is 60% with n ≥ 4 and 50% with 2 or 3;
// - (1) p is under the share of the median of the OTHER listings (an even count of others takes
//   the mean of the middle two, exactly), and
// - (2) at least half of the set's n listings, p itself counted in n, are priced above p ÷ share.
// p is set apart only when both hold. Everything is BigInt and cross-multiplied: no float, no
// division in a comparison.
import { describe, expect, it } from 'vitest';
import { assessOutliers, type ExactListingPrice } from '../../src/index.ts';

const SETS = 20_000;
const MAX = Number.MAX_SAFE_INTEGER;
const PRICES = [
  0, 1, 2, 5, 10, 50, 59, 60, 61, 99, 100, 100, 100, 101, 150, 166, 167, 200, 200, 250, 1_000,
  10_000, 1_000_000,
];

function generator(seed: number): (n: number) => number {
  let state = seed >>> 0;
  return (n: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state >>> 8) % n;
  };
}

interface Expected {
  readonly outlier: boolean;
  readonly listingCount: number;
  readonly rule: {
    readonly thresholdBp: number;
    readonly median: number;
    readonly medianOf: readonly number[];
    readonly threshold: number;
    readonly priceOfMedianBp: number | null;
    readonly pricedAboveBound: number;
  } | null;
  readonly underShare: boolean;
  readonly bulkAbove: boolean;
}

function reference(set: readonly ExactListingPrice[], candidate: ExactListingPrice): Expected {
  const n = set.length;
  if (n === 1) {
    return { outlier: false, listingCount: 1, rule: null, underShare: false, bulkAbove: false };
  }
  const share = BigInt(n >= 4 ? 6000 : 5000); // basis points
  const others = set.filter((l) => l !== candidate);
  const sorted = others
    .map((l) => BigInt(l.effective))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const m = sorted.length;
  const twice =
    m % 2 === 1
      ? 2n * (sorted[(m - 1) / 2] as bigint)
      : (sorted[m / 2 - 1] as bigint) + (sorted[m / 2] as bigint);
  const p = BigInt(candidate.effective);
  // (1) p < share/10,000 × twice/2.
  const underShare = p * 20_000n < share * twice;
  // (2) q > p ÷ (share/10,000) ⇔ q × share > p × 10,000, over all n listings.
  const above = set.filter((l) => BigInt(l.effective) * share > p * 10_000n).length;
  const bulkAbove = 2 * above >= n;
  const scaled = share * twice;
  return {
    outlier: underShare && bulkAbove,
    listingCount: n,
    underShare,
    bulkAbove,
    rule: {
      thresholdBp: Number(share),
      median: Number((twice + 1n) / 2n),
      medianOf: others.map((l) => l.observationId).sort((a, b) => a - b),
      threshold: Number((scaled + 19_999n) / 20_000n),
      priceOfMedianBp: twice === 0n ? null : Number((p * 2n * 10_000n + twice - 1n) / twice),
      pricedAboveBound: above,
    },
  };
}

describe('assessOutliers against a brute-force reference of S§5.5 (review round 3)', () => {
  it(`agrees on every decision and every figure over ${SETS} random sets of 1 to 12 listings`, () => {
    const failures: string[] = [];
    const reach = { decisions: 0, outliers: 0, underShareOnly: 0, multiple: 0, huge: 0 };
    for (let seed = 1; seed <= SETS; seed++) {
      const rand = generator(seed * 2_654_435_761);
      const n = 1 + rand(12);
      const huge = rand(25) === 0;
      const set: ExactListingPrice[] = Array.from({ length: n }, (_, i) => ({
        listingId: seed * 20 + i + 1,
        // Observation ids out of the listing order, so "ascending" is tested.
        observationId: 1_000_000 + seed * 20 + ((i * 7) % 13) + 1,
        effective: huge
          ? MAX - rand(3) * Math.floor(MAX / 2)
          : rand(5) === 0
            ? rand(400)
            : (PRICES[rand(PRICES.length)] as number),
        currency: 'EUR',
        condition: 'new',
        market: 'DE',
      }));
      if (huge) reach.huge++;
      const got = assessOutliers(set);
      if (!got.ok) {
        failures.push(`seed ${seed}: refused ${got.refusal.code}`);
        continue;
      }
      let setApart = 0;
      for (const [i, candidate] of set.entries()) {
        const want = reference(set, candidate);
        const d = got.value[i];
        reach.decisions++;
        if (want.outlier) reach.outliers++;
        if (want.underShare && !want.bulkAbove) reach.underShareOnly++;
        if (want.outlier) setApart++;
        const actual = d && {
          outlier: d.outlier,
          listingCount: d.listingCount,
          rule:
            d.rule === null
              ? null
              : {
                  thresholdBp: d.rule.thresholdBp,
                  median: d.rule.median.amountMinor,
                  medianOf: d.rule.medianOf,
                  threshold: d.rule.threshold.amountMinor,
                  priceOfMedianBp: d.rule.priceOfMedianBp,
                  pricedAboveBound: d.rule.pricedAboveBound,
                },
        };
        const { underShare: _u, bulkAbove: _b, ...expected } = want;
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
          failures.push(
            `seed ${seed} #${i}: ${JSON.stringify(actual)} vs ${JSON.stringify(expected)}`,
          );
        }
        const reason = want.outlier
          ? want.rule?.thresholdBp === 6000
            ? 'under_60_percent_of_median'
            : 'under_50_percent_of_median'
          : null;
        if (d?.reason !== reason) failures.push(`seed ${seed} #${i}: reason ${d?.reason}`);
        if (d?.listingId !== candidate.listingId || d.observationId !== candidate.observationId) {
          failures.push(`seed ${seed} #${i}: ids`);
        }
      }
      // The bulk is never set apart: at most half a set's listings are outliers (exactly half in
      // 100, 100, 200, 200), as everything above the dearest outlier's bound is dearer than it.
      if (2 * setApart > n) failures.push(`seed ${seed}: ${setApart} of ${n} set apart`);
      if (setApart > 1) reach.multiple++;
    }
    expect(failures.slice(0, 10)).toEqual([]);
    // The generator reaches each case (floors well under what it reaches).
    expect(reach.decisions, JSON.stringify(reach)).toBeGreaterThan(SETS * 5);
    expect(reach.outliers, JSON.stringify(reach)).toBeGreaterThan(SETS * 0.2);
    expect(reach.underShareOnly, JSON.stringify(reach)).toBeGreaterThan(SETS * 0.05);
    expect(reach.multiple, JSON.stringify(reach)).toBeGreaterThan(SETS * 0.02);
    expect(reach.huge, JSON.stringify(reach)).toBeGreaterThan(SETS * 0.02);
  });
});
