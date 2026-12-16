// S§5.5 in a search result: the outlier rule with the store as the unit of evidence (PR 73, fourth
// round). The alert sweep and judgeDeal keep the plain rule of prices/outlier.ts; this module uses
// only its share, `outlierThresholdBp`, and the doubled-median arithmetic of prices/common.ts.
//
// For a listing L with price p at store S, in one comparison set (rank.ts builds the sets):
// - Witnesses. L buyable (in stock or of unknown stock): the buyable listings of other stores; only
//   when no other store has one, the out-of-stock listings of other stores, as weak witnesses. L
//   out of stock: every listing of another store. No witness: L is not judged. A listing is never
//   judged against its own store's listings.
// - t = outlierThresholdBp(witness stores + 1), the +1 being S: stores, not listings, so a store
//   that lists its product again cannot move another store's share from 50% to 60%.
// - (a) the plain test against the witnesses: p × 20,000 < t × (twice the median of the witness
//   listings' prices). The median is over listings, as the plain rule takes "the others"; (c)'s
//   counts of stores are the guard against one store's duplicates.
// - (b) above = stores with a witness q × t > p (q above L's bound p ÷ t); agree = stores with a
//   witness q × t ≤ p and p × t ≤ q (each within the other's band). A store can count in both.
// - (c) agree 0: above ≥ 1, or ≥ 2 with weak witnesses. agree ≥ 1: above > agree + 1 (more stores
//   above than stores at this price, S included), and above ≥ 2 with weak witnesses.
// L is set apart exactly when (a) and (c) hold. Integers only: BigInt where a product can pass
// 2^53. O(n log n) for n offers: one sort per pool, the witnesses' median found by skipping S's
// positions, `above` by binary search over the stores' dearest prices, and `agree` (distinct stores
// in a price range) by one offline pass with a Fenwick tree per pool.
import type { MinorUnitCurrency, Money } from '@agentic-dasher/shared';
import { medianHalfUp } from '../prices/common.ts';
import { type OutlierRule, outlierThresholdBp } from '../prices/outlier.ts';

/** One offer of a comparison set. */
export interface OutlierOffer {
  readonly storeId: number;
  /** The verified item price in minor units: a non-negative safe integer. */
  readonly price: number;
  /** Read out of stock; in stock and unknown stock are buyable. */
  readonly out: boolean;
}

/** The search result's outlier decision on one row: the decision and its figures, no ids. */
export interface SearchOutlier {
  readonly outlier: boolean;
  /** The plain rule's share for the witness stores and the row's own: 6000 or 5000. */
  readonly thresholdBp: OutlierRule['thresholdBp'];
  /** The median of the witness listings' prices, rounded half up for display. */
  readonly median: Money;
  /** The smallest price that passes the plain test (a): under it, (a) holds. */
  readonly threshold: Money;
  /** Witness listings. */
  readonly witnesses: number;
  /** Distinct stores among them. */
  readonly witnessStores: number;
  /** Stores with a witness above the row's bound (price ÷ share). */
  readonly above: number;
  /** Stores with a witness that agrees with the row's price. */
  readonly agree: number;
  /** The witnesses are out-of-stock listings judging a buyable row: no other store has one. */
  readonly weak: boolean;
}

const MAX = BigInt(Number.MAX_SAFE_INTEGER);

/** Some offers, by price ascending, with each store's positions and dearest price. */
interface Pool {
  readonly prices: readonly number[];
  readonly stores: readonly number[];
  /** Each store's positions in `prices`, ascending. */
  readonly positions: ReadonlyMap<number, readonly number[]>;
  /** Each store's dearest price, ascending. */
  readonly maxima: readonly number[];
  /** The witnesses' figures per excluded store, computed once. */
  readonly witnessesOf: Map<number, Witnesses | null>;
}

interface Witnesses {
  readonly count: number;
  readonly stores: number;
  readonly bp: bigint;
  readonly twice: bigint;
}

function makePool(offers: readonly OutlierOffer[]): Pool {
  const order = [...offers].sort((a, b) => a.price - b.price);
  const positions = new Map<number, number[]>();
  for (const [i, o] of order.entries()) {
    const at = positions.get(o.storeId) ?? [];
    positions.set(o.storeId, at);
    at.push(i);
  }
  const prices = order.map((o) => o.price);
  const maxima = [...positions.values()]
    .map((at) => prices[at[at.length - 1] as number] as number)
    .sort((a, b) => a - b);
  return { prices, stores: order.map((o) => o.storeId), positions, maxima, witnessesOf: new Map() };
}

/** The r-th smallest price (from 0) of the pool without the excluded positions (ascending). */
function rankedPrice(pool: Pool, excluded: readonly number[], r: number): bigint {
  let index = r;
  for (const p of excluded) {
    if (p <= index) index++;
    else break;
  }
  return BigInt(pool.prices[index] as number);
}

/** The pool without store S's offers: its size, stores, share and doubled median; null if empty. */
function witnessesOf(pool: Pool, storeId: number): Witnesses | null {
  const known = pool.witnessesOf.get(storeId);
  if (known !== undefined) return known;
  const excluded = pool.positions.get(storeId) ?? [];
  const count = pool.prices.length - excluded.length;
  const stores = pool.positions.size - (excluded.length > 0 ? 1 : 0);
  let w: Witnesses | null = null;
  if (count > 0) {
    // As twiceMedian: the middle value doubled for an odd count, the two middle ones summed.
    const upper = rankedPrice(pool, excluded, Math.floor(count / 2));
    const twice = count % 2 === 1 ? 2n * upper : rankedPrice(pool, excluded, count / 2 - 1) + upper;
    w = { count, stores, bp: BigInt(outlierThresholdBp(stores + 1)), twice };
  }
  pool.witnessesOf.set(storeId, w);
  return w;
}

/** The first index whose value is greater than `x` (values ascending). */
function upperBound(values: readonly number[], x: number): number {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((values[mid] as number) <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The first index whose value is at least `x` (values ascending). */
function lowerBound(values: readonly number[], x: number): number {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((values[mid] as number) < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** An offer judged, before its agreeing stores are counted. */
type Judged = Omit<SearchOutlier, 'outlier' | 'agree'> & { readonly under: boolean };

/** A question for the agree pass: stores with a price at positions from..to, S left out. */
interface AgreeQuery {
  readonly offer: number;
  readonly from: number;
  readonly to: number;
  readonly storeId: number;
}

/**
 * Distinct stores with an offer at positions from..to of the pool, for every query, store S's own
 * left out: a position counts when the previous position of its store is before `from`.
 */
function agreeCounts(pool: Pool, queries: readonly AgreeQuery[]): Map<number, number> {
  const n = pool.prices.length;
  const previous = new Int32Array(n);
  const last = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    const store = pool.stores[i] as number;
    previous[i] = last.get(store) ?? -1;
    last.set(store, i);
  }
  const byPrevious = Array.from({ length: n }, (_, i) => i).sort(
    (a, b) => (previous[a] as number) - (previous[b] as number),
  );
  const tree = new Int32Array(n + 1);
  const add = (i: number) => {
    for (let k = i + 1; k <= n; k += k & -k) tree[k] = (tree[k] as number) + 1;
  };
  const sum = (i: number) => {
    let s = 0;
    for (let k = i; k > 0; k -= k & -k) s += tree[k] as number;
    return s;
  };
  const counts = new Map<number, number>();
  let next = 0;
  for (const q of [...queries].sort((a, b) => a.from - b.from)) {
    while (next < n && (previous[byPrevious[next] as number] as number) < q.from) {
      add(byPrevious[next] as number);
      next++;
    }
    let count = q.to >= q.from ? sum(q.to + 1) - sum(q.from) : 0;
    const own = pool.positions.get(q.storeId) ?? [];
    const first = own[lowerBound(own, q.from)];
    if (first !== undefined && first <= q.to) count--;
    counts.set(q.offer, count);
  }
  return counts;
}

/**
 * The search result's outlier decision for each offer of one comparison set, in the order given;
 * null for an offer with no witness (not judged).
 */
export function judgeOutliers(
  offers: readonly OutlierOffer[],
  currency: MinorUnitCurrency,
): readonly (SearchOutlier | null)[] {
  const all = makePool(offers);
  const buyable = makePool(offers.filter((o) => !o.out));
  const outOfStock = makePool(offers.filter((o) => o.out));
  const money = (amountMinor: number): Money => ({ amountMinor, currency });
  const partial: (Judged | null)[] = [];
  const queries = new Map<Pool, AgreeQuery[]>();
  for (const [i, o] of offers.entries()) {
    let pool = all;
    let weak = false;
    if (!o.out) {
      const own = buyable.positions.has(o.storeId) ? 1 : 0;
      if (buyable.positions.size > own) pool = buyable;
      else {
        pool = outOfStock;
        weak = true;
      }
    }
    const w = witnessesOf(pool, o.storeId);
    if (w === null) {
      partial.push(null);
      continue;
    }
    const p = BigInt(o.price);
    // q is above the bound ⇔ q × bp > p × 10,000 ⇔ q > hi; it agrees ⇔ lo ≤ q ≤ hi.
    const hiBig = (p * 10_000n) / w.bp;
    const hi = Number(hiBig > MAX ? MAX : hiBig);
    const lo = Number((p * w.bp + 9_999n) / 10_000n);
    const ownMax = pool.positions.get(o.storeId);
    const ownAbove =
      ownMax !== undefined && (pool.prices[ownMax[ownMax.length - 1] as number] as number) > hi;
    const above = pool.maxima.length - upperBound(pool.maxima, hi) - (ownAbove ? 1 : 0);
    const list = queries.get(pool) ?? [];
    queries.set(pool, list);
    list.push({
      offer: i,
      from: lowerBound(pool.prices, lo),
      to: upperBound(pool.prices, hi) - 1,
      storeId: o.storeId,
    });
    const scaled = w.bp * w.twice;
    partial.push({
      under: p * 20_000n < scaled,
      thresholdBp: Number(w.bp) as OutlierRule['thresholdBp'],
      median: money(medianHalfUp(w.twice)),
      threshold: money(Number((scaled + 19_999n) / 20_000n)),
      witnesses: w.count,
      witnessStores: w.stores,
      above,
      weak,
    });
  }
  const agree = new Map<number, number>();
  for (const [pool, list] of queries) {
    for (const [offer, count] of agreeCounts(pool, list)) agree.set(offer, count);
  }
  return partial.map((x, i) => {
    if (x === null) return null;
    const { under, above, weak, ...figures } = x;
    const agreeing = agree.get(i) ?? 0;
    // Rule 3(c) as ruled; with agree ≥ 1, above > agree + 1 already makes above ≥ 3, so the weak
    // clause there never decides (an equivalent mutant), and is kept to read as the rule does.
    const contradicted =
      agreeing === 0 ? above >= (weak ? 2 : 1) : above > agreeing + 1 && (!weak || above >= 2);
    return { outlier: under && contradicted, ...figures, above, agree: agreeing, weak };
  });
}
