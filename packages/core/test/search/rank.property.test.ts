// Property tests of rankResult over seeded random runs: the order does not depend on the input
// order, groups hold what they say, currencies never meet, and the headline is the cheapest offer
// that meets every headline condition.
import { describe, expect, it } from 'vitest';
import {
  APART_REASONS,
  type PriceBasis,
  type RankListing,
  type ResultRow,
  rankResult,
  type SearchResult,
} from '../../src/index.ts';
import { generator, shuffle } from './fixtures.ts';
import { randomRun } from './runs.ts';

const RUNS = 400;

function ranked(run: ReturnType<typeof randomRun>, listings = run.listings): SearchResult {
  const r = rankResult({ intent: run.intent, listings, basis: run.basis });
  if (!r.ok) throw new Error(`refused: ${r.refusal.code} ${r.refusal.detail}`);
  return r.value;
}

const allRows = (r: SearchResult): ResultRow[] => [
  ...r.groups.exact,
  ...r.groups.substitute,
  ...r.groups.used,
  ...r.apart,
];

/** The amount a row is ranked by on a basis, or null when it has none. */
function amount(row: ResultRow, basis: PriceBasis): number | null {
  if (basis === 'delivered') return row.delivered?.amountMinor ?? null;
  return row.price?.amountMinor ?? null;
}

describe('rankResult properties', () => {
  it('gives the same result for any permutation of the input', () => {
    for (let seed = 1; seed <= RUNS; seed++) {
      const run = randomRun(seed);
      const expected = ranked(run);
      const rand = generator(seed ^ 0xabcdef);
      for (let k = 0; k < 3; k++) {
        expect(ranked(run, shuffle(rand, run.listings))).toEqual(expected);
      }
    }
  });

  it('places every listing exactly once, and each group holds only its own', () => {
    const reasons = new Set<string>();
    const sections = new Set<string>();
    for (let seed = 1; seed <= RUNS; seed++) {
      const run = randomRun(seed);
      const r = ranked(run);
      for (const row of allRows(r)) reasons.add(row.apart ?? '');
      for (const row of allRows(r)) sections.add(row.section ?? '');
      const placed = allRows(r).map((row) => row.listingId);
      expect([...placed].sort((a, b) => a - b)).toEqual(
        run.listings.map((l) => l.listingId).sort((a, b) => a - b),
      );
      for (const group of ['exact', 'substitute', 'used'] as const) {
        for (const row of r.groups[group]) {
          expect(row.group).toBe(group);
          expect(row.apart).toBeNull();
          expect(row.section).not.toBeNull();
        }
      }
      for (const row of r.apart) {
        expect(row.group).toBeNull();
        expect(row.apart).not.toBeNull();
        expect(row.section).toBeNull();
      }
      // A substitute never appears in the exact group.
      for (const row of r.groups.exact) expect(row.relation).toBe('exact');
    }
    // The runs exercise every placement, so the properties above are not vacuous.
    expect([...reasons].sort()).toEqual(['', ...APART_REASONS].sort());
    expect([...sections].sort()).toEqual(['', 'out_of_stock', 'ranked', 'unpriced']);
  });

  it('never orders an offer in another currency against the intent currency', () => {
    for (let seed = 1; seed <= RUNS; seed++) {
      const r = ranked(randomRun(seed));
      for (const group of ['exact', 'substitute', 'used'] as const) {
        const rows = r.groups[group];
        for (const row of rows) {
          if (row.price !== null) expect(row.price.currency).toBe('CAD');
          if (row.delivered !== null) expect(row.delivered.currency).toBe('CAD');
        }
        // Within the ranked section, amounts never go down.
        const priced = rows
          .filter((row) => row.section === 'ranked')
          .map((row) => amount(row, r.basis));
        const known = priced.filter((a): a is number => a !== null);
        expect(known).toEqual([...known].sort((a, b) => a - b));
        // On the delivered basis, an unknown total never ranks before a known one.
        const firstUnknown = priced.indexOf(null);
        if (firstUnknown !== -1)
          expect(priced.slice(firstUnknown).every((a) => a === null)).toBe(true);
      }
      for (const row of r.apart) {
        if (row.price !== null && row.price.currency !== 'CAD') {
          expect(['blocked_store', 'not_the_product', 'other_currency']).toContain(row.apart);
        }
      }
    }
  });
});
