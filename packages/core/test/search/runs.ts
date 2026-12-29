// The seeded random runs of the rankResult property tests.
import {
  AVAILABILITIES,
  CONDITIONS,
  type Condition,
  MATCH_RELATIONS,
  TRUST_TIERS,
} from '@agentic-dasher/shared';
import type {
  PriceBasis,
  RankIntent,
  RankListing,
  ResultRow,
  SearchResult,
} from '../../src/index.ts';
import { generator, INTENT, pick } from './fixtures.ts';

/**
 * Every condition but `used`, which the frozen copies of main do not know: the runs they are compared
 * on stay the ones they were. rank.used.test.ts has the runs with it.
 */
const KNOWN_TO_MAIN = CONDITIONS.filter((c) => c !== 'used');

export function randomRun(seed: number): {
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
      condition: pick(rand, ['new', 'new', 'new', ...KNOWN_TO_MAIN]),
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
              // One in 30 is not a S§4 instant: that listing is set apart as invalid_listing.
              observedAt:
                rand(30) === 0
                  ? '2026-12-08 10:00'
                  : pick(rand, ['2026-12-08T10:00:00.000Z', '2026-12-08T09:00:00.000Z']),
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

export const allRows = (r: SearchResult): ResultRow[] => [
  ...r.groups.exact,
  ...r.groups.substitute,
  ...r.groups.used,
  ...r.apart,
];

/**
 * What the ranking compares before a tie-break, of one row: two rows with one key tie. The group is
 * not in it, since the headline is the first row of any group. On the delivered basis two rows with
 * one delivered total tie whatever their item prices.
 */
export const tieKeyOn =
  (basis: PriceBasis) =>
  (row: ResultRow): string => {
    const { apart, price, delivered, availability, trustTier } = row;
    const total = basis === 'delivered' && availability !== 'out' && delivered !== null;
    const amounts = [price?.currency, total ? null : price?.amountMinor, delivered?.amountMinor];
    return JSON.stringify([
      apart,
      ...amounts,
      availability,
      trustTier,
      row.condition === 'unknown',
    ]);
  };

/** Whether two rows of the result tie; with `mixed`, a page-stated new row and one of another condition. */
export function hasTie(result: SearchResult, mixed = false): boolean {
  const rows = allRows(result);
  const key = tieKeyOn(result.basis);
  const differ = (a: ResultRow, b: ResultRow) =>
    !mixed || (a.condition === 'new') !== (b.condition === 'new');
  return rows.some((a, i) => rows.slice(i + 1).some((b) => key(a) === key(b) && differ(a, b)));
}
