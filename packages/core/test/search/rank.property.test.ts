// Property tests of rankResult over seeded random runs: the order does not depend on the input
// order, groups hold what they say, currencies never meet, and the headline is the cheapest offer
// that meets every headline condition.
import {
  AVAILABILITIES,
  CONDITIONS,
  type Condition,
  MATCH_RELATIONS,
  TRUST_TIERS,
} from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import {
  APART_REASONS,
  type PriceBasis,
  type RankIntent,
  type RankListing,
  type ResultRow,
  rankResult,
  type SearchResult,
} from '../../src/index.ts';
import { generator, INTENT, pick, shuffle } from './fixtures.ts';

const RUNS = 400;

function randomRun(seed: number): {
  intent: RankIntent;
  listings: RankListing[];
  basis: PriceBasis;
} {
  const rand = generator(seed);
  const n = rand(14);
  const listings: RankListing[] = [];
  for (let i = 0; i < n; i++) {
    const id = seed * 100 + i + 1;
    // Half the listings are clean (exact, new, known store, CAD, in stock, retail) but for their
    // price and delivered total, so qualifying offers compete with each other, not only with noise.
    const clean = rand(2) === 0;
    const currency = clean
      ? 'CAD'
      : pick(rand, ['CAD', 'CAD', 'CAD', 'CAD', 'USD', 'EUR', 'unknown'] as const);
    const effective =
      currency === 'unknown' || rand(8) === 0 ? null : pick(rand, [0, 900, 1000, 1000, 1200, 4000]);
    const landed =
      effective === null || rand(2) === 0 ? null : effective + pick(rand, [0, 100, 200]);
    const random: RankListing = {
      listingId: id,
      storeId: 1 + rand(6),
      host: pick(rand, ['a.example.ca', 'b.example.ca', 'c.example.com']),
      channel: rand(6) === 0 ? 'marketplace' : 'retail',
      condition: pick(rand, ['new', 'new', 'new', ...CONDITIONS]),
      trustTier: pick(rand, ['known', 'known', ...TRUST_TIERS]),
      verdict:
        rand(8) === 0
          ? null
          : {
              relation: pick(rand, ['exact', 'exact', 'exact', ...MATCH_RELATIONS]),
              decidedBy: pick(rand, ['identifier', 'rules', 'model', 'person'] as const),
            },
      observation:
        rand(9) === 0
          ? null
          : {
              id: id + 1_000_000,
              observedAt: pick(rand, ['2026-12-08T10:00:00.000Z', '2026-12-08T09:00:00.000Z']),
              currency,
              effective,
              landed,
              availability: pick(rand, ['in', 'in', ...AVAILABILITIES]),
            },
    };
    listings.push(
      clean && random.observation !== null
        ? {
            ...random,
            channel: 'retail',
            condition: 'new',
            trustTier: 'known',
            verdict: { relation: 'exact', decidedBy: 'rules' },
            observation: { ...random.observation, availability: 'in' },
          }
        : random,
    );
  }
  const conditions = pick<Condition[]>(rand, [
    ['new'],
    ['new'],
    ['new', 'refurbished'],
    ['used_good', 'refurbished'],
  ]);
  const intent: RankIntent = {
    ...INTENT,
    conditions,
    budget: rand(3) === 0 ? { amountMinor: pick(rand, [1000, 1200]), currency: 'CAD' } : null,
  };
  return { intent, listings, basis: rand(3) === 0 ? 'delivered' : 'item' };
}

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

  it('headlines the cheapest offer that meets every condition, or none', () => {
    let headlines = 0;
    for (let seed = 1; seed <= RUNS; seed++) {
      const run = randomRun(seed);
      const r = ranked(run);
      const rows = allRows(r);
      const qualifying = rows.filter((row) => row.exclusions.length === 0);
      if (r.headline === null) {
        expect(qualifying).toEqual([]);
        expect(r.noHeadline).toBe(run.listings.length === 0 ? 'no_listings' : 'none_qualifies');
        continue;
      }
      headlines++;
      expect(r.noHeadline).toBeNull();
      const head = rows.find((row) => row.listingId === r.headline?.listingId);
      const input = run.listings.find((l) => l.listingId === r.headline?.listingId);
      if (head === undefined || input === undefined) throw new Error('headline not found');
      // Every headline condition, checked from the input.
      expect(input.verdict?.relation).toBe('exact');
      expect(input.observation?.currency).toBe('CAD');
      expect(input.observation?.effective).not.toBeNull();
      expect(input.observation?.availability).not.toBe('out');
      expect(['known', 'unverified']).toContain(input.trustTier);
      expect(input.channel).toBe('retail');
      expect(input.condition).not.toBe('unknown');
      expect(run.intent.conditions).toContain(input.condition);
      if (run.intent.budget !== null) {
        expect(input.observation?.effective ?? 0).toBeLessThanOrEqual(
          run.intent.budget.amountMinor,
        );
      }
      if (run.basis === 'delivered') expect(input.observation?.landed).not.toBeNull();
      expect(head.outlier?.outlier ?? false).toBe(false);
      // No cheaper qualifying offer exists.
      const headAmount = amount(head, r.basis) ?? -1;
      for (const row of qualifying) {
        expect(amount(row, r.basis) ?? -1).toBeGreaterThanOrEqual(headAmount);
      }
      expect(r.headline.qualifiedStores).toBe(new Set(qualifying.map((q) => q.storeId)).size);
    }
    // The generator must exercise both outcomes.
    expect(headlines).toBeGreaterThan(RUNS / 10);
    expect(headlines).toBeLessThan(RUNS);
  });
});
