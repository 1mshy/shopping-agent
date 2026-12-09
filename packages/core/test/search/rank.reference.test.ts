// An independent reference for the headline (review round 1, item 11; after the reviewer's
// brute-force check of PR 70). It recomputes from the input listings and the spec's sentences
// alone, and never reads a row's exclusions or outlier decision, which offers qualify, which are
// outliers, which is lowest, how many stores qualified and who the deal peers are, on both bases.
import { describe, expect, it } from 'vitest';
import {
  dealPeers,
  type PriceBasis,
  type RankIntent,
  type RankListing,
  type ResultRow,
  rankResult,
  type SearchResult,
} from '../../src/index.ts';
import { generator, INTENT, pick, shuffle } from './fixtures.ts';

const RUNS = 12_000;
const CONDS = ['new', 'open_box', 'refurbished', 'used_like_new', 'used_good', 'unknown'] as const;
const RELS = [
  'exact',
  'variant',
  'bundle',
  'accessory_or_part',
  'other_model',
  'other_line',
  'unknown',
] as const;
const TIERS = ['known', 'unverified', 'caution', 'blocked'] as const;

function randomRun(seed: number) {
  const rand = generator(seed);
  const n = rand(16);
  const listings: RankListing[] = [];
  for (let i = 0; i < n; i++) {
    const id = pick(rand, [1, 2, 9, 10, 11, 100]) * 1000 + seed * 50 + i;
    const currency = pick(rand, ['CAD', 'CAD', 'CAD', 'CAD', 'USD', 'JPY', 'unknown'] as const);
    const effective =
      currency === 'unknown' || rand(7) === 0
        ? null
        : pick(rand, [0, 1, 500, 999, 1000, 1000, 1001, 1200, 2000]);
    const landed =
      effective === null || rand(2) === 0 ? null : effective + pick(rand, [0, 0, 1, 300]);
    listings.push({
      listingId: id,
      storeId: 1 + rand(4),
      host: pick(rand, ['a.ca', 'a.ca', 'b.ca']),
      channel: rand(5) === 0 ? 'marketplace' : 'retail',
      condition: pick(rand, ['new', 'new', 'new', ...CONDS]),
      trustTier: pick(rand, ['known', 'known', ...TIERS]),
      verdict:
        rand(8) === 0
          ? null
          : { relation: pick(rand, ['exact', 'exact', 'exact', ...RELS]), decidedBy: 'rules' },
      observation:
        rand(9) === 0
          ? null
          : {
              id: id + 7_000_000,
              observedAt: pick(rand, ['2026-12-08T10:00:00.000Z', '2026-12-08T10:00:00.500Z']),
              currency,
              effective,
              landed,
              availability: pick(rand, ['in', 'in', 'unknown', 'out'] as const),
            },
    });
  }
  const conditions = pick(rand, [
    ['new'],
    ['new', 'refurbished'],
    ['used_good'],
    ['new', 'unknown'],
  ] as const);
  const intent: RankIntent = {
    ...INTENT,
    conditions: [...conditions],
    budget: rand(3) === 0 ? { amountMinor: pick(rand, [999, 1000, 1001]), currency: 'CAD' } : null,
  };
  const basis: PriceBasis = rand(2) === 0 ? 'delivered' : 'item';
  return { intent, listings, basis };
}

/**
 * S§5.5: among exact listings in one currency, condition and market, a price under 60% of the
 * median of the others (50% with 2-3 listings) is an outlier. The project's reading: retail and
 * marketplace listings are judged apart; a new listing against the new ones; a listing of unknown
 * condition against the new and unknown ones together. Leave-one-out medians, strict "under".
 */
function refOutliers(intent: RankIntent, listings: readonly RankListing[]): Set<number> {
  const eligible = listings.filter((l) => {
    const o = l.observation;
    return (
      l.verdict?.relation === 'exact' &&
      l.trustTier !== 'blocked' &&
      o !== null &&
      o.currency === intent.currency &&
      o.effective !== null &&
      o.availability !== 'out'
    );
  });
  const out = new Set<number>();
  for (const x of eligible) {
    const set = eligible.filter(
      (y) =>
        y.channel === x.channel &&
        (x.condition === 'unknown'
          ? y.condition === 'new' || y.condition === 'unknown'
          : y.condition === x.condition),
    );
    if (set.length < 2) continue;
    const others = set
      .filter((y) => y !== x)
      .map((y) => BigInt(y.observation?.effective ?? 0))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const m = others.length;
    const twice =
      m % 2 === 1
        ? 2n * (others[(m - 1) / 2] as bigint)
        : (others[m / 2 - 1] as bigint) + (others[m / 2] as bigint);
    const share = set.length >= 4 ? 6n : 5n;
    // price < share/10 × twice/2  ⇔  20 × price < share × twice
    if (20n * BigInt(x.observation?.effective ?? 0) < share * twice) out.add(x.listingId);
  }
  return out;
}

/** The headline conditions, from the brief and S§5.4-5.5, on the input alone. */
function qualifies(
  l: RankListing,
  intent: RankIntent,
  basis: PriceBasis,
  outliers: Set<number>,
): boolean {
  const o = l.observation;
  if (o === null || l.verdict?.relation !== 'exact') return false;
  if (l.trustTier !== 'known' && l.trustTier !== 'unverified') return false;
  if (l.channel !== 'retail') return false;
  if (o.currency !== intent.currency || o.effective === null) return false;
  if (o.availability === 'out') return false;
  if (l.condition === 'unknown' || !intent.conditions.includes(l.condition)) return false;
  if (intent.budget !== null && o.effective > intent.budget.amountMinor) return false;
  if (basis === 'delivered' && o.landed === null) return false;
  return !outliers.has(l.listingId);
}

const allRows = (r: SearchResult): ResultRow[] => [
  ...r.groups.exact,
  ...r.groups.substitute,
  ...r.groups.used,
  ...r.apart,
];

describe('rankResult against an independent reference', () => {
  it('agrees on qualifying offers, outliers, the headline, its stores and its deal peers', () => {
    let heads = 0;
    let none = 0;
    let outlierRuns = 0;
    const failures: string[] = [];
    for (let seed = 1; seed <= RUNS; seed++) {
      const run = randomRun(seed);
      const r = rankResult(run);
      if (!r.ok) {
        failures.push(`seed ${seed}: refused ${r.refusal.code} ${r.refusal.detail}`);
        continue;
      }
      const res = r.value;
      const outliers = refOutliers(run.intent, run.listings);
      if (outliers.size > 0) outlierRuns++;
      const q = run.listings.filter((l) => qualifies(l, run.intent, run.basis, outliers));
      const amount = (l: RankListing) =>
        (run.basis === 'delivered' ? l.observation?.landed : l.observation?.effective) as number;
      for (const row of allRows(res)) {
        const l = run.listings.find((x) => x.listingId === row.listingId) as RankListing;
        if ((row.exclusions.length === 0) !== qualifies(l, run.intent, run.basis, outliers)) {
          failures.push(`seed ${seed}: listing ${row.listingId} ${row.exclusions} vs reference`);
        }
        if (row.exclusions.includes('outlier') !== outliers.has(row.listingId)) {
          failures.push(`seed ${seed}: listing ${row.listingId} outlier vs reference`);
        }
      }
      for (const g of ['exact', 'substitute', 'used'] as const) {
        for (const row of res.groups[g]) {
          if (outliers.has(row.listingId))
            failures.push(`seed ${seed}: outlier ${row.listingId} in ${g}`);
        }
      }
      if (q.length === 0) {
        none++;
        if (res.headline !== null) failures.push(`seed ${seed}: headline though none qualifies`);
        continue;
      }
      heads++;
      if (res.headline === null) {
        failures.push(`seed ${seed}: no headline though ${q.length} qualify`);
        continue;
      }
      const h = run.listings.find((l) => l.listingId === res.headline?.listingId) as RankListing;
      if (!q.includes(h)) failures.push(`seed ${seed}: headline ${h.listingId} does not qualify`);
      const min = Math.min(...q.map(amount));
      if (amount(h) !== min) failures.push(`seed ${seed}: headline ${amount(h)}, lowest ${min}`);
      if (res.headline.qualifiedStores !== new Set(q.map((l) => l.storeId)).size) {
        failures.push(`seed ${seed}: qualifiedStores`);
      }
      const peers = q
        .filter((l) => l !== h && l.condition === h.condition)
        .map((l) => l.listingId)
        .sort((a, b) => a - b);
      const got = dealPeers(res, h.listingId).map((p) => p.listingId);
      if (JSON.stringify(got) !== JSON.stringify(peers)) failures.push(`seed ${seed}: deal peers`);
      if (seed % 10 === 0) {
        const p = rankResult({ ...run, listings: shuffle(generator(seed * 7 + 1), run.listings) });
        if (JSON.stringify(p) !== JSON.stringify(r)) failures.push(`seed ${seed}: permutation`);
      }
    }
    expect(failures.slice(0, 20)).toEqual([]);
    expect(heads).toBeGreaterThan(RUNS / 10);
    expect(none).toBeGreaterThan(RUNS / 10);
    expect(outlierRuns).toBeGreaterThan(RUNS / 50);
  });
});
