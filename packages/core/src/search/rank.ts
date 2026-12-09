// S§5.6 step 6: rank, group and pick the headline, in code (S§2 invariant 5). See index.ts.
import {
  AVAILABILITIES,
  type Availability,
  CONDITIONS,
  type Condition,
  type DecidedBy,
  LISTING_CHANNELS,
  type ListingChannel,
  type ListingCurrency,
  MATCH_RELATIONS,
  type MatchRelation,
  type MinorUnitCurrency,
  type Money,
  type ResultGroup,
  type SearchIntent,
  TRUST_TIERS,
  type TrustTier,
  UNKNOWN_CURRENCY,
} from '@agentic-dasher/shared';
import {
  isAmount,
  isId,
  isMarket,
  minorUnitCurrency,
  type PricesResult,
} from '../prices/common.ts';
import {
  assessOutlier,
  assessOutliers,
  type ExactListingPrice,
  type OutlierDecision,
} from '../prices/outlier.ts';
import type { PeerPrice } from '../prices/verdict.ts';

/** The latest observation of a listing, as `price_observation` stores it. */
export interface RankObservation {
  readonly id: number;
  readonly observedAt: string;
  readonly currency: ListingCurrency;
  /** The item price (S§5.5 effective); null without a sticker. */
  readonly effective: number | null;
  /** The delivered total; null unless every component is known. */
  readonly landed: number | null;
  readonly availability: Availability;
}

export interface RankListing {
  readonly listingId: number;
  readonly storeId: number;
  readonly host: string;
  readonly channel: ListingChannel;
  readonly condition: Condition;
  readonly trustTier: TrustTier;
  /** The matcher's verdict on what the listing's own page states; null when not judged. */
  readonly verdict: { readonly relation: MatchRelation; readonly decidedBy: DecidedBy } | null;
  /** Null: found, no price read. */
  readonly observation: RankObservation | null;
  /** The variant options the page states ("Storage": "256 GB"), for the clarifying chip. */
  readonly options?: Readonly<Record<string, string>>;
}

/** The hard constraints a SearchIntent carries (S§5.6 step 6), its currency and its market. */
export type RankIntent = Pick<
  SearchIntent,
  'currency' | 'location' | 'budget' | 'conditions' | 'mustHave'
>;

/** Item price by default; a delivered total only where every component is known (S§5.5). */
export type PriceBasis = 'item' | 'delivered';

export interface RankInput {
  readonly intent: RankIntent;
  readonly listings: readonly RankListing[];
  /** Default `item`. */
  readonly basis?: PriceBasis;
}

/** Why a row cannot headline, in this order. */
export const HEADLINE_EXCLUSIONS = [
  'blocked_store',
  'not_the_product',
  'identity_unconfirmed',
  'not_exact',
  'no_verified_price',
  'other_currency',
  'over_budget',
  'condition_not_asked',
  'condition_unknown',
  'outlier',
  'out_of_stock',
  'caution_store',
  'marketplace_listing',
  'delivered_total_unknown',
] as const;
export type HeadlineExclusion = (typeof HEADLINE_EXCLUSIONS)[number];

/** Why a row is shown apart from the groups, in precedence order. */
export const APART_REASONS = [
  'blocked_store',
  'not_the_product',
  'other_currency',
  'over_budget',
  'condition_not_asked',
  'outlier',
] as const;
export type ApartReason = (typeof APART_REASONS)[number];

/** Where a row sits inside its group. */
export type RowSection = 'ranked' | 'out_of_stock' | 'unpriced';

export interface ResultRow {
  readonly listingId: number;
  readonly observationId: number | null;
  readonly storeId: number;
  readonly host: string;
  readonly channel: ListingChannel;
  readonly condition: Condition;
  readonly trustTier: TrustTier;
  /** `unknown` when no verdict was given. */
  readonly relation: MatchRelation;
  readonly decidedBy: DecidedBy | null;
  /** Null exactly when the row is shown apart. */
  readonly group: ResultGroup | null;
  readonly section: RowSection | null;
  readonly apart: ApartReason | null;
  /** The item price in the listing's own currency; null without a verified price. */
  readonly price: Money | null;
  /** The delivered total; null unless every component is known. */
  readonly delivered: Money | null;
  /** Null without an observation. */
  readonly availability: Availability | null;
  readonly observedAt: string | null;
  /** Every reason the row cannot headline, in HEADLINE_EXCLUSIONS order; empty: it may. */
  readonly exclusions: readonly HeadlineExclusion[];
  /** The S§5.5 outlier decision when the row was judged; carries the median and threshold. */
  readonly outlier: OutlierDecision | null;
}

export interface Headline {
  readonly listingId: number;
  readonly observationId: number;
  readonly basis: PriceBasis;
  readonly price: Money;
  readonly delivered: Money | null;
  readonly group: ResultGroup;
  readonly availability: Availability;
  /** Distinct stores among the offers that qualified: "lowest verified among checked offers". */
  readonly qualifiedStores: number;
}

export interface SearchResult {
  /** The currency ranked: the intent's. Nothing in another currency is ranked against it. */
  readonly currency: MinorUnitCurrency;
  /** The market key prices are compared within: the intent's country. */
  readonly market: string;
  readonly basis: PriceBasis;
  readonly headline: Headline | null;
  /** Set exactly when there is no headline. */
  readonly noHeadline: 'no_listings' | 'none_qualifies' | null;
  readonly groups: Readonly<Record<ResultGroup, readonly ResultRow[]>>;
  readonly apart: readonly ResultRow[];
}

export type RankRefusal = {
  readonly code: 'invalid_input' | 'duplicate_listing' | 'duplicate_observation';
  readonly detail: string;
};
export type RankResult =
  | { readonly ok: true; readonly value: SearchResult }
  | { readonly ok: false; readonly refusal: RankRefusal };

const NOT_USED: ReadonlySet<Condition> = new Set(['new', 'unknown']);
const NOT_EXACT: ReadonlySet<MatchRelation> = new Set([
  'variant',
  'bundle',
  'other_model',
  'other_line',
]);
const TRUST_RANK: Readonly<Record<TrustTier, number>> = {
  known: 0,
  unverified: 1,
  caution: 2,
  blocked: 3,
};
const STOCK_RANK: Readonly<Record<Availability, number>> = { in: 0, unknown: 1, out: 2 };

/** A row with what ordering needs beside it. */
interface Work {
  readonly row: ResultRow;
  /** Item price, when verified (any currency). */
  readonly effective: number | null;
  readonly landed: number | null;
}

function invalid(detail: string): RankResult {
  return { ok: false, refusal: { code: 'invalid_input', detail } };
}

/** Checks the input's values; a refusal, or null when it can be ranked. */
function check(input: RankInput): RankResult | null {
  if (minorUnitCurrency(input.intent.currency) === null) return invalid('the intent currency');
  if (!isMarket(input.intent.location.country)) return invalid('the intent country');
  const listings = new Set<number>();
  const observations = new Set<number>();
  for (const l of input.listings) {
    if (!isId(l.listingId) || !isId(l.storeId)) return invalid(`listing ${l.listingId}: an id`);
    if (listings.has(l.listingId)) {
      return { ok: false, refusal: { code: 'duplicate_listing', detail: `${l.listingId}` } };
    }
    listings.add(l.listingId);
    const vocab =
      TRUST_TIERS.includes(l.trustTier) &&
      CONDITIONS.includes(l.condition) &&
      LISTING_CHANNELS.includes(l.channel) &&
      (l.verdict === null || MATCH_RELATIONS.includes(l.verdict.relation));
    if (!vocab) return invalid(`listing ${l.listingId}: a value outside its vocabulary`);
    const o = l.observation;
    if (o === null) continue;
    if (!isId(o.id)) return invalid(`listing ${l.listingId}: an observation id`);
    if (observations.has(o.id)) {
      return { ok: false, refusal: { code: 'duplicate_observation', detail: `${o.id}` } };
    }
    observations.add(o.id);
    const amounts = [o.effective, o.landed].filter((a) => a !== null);
    const unknown = o.currency === UNKNOWN_CURRENCY;
    if (
      amounts.some((a) => !isAmount(a)) ||
      (unknown ? amounts.length > 0 : minorUnitCurrency(o.currency) === null) ||
      (o.landed !== null && (o.effective === null || o.landed < o.effective)) ||
      !AVAILABILITIES.includes(o.availability)
    ) {
      return invalid(`observation ${o.id}: amounts, currency or stock`);
    }
  }
  return null;
}

/**
 * The S§5.5 outlier decisions of the listings judged exact with a verified price in the intent
 * currency, in stock or of unknown stock, at a store not blocked: within each known condition,
 * and a listing of unknown condition against the new ones (it may be new, and an unknown is never
 * the favourable case, so it is not left unjudged).
 */
function outliers(
  input: RankInput,
  currency: MinorUnitCurrency,
): Map<number, OutlierDecision> | RankResult {
  const market = input.intent.location.country;
  const byCondition = new Map<Condition, ExactListingPrice[]>();
  for (const l of input.listings) {
    const o = l.observation;
    if (l.verdict?.relation !== 'exact' || l.trustTier === 'blocked' || o === null) continue;
    if (o.currency !== currency || o.effective === null || o.availability === 'out') continue;
    const price = {
      listingId: l.listingId,
      observationId: o.id,
      effective: o.effective,
      currency,
      condition: l.condition,
      market,
    };
    const set = byCondition.get(l.condition) ?? [];
    byCondition.set(l.condition, set);
    set.push(price);
  }
  const decisions = new Map<number, OutlierDecision>();
  const add = (r: PricesResult<readonly OutlierDecision[]>): RankResult | null => {
    if (!r.ok) return invalid(`outlier rule: ${r.refusal.code}`);
    for (const d of r.value) decisions.set(d.listingId, d);
    return null;
  };
  for (const [condition, set] of byCondition) {
    const refused = condition === 'unknown' ? null : add(assessOutliers(set));
    if (refused !== null) return refused;
  }
  const asNew = byCondition.get('new') ?? [];
  for (const u of byCondition.get('unknown') ?? []) {
    const one = assessOutlier([...asNew, { ...u, condition: 'new' }], u.listingId);
    const refused = add(one.ok ? { ok: true, value: [one.value] } : one);
    if (refused !== null) return refused;
  }
  return decisions;
}

function exclusionsOf(
  l: RankListing,
  intent: RankIntent,
  basis: PriceBasis,
  outlier: OutlierDecision | null,
): HeadlineExclusion[] {
  const o = l.observation;
  const relation = l.verdict?.relation ?? 'unknown';
  const priced = o !== null && o.currency !== UNKNOWN_CURRENCY && o.effective !== null;
  const home = priced && o?.currency === intent.currency;
  const budget = intent.budget;
  const holds: Record<HeadlineExclusion, boolean> = {
    blocked_store: l.trustTier === 'blocked',
    not_the_product: relation === 'accessory_or_part',
    identity_unconfirmed: relation === 'unknown',
    not_exact: NOT_EXACT.has(relation),
    no_verified_price: !priced,
    other_currency: priced && !home,
    over_budget: home && budget !== null && (o?.effective ?? 0) > budget.amountMinor,
    condition_not_asked: l.condition !== 'unknown' && !intent.conditions.includes(l.condition),
    condition_unknown: l.condition === 'unknown',
    outlier: outlier?.outlier === true,
    out_of_stock: o?.availability === 'out',
    caution_store: l.trustTier === 'caution',
    marketplace_listing: l.channel === 'marketplace',
    delivered_total_unknown: basis === 'delivered' && priced && o?.landed === null,
  };
  return HEADLINE_EXCLUSIONS.filter((e) => holds[e]);
}

function toRow(
  l: RankListing,
  intent: RankIntent,
  basis: PriceBasis,
  outlier: OutlierDecision | null,
): Work {
  const o = l.observation;
  const exclusions = exclusionsOf(l, intent, basis, outlier);
  const relation = l.verdict?.relation ?? 'unknown';
  const used = l.channel === 'marketplace' || !NOT_USED.has(l.condition);
  const home: ResultGroup = used ? 'used' : relation === 'exact' ? 'exact' : 'substitute';
  const has = (e: HeadlineExclusion) => exclusions.includes(e);
  const apart =
    APART_REASONS.find((r) => has(r) && (r !== 'condition_not_asked' || home === 'exact')) ?? null;
  const currency = o === null ? null : minorUnitCurrency(o.currency);
  const effective = currency === null ? null : (o?.effective ?? null);
  const landed = currency === null ? null : (o?.landed ?? null);
  const money = (amountMinor: number | null): Money | null =>
    amountMinor === null || currency === null ? null : { amountMinor, currency };
  const section: RowSection | null =
    apart !== null
      ? null
      : effective === null
        ? 'unpriced'
        : o?.availability === 'out'
          ? 'out_of_stock'
          : 'ranked';
  return {
    effective,
    landed,
    row: {
      listingId: l.listingId,
      observationId: o?.id ?? null,
      storeId: l.storeId,
      host: l.host,
      channel: l.channel,
      condition: l.condition,
      trustTier: l.trustTier,
      relation,
      decidedBy: l.verdict?.decidedBy ?? null,
      group: apart === null ? home : null,
      section,
      apart,
      price: money(effective),
      delivered: money(landed),
      availability: o?.availability ?? null,
      observedAt: o?.observedAt ?? null,
      exclusions,
      outlier,
    },
  };
}

const cmp = <T extends string | number>(a: T, b: T): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The order of rows that share a group (or an apart reason): see index.ts. Amounts are compared
 * only between rows of one currency: a group holds only the intent currency, and apart rows are
 * ordered by currency code before any amount.
 */
function compareWork(a: Work, b: Work, basis: PriceBasis): number {
  const x = a.row;
  const y = b.row;
  const tier = (w: Work): number => {
    if (w.effective === null) return 3;
    if (w.row.availability === 'out') return 2;
    return basis === 'delivered' && w.landed === null ? 1 : 0;
  };
  const amount = (w: Work): number =>
    tier(w) === 0 && basis === 'delivered' ? (w.landed ?? 0) : (w.effective ?? 0);
  const stock = (r: ResultRow) => (r.availability === null ? 3 : STOCK_RANK[r.availability]);
  const reason = (r: ResultRow) => (r.apart === null ? -1 : APART_REASONS.indexOf(r.apart));
  return (
    cmp(reason(x), reason(y)) ||
    cmp(x.price?.currency ?? '~', y.price?.currency ?? '~') ||
    cmp(tier(a), tier(b)) ||
    cmp(amount(a), amount(b)) ||
    cmp(stock(x), stock(y)) ||
    cmp(TRUST_RANK[x.trustTier], TRUST_RANK[y.trustTier]) ||
    cmp(a.landed === null ? 1 : 0, b.landed === null ? 1 : 0) ||
    cmp(a.landed ?? 0, b.landed ?? 0) ||
    cmp(y.observedAt ?? '', x.observedAt ?? '') ||
    cmp(x.host, y.host) ||
    cmp(x.listingId, y.listingId)
  );
}

/** Ranks, groups and picks the headline. Refuses input it cannot rank; never throws on it. */
export function rankResult(input: RankInput): RankResult {
  const refused = check(input);
  if (refused !== null) return refused;
  const currency = minorUnitCurrency(input.intent.currency) as MinorUnitCurrency;
  const basis = input.basis ?? 'item';
  const decisions = outliers(input, currency);
  if (!(decisions instanceof Map)) return decisions;
  const work = input.listings
    .map((l) => toRow(l, input.intent, basis, decisions.get(l.listingId) ?? null))
    .sort((a, b) => compareWork(a, b, basis));
  const rows = work.map((w) => w.row);
  const inGroup = (g: ResultGroup) => rows.filter((r) => r.group === g);
  const qualified = rows.filter((r) => r.exclusions.length === 0);
  // Rows are sorted, and every qualifying row is in a group's ranked section, so the first wins.
  const first = qualified[0];
  const headline: Headline | null =
    first === undefined || first.price === null || first.observationId === null
      ? null
      : {
          listingId: first.listingId,
          observationId: first.observationId,
          basis,
          price: first.price,
          delivered: first.delivered,
          group: first.group ?? 'exact',
          availability: first.availability ?? 'unknown',
          qualifiedStores: new Set(qualified.map((r) => r.storeId)).size,
        };
  return {
    ok: true,
    value: {
      currency,
      market: input.intent.location.country,
      basis,
      headline,
      noHeadline:
        headline !== null ? null : input.listings.length === 0 ? 'no_listings' : 'none_qualifies',
      groups: { exact: inGroup('exact'), substitute: inGroup('substitute'), used: inGroup('used') },
      apart: rows.filter((r) => r.group === null),
    },
  };
}

/**
 * The peers `judgeDeal` compares a listing with for "cheapest of N stores" (S§5.5): the other
 * listings judged exact, with a verified price in the intent currency and the same condition, in
 * a store that is not blocked. Its N counts their distinct stores, never listings.
 */
export function dealPeers(result: SearchResult, listingId: number): readonly PeerPrice[] {
  const rows = [...result.groups.exact, ...result.groups.substitute, ...result.groups.used];
  const all = [...rows, ...result.apart];
  const comparable = (r: ResultRow) =>
    r.relation === 'exact' &&
    r.trustTier !== 'blocked' &&
    r.condition !== 'unknown' &&
    r.price?.currency === result.currency;
  const own = all.find((r) => r.listingId === listingId);
  if (own === undefined || !comparable(own)) return [];
  const peers: PeerPrice[] = [];
  for (const r of all) {
    const { observationId, observedAt, price } = r;
    if (r === own || !comparable(r) || r.condition !== own.condition) continue;
    if (observationId === null || observedAt === null || price === null) continue;
    peers.push({
      listingId: r.listingId,
      storeId: r.storeId,
      observationId,
      observedAt,
      effective: price.amountMinor,
      currency: price.currency,
      condition: r.condition,
      market: result.market,
      availability: r.availability ?? 'unknown',
    });
  }
  return peers.sort((a, b) => a.listingId - b.listingId);
}
