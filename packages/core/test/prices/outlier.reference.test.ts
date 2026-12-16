// Pins the S§5.5 plain outlier rule (the alert sweep's and judgeDeal's) to main's behaviour: a
// straight copy of that rule, written out here, never from outlier.ts, checks every decision and
// figure of `assessOutliers` and `assessOutlier` over random sets, so a later edit of outlier.ts
// that moves the plain rule fails here. PR 73's fourth round put the file back to main's, with one
// extracted function, `outlierThresholdBp`; the search result's own rule is in src/search.
import { describe, expect, it } from 'vitest';
import {
  assessOutlier,
  assessOutliers,
  type ExactListingPrice,
  outlierThresholdBp,
} from '../../src/index.ts';

const SETS = 20_000;
const SINGLE_SETS = 500;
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

/** Random sets of 1 to 12 listings: clustered prices, small random ones, and amounts near 2^53. */
function randomSet(seed: number): ExactListingPrice[] {
  const rand = generator(seed * 2_654_435_761);
  const n = 1 + rand(12);
  const huge = rand(25) === 0;
  return Array.from({ length: n }, (_, i) => ({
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
}

/** Main's plain rule, reimplemented straight: one decision per listing. */
function plainRule(set: readonly ExactListingPrice[], c: ExactListingPrice) {
  const others = set.filter((l) => l !== c);
  const base = {
    listingId: c.listingId,
    observationId: c.observationId,
    price: { amountMinor: c.effective, currency: 'EUR' },
    listingCount: set.length,
  };
  if (others.length === 0) return { ...base, outlier: false, rule: null, reason: null };
  const thresholdBp = set.length >= 4 ? 6000 : 5000;
  const sorted = others.map((l) => l.effective).sort((a, b) => a - b);
  const m = sorted.length;
  const upper = BigInt(sorted[Math.floor(m / 2)] as number);
  const twice = m % 2 === 1 ? 2n * upper : BigInt(sorted[m / 2 - 1] as number) + upper;
  const price = BigInt(c.effective);
  const scaled = BigInt(thresholdBp) * twice;
  const outlier = price * 20_000n < scaled;
  return {
    ...base,
    outlier,
    rule: {
      thresholdBp,
      median: { amountMinor: Number((twice + 1n) / 2n), currency: 'EUR' },
      medianOf: others.map((l) => l.observationId).sort((a, b) => a - b),
      threshold: { amountMinor: Number((scaled + 19_999n) / 20_000n), currency: 'EUR' },
      priceOfMedianBp: twice === 0n ? null : Number((price * 20_000n + twice - 1n) / twice),
    },
    reason: outlier
      ? thresholdBp === 6000
        ? 'under_60_percent_of_median'
        : 'under_50_percent_of_median'
      : null,
  };
}

describe('the plain outlier rule is main’s (PR 73, round 4: pinned)', () => {
  it(`assessOutliers equals a straight copy of main’s rule over ${SETS} sets`, () => {
    const failures: string[] = [];
    let outliers = 0;
    let huge = 0;
    for (let seed = 1; seed <= SETS; seed++) {
      const set = randomSet(seed);
      const want = set.map((c) => plainRule(set, c));
      const got = assessOutliers(set);
      if (!got.ok) failures.push(`seed ${seed}: refused ${got.refusal.code}`);
      else if (JSON.stringify(got.value) !== JSON.stringify(want)) {
        failures.push(`seed ${seed}: ${JSON.stringify(got.value)} vs ${JSON.stringify(want)}`);
      }
      outliers += want.filter((d) => d.outlier).length;
      if (set.some((l) => l.effective > MAX / 4)) huge++;
    }
    expect(failures.slice(0, 5)).toEqual([]);
    expect(outliers).toBeGreaterThan(SETS * 0.2);
    expect(huge).toBeGreaterThan(SETS * 0.02);
  });

  it(`assessOutlier equals it for every listing of ${SINGLE_SETS} sets`, () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= SINGLE_SETS; seed++) {
      const set = randomSet(seed);
      for (const c of set) {
        const got = assessOutlier(set, c.listingId);
        const want = plainRule(set, c);
        if (!got.ok || JSON.stringify(got.value) !== JSON.stringify(want)) {
          failures.push(`seed ${seed} listing ${c.listingId}: ${JSON.stringify(got)}`);
        }
      }
    }
    expect(failures.slice(0, 5)).toEqual([]);
  });

  it('outlierThresholdBp is the share the rule uses: 50% with 2 or 3 listings, 60% with 4 or more', () => {
    expect([1, 2, 3, 4, 5, 40, 20_000].map(outlierThresholdBp)).toEqual([
      5000, 5000, 5000, 6000, 6000, 6000, 6000,
    ]);
    for (let seed = 1; seed <= SINGLE_SETS; seed++) {
      const set = randomSet(seed);
      const got = assessOutliers(set);
      if (!got.ok || set.length < 2) continue;
      for (const d of got.value) expect(d.rule?.thresholdBp).toBe(outlierThresholdBp(set.length));
    }
  });
});
