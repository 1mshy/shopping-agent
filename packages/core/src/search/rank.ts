// S§5.6 step 6: rank, group and pick the headline, in code (S§2 invariant 5). See index.ts.
import type {
  Availability,
  Condition,
  DecidedBy,
  ListingChannel,
  ListingCurrency,
  MatchRelation,
  MinorUnitCurrency,
  Money,
  ResultGroup,
  SearchIntent,
  TrustTier,
} from '@agentic-dasher/shared';
import type { OutlierDecision } from '../prices/outlier.ts';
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

export function rankResult(_input: RankInput): RankResult {
  throw new Error('not implemented');
}

/**
 * The peers `judgeDeal` compares a listing with for "cheapest of N stores" (S§5.5): the other
 * listings judged exact, with a verified price in the intent currency and the same condition, in
 * a store that is not blocked. Its N counts their distinct stores, never listings.
 */
export function dealPeers(_result: SearchResult, _listingId: number): readonly PeerPrice[] {
  throw new Error('not implemented');
}
