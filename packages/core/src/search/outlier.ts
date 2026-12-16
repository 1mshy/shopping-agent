// S§5.5 in a search result: the outlier rule with stores as the voices, one price each (PR 73,
// fifth round). The alert sweep and judgeDeal keep the plain rule of prices/outlier.ts; this
// module uses only its share, `outlierThresholdBp`, and the doubled-median arithmetic of
// prices/common.ts.
//
// For a listing L with price p at store S, in one comparison set (rank.ts builds the sets):
// - The contradiction pool. L buyable (in stock or of unknown stock): the buyable listings of
//   other stores; if no other store has one, the out-of-stock listings of other stores, and the
//   pool is weak. L out of stock: every listing of another store (not weak). No store in the pool:
//   L is not judged. A listing is never judged against its own store's listings.
// - A store's price in the pool is its lowest listing price there: one price per store, so a
//   store that lists its product again moves neither the median nor any count.
// - t = outlierThresholdBp(stores in the pool + 1), the +1 being S.
// - m = the median of the pool's store prices (twiceMedian's arithmetic, shown half up).
// - above = pool stores whose price q has q × t > p (above L's bound p ÷ t).
// - agree = other stores with at least one listing of any stock in the comparison set whose price
//   q has q × t ≤ p and p × t ≤ q (each within the other's band): an out-of-stock store backs a
//   price even when it cannot contradict one. A store can count in both.
// - far = m is more than 4 times p.
// L is set apart exactly when p × 20,000 < t × 2m and: agree 0 and not weak: above ≥ 1; agree 0
// and weak: above ≥ 2 and far; agree ≥ 1: far and above ≥ agree + 1 (and above ≥ 2 when weak).
// Integers only: BigInt where a product can pass 2^53. O(n log n) for n offers: one sort per
// pool, the median found by skipping S's price, `above` by binary search over the store prices,
// and `agree` (distinct stores in a price range) by one offline pass with a Fenwick tree.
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
  /** The plain rule's share for the pool's stores and the row's own: 6000 or 5000. */
  readonly thresholdBp: OutlierRule['thresholdBp'];
  /** The median of the pool's store prices (each store's lowest), rounded half up for display. */
  readonly median: Money;
  /** The smallest price not under the share of the median. */
  readonly threshold: Money;
  /** Stores in the contradiction pool. */
  readonly poolStores: number;
  /** Pool stores whose price is above the row's bound (price ÷ share). */
  readonly above: number;
  /** Other stores, of any stock, with a listing within the row's band. */
  readonly agree: number;
  /** The pool is out-of-stock listings judging a buyable row: no other store has a buyable one. */
  readonly weak: boolean;
  /** The median is more than 4 times the row's price: beyond a believable step. */
  readonly far: boolean;
}

const MAX = BigInt(Number.MAX_SAFE_INTEGER);

/** One price per store (its lowest), ascending, and where each store's price sits. */
interface StorePool {
  readonly prices: readonly number[];
  readonly indexOf: ReadonlyMap<number, number>;
  /** The pool's figures without one store, computed once per store. */
  readonly without: Map<number, PoolFigures | null>;
}

interface PoolFigures {
  /** Stores in the pool, the excluded one left out. */
  readonly stores: number;
  /** The excluded store's position in `prices`, or -1. */
  readonly excluded: number;
  readonly bp: bigint;
  readonly twice: bigint;
}

function storePool(offers: readonly OutlierOffer[]): StorePool {
  const lowest = new Map<number, number>();
  for (const o of offers) {
    const held = lowest.get(o.storeId);
    if (held === undefined || o.price < held) lowest.set(o.storeId, o.price);
  }
  const order = [...lowest.entries()].sort((a, b) => a[1] - b[1]);
  const indexOf = new Map<number, number>();
  for (const [i, [store]] of order.entries()) indexOf.set(store, i);
  return { prices: order.map(([, price]) => price), indexOf, without: new Map() };
}

/** The r-th smallest store price (from 0), the excluded position skipped. */
function rankedPrice(pool: StorePool, excluded: number, r: number): bigint {
  const index = excluded >= 0 && excluded <= r ? r + 1 : r;
  return BigInt(pool.prices[index] as number);
}

/** The pool without store S: its store count, share and doubled median; null if no store is left. */
function figuresWithout(pool: StorePool, storeId: number): PoolFigures | null {
  const known = pool.without.get(storeId);
  if (known !== undefined) return known;
  const excluded = pool.indexOf.get(storeId) ?? -1;
  const stores = pool.prices.length - (excluded >= 0 ? 1 : 0);
  let f: PoolFigures | null = null;
  if (stores > 0) {
    // As twiceMedian: the middle value doubled for an odd count, the two middle ones summed.
    const upper = rankedPrice(pool, excluded, Math.floor(stores / 2));
    const twice =
      stores % 2 === 1 ? 2n * upper : rankedPrice(pool, excluded, stores / 2 - 1) + upper;
    f = { stores, excluded, bp: BigInt(outlierThresholdBp(stores + 1)), twice };
  }
  pool.without.set(storeId, f);
  return f;
}

/** Every listing of the set by price ascending, with its store, for the agree pass. */
interface Listings {
  readonly prices: readonly number[];
  readonly stores: readonly number[];
  /** Each store's positions in `prices`, ascending. */
  readonly positions: ReadonlyMap<number, readonly number[]>;
}

function listingIndex(offers: readonly OutlierOffer[]): Listings {
  const order = [...offers].sort((a, b) => a.price - b.price);
  const positions = new Map<number, number[]>();
  for (const [i, o] of order.entries()) {
    const at = positions.get(o.storeId) ?? [];
    positions.set(o.storeId, at);
    at.push(i);
  }
  return { prices: order.map((o) => o.price), stores: order.map((o) => o.storeId), positions };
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
 * Distinct stores with a listing at positions from..to, for every query, store S's own left out: a
 * position counts when the previous position of its store is before `from`.
 */
function agreeCounts(pool: Listings, queries: readonly AgreeQuery[]): Map<number, number> {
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
 * null for an offer whose contradiction pool has no store (not judged).
 */
export function judgeOutliers(
  offers: readonly OutlierOffer[],
  currency: MinorUnitCurrency,
): readonly (SearchOutlier | null)[] {
  const all = storePool(offers);
  const buyable = storePool(offers.filter((o) => !o.out));
  const outOfStock = storePool(offers.filter((o) => o.out));
  const listings = listingIndex(offers);
  const money = (amountMinor: number): Money => ({ amountMinor, currency });
  const partial: (Judged | null)[] = [];
  const queries: AgreeQuery[] = [];
  for (const [i, o] of offers.entries()) {
    let pool = all;
    let weak = false;
    if (!o.out) {
      const own = buyable.indexOf.has(o.storeId) ? 1 : 0;
      if (buyable.prices.length > own) pool = buyable;
      else {
        pool = outOfStock;
        weak = true;
      }
    }
    const f = figuresWithout(pool, o.storeId);
    if (f === null) {
      partial.push(null);
      continue;
    }
    const p = BigInt(o.price);
    // q is above the bound ⇔ q × bp > p × 10,000 ⇔ q > hi; it is in the band ⇔ lo ≤ q ≤ hi.
    const hiBig = (p * 10_000n) / f.bp;
    const hi = Number(hiBig > MAX ? MAX : hiBig);
    const lo = Number((p * f.bp + 9_999n) / 10_000n);
    const ownAbove = f.excluded >= 0 && (pool.prices[f.excluded] as number) > hi;
    const above = pool.prices.length - upperBound(pool.prices, hi) - (ownAbove ? 1 : 0);
    queries.push({
      offer: i,
      from: lowerBound(listings.prices, lo),
      to: upperBound(listings.prices, hi) - 1,
      storeId: o.storeId,
    });
    const scaled = f.bp * f.twice;
    partial.push({
      under: p * 20_000n < scaled,
      thresholdBp: Number(f.bp) as OutlierRule['thresholdBp'],
      median: money(medianHalfUp(f.twice)),
      threshold: money(Number((scaled + 19_999n) / 20_000n)),
      poolStores: f.stores,
      above,
      weak,
      // m > 4p ⇔ twice > 8p.
      far: f.twice > 8n * p,
    });
  }
  const agree = agreeCounts(listings, queries);
  return partial.map((x, i) => {
    if (x === null) return null;
    const { under, above, weak, far, ...figures } = x;
    const agreeing = agree.get(i) ?? 0;
    let setApart: boolean;
    if (agreeing === 0) setApart = weak ? above >= 2 && far : above >= 1;
    // With agree ≥ 1, above ≥ agree + 1 already gives above ≥ 2, so the weak clause never decides
    // (an equivalent mutant); it is kept to read as the rule does.
    else setApart = far && above >= agreeing + 1 && (!weak || above >= 2);
    return { outlier: under && setApart, ...figures, above, agree: agreeing, weak, far };
  });
}
