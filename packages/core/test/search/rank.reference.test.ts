// An independent reference for the headline, written from the spec's sentences and the rulings of
// PR 70's reviews, never from rank.ts: which offers qualify, which are outliers, which is lowest,
// how many stores qualified, who each qualifying row's deal peers are and whether "cheapest of N"
// can be claimed, on both bases. It reads a row's exclusions only to compare them.
import { describe, expect, it } from 'vitest';
import {
  dealPeers,
  judgeDeal,
  type PriceBasis,
  type RankIntent,
  type RankListing,
  type ResultRow,
  rankResult,
  type SearchResult,
} from '../../src/index.ts';
import { generator, INTENT, pick, shuffle } from './fixtures.ts';

const RUNS = 12_000;
const CONDS = ['new', 'refurbished', 'used_good', 'used_fair', 'unknown'] as const;
const RELS = ['exact', 'variant', 'accessory_or_part', 'other_model', 'unknown'] as const;
const TIERS = ['known', 'unverified', 'caution', 'blocked'] as const;
const BAD_TIME = '2026-12-08 10:00';

function randomRun(seed: number) {
  const rand = generator(seed);
  const n = rand(12);
  const listings: RankListing[] = [];
  for (let i = 0; i < n; i++) {
    const id = seed * 50 + i + 1;
    const currency = pick(rand, ['CAD', 'CAD', 'CAD', 'CAD', 'CAD', 'USD', 'unknown'] as const);
    const effective =
      currency === 'unknown' || rand(10) === 0
        ? null
        : pick(rand, [0, 100, 500, 900, 999, 1000, 1000, 1000, 1001, 1100, 1200]);
    const landed =
      effective === null || rand(3) === 0 ? null : effective + pick(rand, [0, 0, 1, 50, 300]);
    const listing: RankListing = {
      listingId: id,
      storeId: 1 + rand(5),
      host: pick(rand, ['a.ca', 'b.ca', 'c.com']),
      channel: rand(2) === 0 ? 'marketplace' : 'retail',
      condition: pick(rand, ['new', 'new', 'new', 'unknown', ...CONDS]),
      trustTier: pick(rand, ['known', 'known', 'known', 'known', ...TIERS]),
      verdict:
        rand(12) === 0
          ? null
          : {
              relation: pick(rand, ['exact', 'exact', 'exact', 'exact', 'exact', ...RELS]),
              decidedBy: 'rules',
            },
      observation:
        rand(12) === 0
          ? null
          : {
              id: id + 7_000_000,
              observedAt:
                rand(40) === 0
                  ? BAD_TIME
                  : pick(rand, ['2026-12-08T10:00:00.000Z', '2026-12-08T10:00:00.500Z']),
              currency,
              effective,
              landed,
              availability: pick(rand, ['in', 'in', 'in', 'unknown', 'out'] as const),
            },
    };
    // Half the listings are clean offers that differ only in price and delivered total, so
    // qualifying offers compete with each other and labels are reached, not only noise.
    const o = listing.observation;
    listings.push(
      rand(2) === 0 && o !== null && o.currency === 'CAD' && o.effective !== null
        ? {
            ...listing,
            channel: 'retail',
            condition: 'new',
            trustTier: 'known',
            verdict: { relation: 'exact', decidedBy: 'rules' },
            observation: {
              ...o,
              observedAt: '2026-12-08T10:00:00.000Z',
              availability: 'in',
              landed: o.landed ?? o.effective + 100,
            },
          }
        : listing,
    );
  }
  const conditions = pick(rand, [
    ['new'],
    ['new'],
    ['new', 'refurbished'],
    ['used_good'],
    ['new', 'unknown'],
  ] as const);
  const intent: RankIntent = {
    ...INTENT,
    conditions: [...conditions],
    budget: rand(4) === 0 ? { amountMinor: pick(rand, [999, 1000, 1001]), currency: 'CAD' } : null,
  };
  const basis: PriceBasis = rand(2) === 0 ? 'delivered' : 'item';
  return { intent, listings, basis };
}

const invalid = (l: RankListing) => l.observation?.observedAt === BAD_TIME;

/**
 * S§5.5 as ruled for PR 73's fifth round: the comparison set is the exact listings with a verified
 * price in the intent currency at a store not blocked, in stock or not, one set for new and
 * unstated conditions and one per other condition (retail and marketplace not told apart). Stores
 * are the voices, one price each. For a listing L at store S with price p:
 * - pool: L buyable (in stock or unknown): the buyable listings of other stores, else (no other
 *   store has one) their out-of-stock listings, and the pool is weak; L out of stock: every
 *   listing of another store; none: not judged;
 * - a store's price is its lowest in the pool; t: 60% with (pool stores + 1) ≥ 4, else 50%;
 * - m: the median of the pool's store prices;
 * - above: pool stores with q × t > p; agree: other stores with a listing of any stock in the set
 *   with q × t ≤ p and p × t ≤ q; far: m > 4p;
 * - set apart when p < t × m and: agree 0, not weak: above ≥ 1; agree 0, weak: above ≥ 2 and far;
 *   agree ≥ 1: far and above ≥ agree + 1, and above ≥ 2 when weak.
 */
function refOutliers(intent: RankIntent, listings: readonly RankListing[]): Set<number> {
  const conditionClass = (l: RankListing) =>
    l.condition === 'unknown' || l.condition === 'new' ? 'new_or_unstated' : l.condition;
  const eligible = listings.filter((l) => {
    const o = l.observation;
    return (
      !invalid(l) &&
      l.verdict?.relation === 'exact' &&
      l.trustTier !== 'blocked' &&
      o !== null &&
      o.currency === intent.currency &&
      o.effective !== null
    );
  });
  const isOut = (l: RankListing) => l.observation?.availability === 'out';
  const price = (l: RankListing) => BigInt(l.observation?.effective ?? 0);
  const out = new Set<number>();
  for (const x of eligible) {
    const elsewhere = eligible.filter(
      (y) => conditionClass(y) === conditionClass(x) && y.storeId !== x.storeId,
    );
    let pool = isOut(x) ? elsewhere : elsewhere.filter((y) => !isOut(y));
    const weak = !isOut(x) && pool.length === 0;
    if (weak) pool = elsewhere.filter(isOut);
    if (pool.length === 0) continue;
    const lowest = new Map<number, bigint>();
    for (const y of pool) {
      const q = price(y);
      const held = lowest.get(y.storeId);
      if (held === undefined || q < held) lowest.set(y.storeId, q);
    }
    const prices = [...lowest.values()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const k = prices.length;
    const bp = k + 1 >= 4 ? 6000n : 5000n;
    const twice =
      k % 2 === 1
        ? 2n * (prices[(k - 1) / 2] as bigint)
        : (prices[k / 2 - 1] as bigint) + (prices[k / 2] as bigint);
    const p = price(x);
    const above = prices.filter((q) => q * bp > p * 10_000n).length;
    const agree = new Set(
      elsewhere
        .filter((y) => price(y) * bp <= p * 10_000n && p * bp <= price(y) * 10_000n)
        .map((y) => y.storeId),
    ).size;
    const far = twice > 8n * p;
    const setApart =
      agree === 0
        ? weak
          ? above >= 2 && far
          : above >= 1
        : far && above >= agree + 1 && (!weak || above >= 2);
    if (p * 20_000n < bp * twice && setApart) out.add(x.listingId);
  }
  return out;
}

/**
 * Rulings D and E of review round 3, as PR 73's fourth round keeps them under its rule 6: the rows
 * that deny a qualifying row "cheapest of N" when cheaper than it: the other qualifying rows of its
 * condition and, for a new row, the qualifying rows of unstated condition (which may headline).
 */
function deniers(l: RankListing, q: readonly RankListing[]): RankListing[] {
  return q.filter(
    (y) =>
      y !== l &&
      (y.condition === l.condition || (l.condition === 'new' && y.condition === 'unknown')),
  );
}

/** The headline conditions, on the input alone. */
function qualifies(
  l: RankListing,
  intent: RankIntent,
  basis: PriceBasis,
  outliers: Set<number>,
): boolean {
  const o = l.observation;
  if (invalid(l) || o === null || l.verdict?.relation !== 'exact') return false;
  if (l.trustTier !== 'known' && l.trustTier !== 'unverified') return false;
  if (l.channel !== 'retail') return false;
  if (o.currency !== intent.currency || o.effective === null) return false;
  if (o.availability === 'out') return false;
  // Rule 6 of PR 73's fourth round: an unstated condition may headline when new was asked.
  const asked = l.condition === 'unknown' ? 'new' : l.condition;
  if (!intent.conditions.includes(asked)) return false;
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
  it('agrees on qualifying offers, outliers, the headline, its stores, peers and labels', () => {
    const reach = {
      headlines: 0,
      none: 0,
      deliveredHeadlines: 0,
      outliers: 0,
      marketplaceOutliers: 0,
      retailJudgedByMarketplace: 0,
      unknownConditionOutliers: 0,
      newJudgedWithUnknown: 0,
      invalidListings: 0,
      labelled: 0,
      denied: 0,
      outOfStockJudged: 0,
    };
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
      const byId = new Map(run.listings.map((l) => [l.listingId, l]));
      for (const id of outliers) {
        const l = byId.get(id) as RankListing;
        reach.outliers++;
        if (l.observation?.availability === 'out') reach.outOfStockJudged++;
        if (l.channel === 'marketplace') reach.marketplaceOutliers++;
        if (l.condition === 'unknown') reach.unknownConditionOutliers++;
        const set = run.listings.filter((y) => y !== l && y.verdict?.relation === 'exact');
        if (l.channel === 'retail' && set.some((y) => y.channel === 'marketplace')) {
          reach.retailJudgedByMarketplace++;
        }
        if (l.condition === 'new' && set.some((y) => y.condition === 'unknown')) {
          reach.newJudgedWithUnknown++;
        }
      }
      reach.invalidListings += run.listings.filter(invalid).length;
      const q = run.listings.filter((l) => qualifies(l, run.intent, run.basis, outliers));
      const amount = (l: RankListing) =>
        (run.basis === 'delivered' ? l.observation?.landed : l.observation?.effective) as number;
      for (const row of allRows(res)) {
        const l = byId.get(row.listingId) as RankListing;
        if ((row.exclusions.length === 0) !== q.includes(l)) {
          failures.push(`seed ${seed}: listing ${row.listingId} ${row.exclusions} vs reference`);
        }
        if (row.exclusions.includes('outlier') !== outliers.has(row.listingId)) {
          failures.push(`seed ${seed}: listing ${row.listingId} outlier vs reference`);
        }
        if ((row.apart === 'invalid_listing') !== invalid(l)) {
          failures.push(`seed ${seed}: listing ${row.listingId} invalid vs reference`);
        }
      }
      for (const g of ['exact', 'substitute', 'used'] as const) {
        for (const row of res.groups[g]) {
          if (outliers.has(row.listingId)) failures.push(`seed ${seed}: outlier in ${g}`);
        }
      }
      // Every qualifying row: its peers, and "cheapest of N" only when nothing cheaper qualifies.
      // Since review round 3 (rulings D and E), a row with a cheaper denier is given only the
      // peers cheaper than it, so that judgeDeal cannot label it whatever their age.
      for (const l of q) {
        // A row of unstated condition gets no peers (round 4, ruling on question 1).
        const peers =
          l.condition === 'unknown' ? [] : q.filter((y) => y !== l && y.condition === l.condition);
        const denied = deniers(l, q).some((y) => amount(y) < amount(l));
        if (denied) reach.denied++;
        const got = dealPeers(res, l.listingId);
        const want = peers
          .filter((y) => !denied || amount(y) < amount(l))
          .map((y) => [y.listingId, amount(y)])
          .sort((a, b) => (a[0] as number) - (b[0] as number));
        if (JSON.stringify(got.map((p) => [p.listingId, p.effective])) !== JSON.stringify(want)) {
          failures.push(`seed ${seed}: peers of ${l.listingId}`);
        }
        const judged = judgeDeal({
          now: '2026-12-08T12:00:00.000Z',
          listing: {
            listingId: l.listingId,
            storeId: l.storeId,
            currency: 'CAD',
            condition: l.condition,
            market: 'CA',
          },
          history: [
            {
              id: l.observation?.id ?? 0,
              observedAt: l.observation?.observedAt ?? '',
              effective: amount(l),
              currency: 'CAD',
              availability: l.observation?.availability ?? 'unknown',
            },
          ],
          peers: got,
        });
        if (!judged.ok) {
          failures.push(`seed ${seed}: judgeDeal refused ${judged.refusal.code}`);
          continue;
        }
        if (judged.value.label === 'cheapest_of_n') {
          reach.labelled++;
          if (denied) {
            failures.push(`seed ${seed}: ${l.listingId} labelled cheapest beside a cheaper offer`);
          }
          const stores = new Set([l, ...peers].map((y) => y.storeId)).size;
          if (judged.value.cheapestOfN?.storeCount !== stores) {
            failures.push(`seed ${seed}: N of ${l.listingId}`);
          }
        }
      }
      if (q.length === 0) {
        reach.none++;
        if (res.headline !== null) failures.push(`seed ${seed}: headline though none qualifies`);
        continue;
      }
      reach.headlines++;
      if (run.basis === 'delivered') reach.deliveredHeadlines++;
      if (res.headline === null) {
        failures.push(`seed ${seed}: no headline though ${q.length} qualify`);
        continue;
      }
      const h = byId.get(res.headline.listingId) as RankListing;
      if (!q.includes(h)) failures.push(`seed ${seed}: headline ${h.listingId} does not qualify`);
      const min = Math.min(...q.map(amount));
      if (amount(h) !== min) failures.push(`seed ${seed}: headline ${amount(h)}, lowest ${min}`);
      // At equal price an offer that states its condition wins over an unstated one (rule 6).
      if (
        h.condition === 'unknown' &&
        q.some((y) => amount(y) === min && y.condition !== 'unknown')
      ) {
        failures.push(`seed ${seed}: an unstated condition won a tie`);
      }
      if (res.headline.condition !== h.condition) failures.push(`seed ${seed}: headline condition`);
      if (res.headline.qualifiedStores !== new Set(q.map((l) => l.storeId)).size) {
        failures.push(`seed ${seed}: qualifiedStores`);
      }
      if (seed % 10 === 0) {
        const p = rankResult({ ...run, listings: shuffle(generator(seed * 7 + 1), run.listings) });
        if (JSON.stringify(p) !== JSON.stringify(r)) failures.push(`seed ${seed}: permutation`);
      }
    }
    expect(failures.slice(0, 20)).toEqual([]);
    // Floors that fail if the generator stops reaching a case, at about 60% of what it reaches
    // now (of 12,000 runs, after PR 73's fourth round: headlines 6659, none 5341, on the
    // delivered basis 3282, outliers 3698, marketplace outliers 423, retail outliers beside
    // marketplace listings 2513, unknown-condition outliers 267, new outliers beside
    // unknown-condition listings 1632, invalid listings 1075, rows labelled cheapest of N 3319,
    // rows denied the label by a cheaper row 5602, out-of-stock outliers 189). The outlier floor
    // went from 25% to 18% of the runs with the store-based rule, which sets fewer apart.
    expect(reach.headlines, JSON.stringify(reach)).toBeGreaterThan(RUNS * 0.4);
    expect(reach.none, JSON.stringify(reach)).toBeGreaterThan(RUNS * 0.3);
    expect(reach.deliveredHeadlines, JSON.stringify(reach)).toBeGreaterThan(RUNS * 0.2);
    expect(reach.outliers, JSON.stringify(reach)).toBeGreaterThan(RUNS * 0.18);
    expect(reach.marketplaceOutliers, JSON.stringify(reach)).toBeGreaterThan(RUNS * 0.025);
    expect(reach.retailJudgedByMarketplace, JSON.stringify(reach)).toBeGreaterThan(RUNS * 0.15);
    expect(reach.unknownConditionOutliers, JSON.stringify(reach)).toBeGreaterThan(RUNS * 0.015);
    expect(reach.newJudgedWithUnknown, JSON.stringify(reach)).toBeGreaterThan(RUNS * 0.1);
    expect(reach.invalidListings, JSON.stringify(reach)).toBeGreaterThan(RUNS * 0.05);
    expect(reach.labelled, JSON.stringify(reach)).toBeGreaterThan(RUNS * 0.2);
    expect(reach.denied, JSON.stringify(reach)).toBeGreaterThan(RUNS * 0.2);
    expect(reach.outOfStockJudged, JSON.stringify(reach)).toBeGreaterThan(RUNS * 0.01);
  });

  it('never labels a row "cheapest of N" beside a cheaper denier, whatever the reads’ ages', () => {
    // Review round 3, ruling D: judgeDeal leaves out a peer read over 7 days before now; the row a
    // stale cheaper one sits above must still not claim the label.
    const NOW = '2026-12-08T12:00:00.000Z';
    const AGES = [
      '2026-12-08T10:00:00.000Z',
      '2026-11-30T10:00:00.000Z',
      '2026-11-20T10:00:00.000Z',
    ];
    const failures: string[] = [];
    let staleDenied = 0;
    for (let seed = 1; seed <= 4_000; seed++) {
      const base = randomRun(seed);
      const rand = generator(seed * 13 + 5);
      const listings = base.listings.map((l) =>
        l.observation === null || invalid(l)
          ? l
          : { ...l, observation: { ...l.observation, observedAt: pick(rand, AGES) } },
      );
      const run = { ...base, listings };
      const r = rankResult(run);
      if (!r.ok) {
        failures.push(`seed ${seed}: refused`);
        continue;
      }
      const outliers = refOutliers(run.intent, listings);
      const q = listings.filter((l) => qualifies(l, run.intent, run.basis, outliers));
      const amount = (l: RankListing) =>
        (run.basis === 'delivered' ? l.observation?.landed : l.observation?.effective) as number;
      for (const l of q) {
        const cheaper = deniers(l, q).filter((y) => amount(y) < amount(l));
        if (cheaper.length > 0 && cheaper.every((y) => y.observation?.observedAt !== AGES[0])) {
          staleDenied++;
        }
        const judged = judgeDeal({
          now: NOW,
          listing: {
            listingId: l.listingId,
            storeId: l.storeId,
            currency: 'CAD',
            condition: l.condition,
            market: 'CA',
          },
          history: [
            {
              id: l.observation?.id ?? 0,
              observedAt: l.observation?.observedAt ?? '',
              effective: amount(l),
              currency: 'CAD',
              availability: l.observation?.availability ?? 'unknown',
            },
          ],
          peers: dealPeers(r.value, l.listingId),
        });
        if (!judged.ok) failures.push(`seed ${seed}: judgeDeal refused ${judged.refusal.code}`);
        else if (judged.value.label === 'cheapest_of_n' && cheaper.length > 0) {
          failures.push(`seed ${seed}: ${l.listingId} labelled beside ${cheaper.length} cheaper`);
        }
      }
    }
    expect(failures.slice(0, 10)).toEqual([]);
    // Rows whose every cheaper denier was read over 7 days before now: 959 of 4,000 runs.
    expect(staleDenied).toBeGreaterThan(575);
  });
});
