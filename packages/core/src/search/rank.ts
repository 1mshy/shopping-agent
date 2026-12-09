// S§5.6 step 6: rank, group and pick the headline, in code (S§2 invariant 5). See index.ts.
import {
  AVAILABILITIES,
  type Availability,
  CONDITIONS,
  type Condition,
  DECIDED_BY_VALUES,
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
import { isAmount, isId, isMarket, minorUnitCurrency, timestampMs } from '../prices/common.ts';
import { assessOutliers, type ExactListingPrice, type OutlierDecision } from '../prices/outlier.ts';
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
  'invalid_listing',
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
  'invalid_listing',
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
  /** Null only for an invalid listing whose channel is outside the vocabulary. */
  readonly channel: ListingChannel | null;
  /** `unknown` also for an invalid listing whose condition is outside the vocabulary. */
  readonly condition: Condition;
  /** Null only for an invalid listing whose trust tier is outside the vocabulary. */
  readonly trustTier: TrustTier | null;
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
  /** Set exactly when the row is apart as `invalid_listing`: what is wrong, at most 200 characters. */
  readonly problem: string | null;
}

export interface Headline {
  readonly listingId: number;
  readonly observationId: number;
  readonly basis: PriceBasis;
  /** The item price, which the budget is compared with. */
  readonly price: Money;
  /**
   * The delivered total. On the delivered basis it is what the headline was chosen by, and it can
   * be above the budget, since the budget is compared with the item price: the UI labels that.
   */
  readonly delivered: Money | null;
  readonly group: ResultGroup;
  readonly availability: Availability;
  /**
   * Distinct stores among the offers that qualified, of every condition asked: "lowest verified
   * among checked offers". Not the N of "cheapest of N stores", which counts the stores of the
   * listing's own condition only (see `dealPeers`).
   */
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
  /**
   * Set only when some input listings could not be placed: a listing without a usable id (not an
   * object, or a `listingId` that is not a positive safe integer) cannot be referred to, so it is
   * in no group and not apart; it is counted here instead of refusing the run.
   */
  readonly leftOut?: { readonly count: number; readonly reason: 'no_usable_listing_id' };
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

/** An object (not null, not an array). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A listing that can be referred to: an object with a usable listing id. */
function usable(l: unknown): l is RankListing {
  return isRecord(l) && isId(l.listingId);
}

/**
 * Checks the run's own input: the intent, its budget, and that each listing and observation id is
 * one listing's. A refusal, or null when the run can be ranked. A problem of one listing is not
 * the run's: `problemOf` sets that listing apart and the rest is ranked (S§2 invariant 8), and a
 * listing without a usable id is left out and counted (PR 70's third review, ruling G).
 */
function check(input: RankInput, listingsIn: readonly RankListing[]): RankResult | null {
  const { intent } = input;
  if (minorUnitCurrency(intent.currency) === null) return invalid('the intent currency');
  if (!isMarket(intent.location.country)) return invalid('the intent country');
  const budget = intent.budget;
  if (budget !== null && (budget.currency !== intent.currency || !isAmount(budget.amountMinor))) {
    return invalid('a budget is an amount in the intent currency');
  }
  const listings = new Set<number>();
  const observations = new Set<number>();
  for (const l of listingsIn) {
    if (listings.has(l.listingId)) {
      return { ok: false, refusal: { code: 'duplicate_listing', detail: `${l.listingId}` } };
    }
    listings.add(l.listingId);
    const id = isRecord(l.observation) ? l.observation.id : undefined;
    if (!isId(id)) continue;
    if (observations.has(id)) {
      return { ok: false, refusal: { code: 'duplicate_observation', detail: `${id}` } };
    }
    observations.add(id);
  }
  return null;
}

/** What is wrong with one listing, at most 200 characters, or null when nothing is. */
function problemOf(l: RankListing): string | null {
  const problems: string[] = [];
  if (!isId(l.storeId)) problems.push('storeId is not an id');
  if (typeof l.host !== 'string') problems.push('host is not text');
  if (!TRUST_TIERS.includes(l.trustTier)) problems.push('trustTier is outside its vocabulary');
  if (!CONDITIONS.includes(l.condition)) problems.push('condition is outside its vocabulary');
  if (!LISTING_CHANNELS.includes(l.channel)) problems.push('channel is outside its vocabulary');
  if (l.options !== undefined && !isRecord(l.options)) problems.push('options is not an object');
  if (l.verdict !== null && !isRecord(l.verdict)) {
    problems.push('verdict is missing or not an object (null when not judged)');
  } else if (l.verdict !== null) {
    if (!MATCH_RELATIONS.includes(l.verdict.relation)) {
      problems.push('verdict.relation is outside its vocabulary');
    }
    if (!DECIDED_BY_VALUES.includes(l.verdict.decidedBy)) {
      problems.push('verdict.decidedBy is outside its vocabulary');
    }
  }
  const o = l.observation;
  if (o !== null && !isRecord(o)) {
    problems.push('observation is missing or not an object (null when no price was read)');
  } else if (o !== null) {
    const amounts = [o.effective, o.landed].filter((a) => a !== null);
    if (!isId(o.id)) problems.push('observation.id is not an id');
    if (amounts.some((a) => !isAmount(a))) {
      problems.push('an observation amount is not a non-negative safe integer');
    }
    if (
      o.currency === UNKNOWN_CURRENCY ? amounts.length > 0 : minorUnitCurrency(o.currency) === null
    ) {
      problems.push('observation.currency is not a minor-unit code, or unknown with an amount');
    }
    if (o.landed !== null && (o.effective === null || o.landed < o.effective)) {
      problems.push('observation.landed is under the item price or has none');
    }
    if (!AVAILABILITIES.includes(o.availability)) {
      problems.push('observation.availability is outside its vocabulary');
    }
    if (timestampMs(o.observedAt) === null)
      problems.push('observation.observedAt is not a S§4 instant');
  }
  return problems.length === 0 ? null : problems.join('; ').slice(0, 200);
}

/**
 * The S§5.5 outlier decisions of the valid listings judged exact with a verified price in the
 * intent currency, at a store not blocked, whatever their stock: an out-of-stock listing read in
 * the run judges and is judged, though it never headlines (PR 70's third review, ruling B; else a
 * misread 0.01 in stock beside three real offers out of stock would be alone and headline). "One
 * currency, condition and market" names no channel, so retail and marketplace listings judge each
 * other; listings whose condition is new or unstated are judged together (stores often leave the
 * condition unstated), and each other condition is its own set. `assessOutlier` refuses an
 * unknown condition, so the new-or-unstated set is handed to it as new.
 *
 * A listing over the budget still sits in its set; since the search result's bulk guard (the bulk of
 * a set is never the outlier) it cannot set the cheaper offers apart on its own: budget 1000 and
 * offers at 900, 950 and 5000 headline 900.
 */
function outliers(
  listings: readonly RankListing[],
  intent: RankIntent,
  currency: MinorUnitCurrency,
): Map<number, OutlierDecision> | RankResult {
  const market = intent.location.country;
  const sets = new Map<Condition, ExactListingPrice[]>();
  for (const l of listings) {
    const o = l.observation;
    if (l.verdict?.relation !== 'exact' || l.trustTier === 'blocked' || o === null) continue;
    if (o.currency !== currency || o.effective === null) continue;
    const condition: Condition = l.condition === 'unknown' ? 'new' : l.condition;
    const price = {
      listingId: l.listingId,
      observationId: o.id,
      effective: o.effective,
      currency,
      condition,
      market,
    };
    const set = sets.get(condition) ?? [];
    sets.set(condition, set);
    set.push(price);
  }
  const decisions = new Map<number, OutlierDecision>();
  for (const set of sets.values()) {
    // The search result's guard: the bulk of a set is never the outlier (S§5.5).
    const judged = assessOutliers(set, { bulkGuard: true });
    if (!judged.ok) return invalid(`outlier rule: ${judged.refusal.code}`);
    for (const d of judged.value) decisions.set(d.listingId, d);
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
    invalid_listing: false,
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
      problem: null,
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
  const trust = (r: ResultRow) => (r.trustTier === null ? 4 : TRUST_RANK[r.trustTier]);
  const reason = (r: ResultRow) => (r.apart === null ? -1 : APART_REASONS.indexOf(r.apart));
  return (
    cmp(reason(x), reason(y)) ||
    cmp(x.price?.currency ?? '~', y.price?.currency ?? '~') ||
    cmp(tier(a), tier(b)) ||
    cmp(amount(a), amount(b)) ||
    cmp(stock(x), stock(y)) ||
    cmp(trust(x), trust(y)) ||
    cmp(a.landed === null ? 1 : 0, b.landed === null ? 1 : 0) ||
    cmp(a.landed ?? 0, b.landed ?? 0) ||
    cmp(timestampMs(y.observedAt) ?? -1, timestampMs(x.observedAt) ?? -1) ||
    cmp(x.host, y.host) ||
    cmp(x.listingId, y.listingId)
  );
}

/** A listing set apart for a problem of its own: no price, no group, its problem stated. */
function invalidRow(l: RankListing, problem: string): Work {
  const o = isRecord(l.observation) ? l.observation : null;
  const verdict = isRecord(l.verdict) ? l.verdict : null;
  const relation =
    verdict !== null && MATCH_RELATIONS.includes(verdict.relation) ? verdict.relation : 'unknown';
  return {
    effective: null,
    landed: null,
    row: {
      listingId: l.listingId,
      observationId: o !== null && isId(o.id) ? o.id : null,
      storeId: l.storeId,
      host: typeof l.host === 'string' ? l.host : '',
      channel: LISTING_CHANNELS.includes(l.channel) ? l.channel : null,
      condition: CONDITIONS.includes(l.condition) ? l.condition : 'unknown',
      trustTier: TRUST_TIERS.includes(l.trustTier) ? l.trustTier : null,
      relation,
      decidedBy:
        verdict !== null && DECIDED_BY_VALUES.includes(verdict.decidedBy)
          ? verdict.decidedBy
          : null,
      group: null,
      section: null,
      apart: 'invalid_listing',
      price: null,
      delivered: null,
      availability: null,
      observedAt: null,
      exclusions: ['invalid_listing'],
      outlier: null,
      problem,
    },
  };
}

/**
 * Ranks, groups and picks the headline. Refuses only the run's own input (the intent, a listing or
 * observation id given twice); never throws on it. Nothing one listing holds refuses the run or
 * throws: a listing with a wrong value is set apart as `invalid_listing`, and one without a usable
 * id is left out and counted in `leftOut`.
 */
export function rankResult(input: RankInput): RankResult {
  const listings = input.listings.filter(usable);
  const leftOut = input.listings.length - listings.length;
  const refused = check(input, listings);
  if (refused !== null) return refused;
  const currency = minorUnitCurrency(input.intent.currency) as MinorUnitCurrency;
  const basis = input.basis ?? 'item';
  const problems = new Map<number, string>();
  for (const l of listings) {
    const problem = problemOf(l);
    if (problem !== null) problems.set(l.listingId, problem);
  }
  const valid = listings.filter((l) => !problems.has(l.listingId));
  const decisions = outliers(valid, input.intent, currency);
  if (!(decisions instanceof Map)) return decisions;
  const work = listings
    .map((l) => {
      const problem = problems.get(l.listingId);
      return problem !== undefined
        ? invalidRow(l, problem)
        : toRow(l, input.intent, basis, decisions.get(l.listingId) ?? null);
    })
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
      ...(leftOut > 0
        ? { leftOut: { count: leftOut, reason: 'no_usable_listing_id' as const } }
        : {}),
    },
  };
}

/**
 * The peers `judgeDeal` compares a listing with for "cheapest of N stores" (S§5.5): the offers a
 * headline is chosen from, that is the other rows with no headline exclusion, of the listing's
 * own condition (judgeDeal compares within one condition), on the result's own basis: on the
 * delivered basis each peer's compared price is its delivered total (every qualifying row has one
 * there), and the caller gives judgeDeal the listing's own delivered totals as its history. N then
 * counts their distinct stores, never listings. The rows left out (outliers, caution or blocked
 * stores, marketplace listings, invalid listings, offers without a verified price, in another
 * currency, over the budget or of a condition not asked) are on the board with their reasons. A
 * listing that does not qualify itself gets no peers.
 *
 * The invariant (PR 70's third review, rulings D and E): no row carries the label while a cheaper
 * row of the result that qualifies for the headline is in its comparison, on the result's basis.
 * Its comparison is the qualifying rows of its condition and, for a new row, the offers of
 * unstated condition that meet every headline condition but a stated one (new and unstated are
 * one comparison here, as in the outlier rule; N still counts the row's own condition only, and
 * judgeDeal refuses an unknown condition as a peer). judgeDeal alone cannot keep it: it leaves out
 * a peer read over 7 days before `now`, so a stale cheaper headline would let a dearer fresh row
 * claim the label. A row with a cheaper row in its comparison is therefore given only its peers
 * cheaper than it, never the dearer ones or a tie: judgeDeal then finds it not the cheapest when
 * one of them is fresh, and finds no peers when none is (or when the cheaper row is of unstated
 * condition); either way no label. The other rows get every peer, as before.
 *
 * N is not `Headline.qualifiedStores`: that counts the stores of every qualifying offer, of every
 * condition asked; N counts those of the listing's own condition only.
 */
export function dealPeers(result: SearchResult, listingId: number): readonly PeerPrice[] {
  const rows = [
    ...result.groups.exact,
    ...result.groups.substitute,
    ...result.groups.used,
    ...result.apart,
  ];
  const compared = (r: ResultRow): Money | null =>
    result.basis === 'delivered' ? r.delivered : r.price;
  const qualified = rows.filter((r) => r.exclusions.length === 0);
  const own = qualified.find((r) => r.listingId === listingId);
  const ownPrice = own === undefined ? null : compared(own);
  if (own === undefined || ownPrice === null) return [];
  const cheaper = (r: ResultRow): boolean => {
    const price = compared(r);
    return price !== null && price.amountMinor < ownPrice.amountMinor;
  };
  // An offer of unstated condition that would qualify but for it (its only exclusion).
  const unstated = (r: ResultRow): boolean =>
    r.condition === 'unknown' &&
    r.exclusions.length === 1 &&
    r.exclusions[0] === 'condition_unknown';
  const denied =
    qualified.some((r) => r !== own && r.condition === own.condition && cheaper(r)) ||
    (own.condition === 'new' && rows.some((r) => unstated(r) && cheaper(r)));
  const peers: PeerPrice[] = [];
  for (const r of qualified) {
    const { observationId, observedAt } = r;
    const price = compared(r);
    if (r === own || r.condition !== own.condition) continue;
    if (observationId === null || observedAt === null || price === null) continue;
    if (denied && !cheaper(r)) continue;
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
