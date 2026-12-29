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
import type { PeerPrice } from '../prices/verdict.ts';
import { judgeOutliers, type OutlierOffer, type SearchOutlier } from './outlier.ts';
import { TITLE_CONDITIONS, type TitleCondition } from './title-condition.ts';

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
  /** The listing's own link: orders rows of one host that tie on everything else (P2-F7). */
  readonly link?: string;
  readonly channel: ListingChannel;
  readonly condition: Condition;
  /**
   * The class of condition word its titles and options carry (`statedConditionOf`); null: none. It
   * never replaces `condition` and only restricts, see `activeSignal`.
   */
  readonly titleCondition?: TitleCondition | null;
  readonly trustTier: TrustTier;
  /** The matcher's verdict on what the listing's own page states; null when not judged. */
  readonly verdict: { readonly relation: MatchRelation; readonly decidedBy: DecidedBy } | null;
  /**
   * What the code tiers called it before a model's answer took the place of their verdict; absent:
   * the verdict is theirs. Read by the outlier rule alone, see `outliers`.
   */
  readonly codeRelation?: MatchRelation;
  /** Null: found, no price read. */
  readonly observation: RankObservation | null;
  /** The variant options the page states ("Storage": "256 GB"), for the clarifying chip. */
  readonly options?: Readonly<Record<string, string>>;
}

/** The hard constraints a SearchIntent carries (S§5.6 step 6), its currency and its market. */
export type RankIntent = Pick<SearchIntent, 'currency' | 'location' | 'budget' | 'mustHave'> & {
  readonly conditions: readonly Condition[];
};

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
  /** The listing's own, as given: what its titles and options say, beside what its page states. */
  readonly titleCondition?: TitleCondition | null;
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
  /**
   * The search result's S§5.5 outlier decision (src/search/outlier.ts) when the row was judged:
   * the decision, the median and threshold, and the counts of witnesses and stores. Null when the
   * row is in no comparison set or has no witness. It names no other listing, so a result stays
   * linear in size.
   */
  readonly outlier: SearchOutlier | null;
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
  /**
   * The headline row's condition: `unknown` when its page states none (an unstated condition may
   * headline when new was asked, S§5.5), which the UI labels "condition not stated".
   */
  readonly condition?: Condition;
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
  /**
   * `invalid_input`: the input is not an object or its listings are not a list (PR 73, sixth
   * round); `invalid_intent`: the intent is malformed or holds a wrong value (fifth round).
   */
  readonly code: 'invalid_input' | 'invalid_intent' | 'duplicate_listing' | 'duplicate_observation';
  readonly detail: string;
};
export type RankResult =
  | { readonly ok: true; readonly value: SearchResult }
  | { readonly ok: false; readonly refusal: RankRefusal };

const NOT_USED: ReadonlySet<Condition> = new Set(['new', 'unknown']);
/** The conditions an intent asks a title's class by. */
const ASKED_BY: Readonly<Record<TitleCondition, readonly Condition[]>> = {
  for_parts: ['for_parts'],
  used: ['used', 'used_like_new', 'used_good', 'used_fair'],
  refurbished: ['refurbished'],
  open_box: ['open_box'],
};
/** Whether the intent asks for what a page states: `used` by any grade of it, since it has none. */
const asks = ({ conditions }: RankIntent, stated: Condition): boolean =>
  stated === 'used'
    ? ASKED_BY.used.some((c) => conditions.includes(c))
    : conditions.includes(stated);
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
  /** The listing's link; empty when it gives none. */
  readonly link: string;
}

const linkOf = (l: RankListing): string => (typeof l.link === 'string' ? l.link : '');

function invalid(detail: string): RankResult {
  return { ok: false, refusal: { code: 'invalid_intent', detail } };
}

/**
 * The title's condition class where it counts (S§5.5 "Title signal"): the page states new, nothing,
 * or only that the item is used, which a title can say more of ("open box", "for parts"). Any other
 * stated condition governs. It moves the row to the used group and excludes it
 * where its class was not asked; it never lifts an exclusion.
 */
function activeSignal(l: Pick<RankListing, 'condition' | 'titleCondition'>): TitleCondition | null {
  const counts = NOT_USED.has(l.condition) || l.condition === 'used';
  return counts ? (l.titleCondition ?? null) : null;
}

/** The title's class as a row carries it: absent where the listing gives none. */
function carried(l: RankListing): Pick<ResultRow, 'titleCondition'> {
  return l.titleCondition === undefined ? {} : { titleCondition: l.titleCondition };
}

function validTitleCondition(l: RankListing): boolean {
  return l.titleCondition == null || TITLE_CONDITIONS.includes(l.titleCondition);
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
 * What is wrong with an intent, or null: the one intent check of `rankResult` and `clarifyChip`
 * (PR 73, sixth round). The intent is what JSON can carry; a field missing or of the wrong type is
 * a problem, not a throw. The currency and the must-haves are always checked. `rankResult` needs
 * the whole intent (`complete`); `clarifyChip`'s parameter type is the narrower `Pick` of the
 * currency and must-haves, so for it the location, conditions and budget are checked only when
 * given (not `undefined`), with the same checks: whatever `rankResult` refuses in a field the chip
 * is given, the chip refuses too.
 */
export function intentProblem(intent: unknown, complete: boolean): string | null {
  if (!isRecord(intent)) return 'the intent is not an object';
  if (minorUnitCurrency(intent.currency as ListingCurrency) === null) return 'the intent currency';
  const { mustHave, location, conditions, budget } = intent;
  if (!Array.isArray(mustHave)) return 'the must-haves are not a list';
  for (const m of mustHave) {
    if (!isRecord(m) || typeof m.attribute !== 'string' || typeof m.value !== 'string') {
      return 'a must-have is not an attribute and a value, both text';
    }
  }
  const check = (value: unknown) => complete || value !== undefined;
  if (check(location) && (!isRecord(location) || !isMarket(location.country))) {
    return 'the intent country';
  }
  if (
    check(conditions) &&
    (!Array.isArray(conditions) || !conditions.every((c) => CONDITIONS.includes(c)))
  ) {
    return 'the intent conditions are not a list of conditions';
  }
  if (
    check(budget) &&
    budget !== null &&
    (!isRecord(budget) || budget.currency !== intent.currency || !isAmount(budget.amountMinor))
  ) {
    return 'a budget is an amount in the intent currency';
  }
  return null;
}

/**
 * The listings `rankResult` places, as it places them: those with a usable id; each one's own
 * problem (null when valid); and which are placed, a malformed listing whose id another listing
 * also has being left out. `clarifyChip` reads the valid ones from here, the same objects, so a
 * left-out listing can never pass for a placed one by its id (PR 73, sixth round).
 */
export function placement(listingsIn: readonly unknown[]): {
  readonly problems: ReadonlyMap<RankListing, string>;
  readonly valid: readonly RankListing[];
  readonly placed: readonly RankListing[];
} {
  const listings = listingsIn.filter(usable);
  const problems = new Map<RankListing, string>();
  for (const l of listings) {
    const problem = problemOf(l);
    if (problem !== null) problems.set(l, problem);
  }
  const idCount = new Map<number, number>();
  for (const l of listings) idCount.set(l.listingId, (idCount.get(l.listingId) ?? 0) + 1);
  return {
    problems,
    valid: listings.filter((l) => !problems.has(l)),
    placed: listings.filter((l) => !problems.has(l) || idCount.get(l.listingId) === 1),
  };
}

/**
 * Checks the run's input and intent: a refusal (`invalid_input` when the input is not an object or
 * its listings not a list, `invalid_intent` for the intent), or null when it can be ranked.
 */
function checkInput(input: unknown): RankResult | null {
  if (!isRecord(input) || !Array.isArray(input.listings)) {
    return { ok: false, refusal: { code: 'invalid_input', detail: 'the input or its listings' } };
  }
  const problem = intentProblem(input.intent, true);
  return problem === null ? null : invalid(problem);
}

/**
 * Checks that each listing and observation id of the valid listings is one listing's: a refusal,
 * or null. It runs after `problemOf` has set the malformed listings apart, so a malformed listing
 * can never refuse the run by sharing an id with a valid one (PR 73, fourth round). A problem of
 * one listing is not the run's: `problemOf` sets that listing apart and the rest is ranked (S§2
 * invariant 8), and a listing without a usable id is left out and counted (PR 70's third review,
 * ruling G).
 */
function checkIds(valid: readonly RankListing[]): RankResult | null {
  const listings = new Set<number>();
  const observations = new Set<number>();
  for (const l of valid) {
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

/**
 * What is wrong with one listing, at most 200 characters, or null when nothing is. The input is
 * what JSON can carry: values that cannot come from JSON (a Symbol, a getter that throws, an
 * object whose `valueOf` throws) are out of scope and may throw here.
 */
function problemOf(l: RankListing): string | null {
  const problems: string[] = [];
  if (!isId(l.storeId)) problems.push('storeId is not an id');
  if (typeof l.host !== 'string') problems.push('host is not text');
  if (!TRUST_TIERS.includes(l.trustTier)) problems.push('trustTier is outside its vocabulary');
  if (!CONDITIONS.includes(l.condition)) problems.push('condition is outside its vocabulary');
  if (!validTitleCondition(l)) problems.push('titleCondition is outside its vocabulary');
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
  if (l.codeRelation !== undefined && !MATCH_RELATIONS.includes(l.codeRelation)) {
    problems.push('codeRelation is outside its vocabulary');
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
 * The search result's S§5.5 outlier decisions (src/search/outlier.ts: stores are the voices, one
 * price each) of the valid listings judged exact with a verified price in the intent currency, at
 * a store not blocked, whatever their stock: an out-of-stock listing judges, backs and is judged,
 * though a buyable listing is contradicted by out-of-stock ones only when no other store has a
 * buyable one, and then only by two stores beyond 4 times. "One currency, condition and market"
 * names no channel, so retail and marketplace listings judge each other; listings whose condition
 * is new or unstated are judged together (stores often leave the condition unstated), and each
 * other condition is its own set.
 *
 * A row with an active title signal (`activeSignal`) vouches for no new or unstated row: it is
 * judged, and judges, in the set of its class (`used` is also what a page states with no grade). But
 * a signal takes a voucher away, never a contradiction: every row, signalled or not, is also set
 * apart where the set of its page's condition, signals ignored, sets it apart. So a signal releases
 * no row, its own included.
 *
 * The same holds for a model's doubt (P2-J2). A listing the code tiers called exact and a model
 * `unknown` is no exact offer any more, and nothing says that it is another product: it vouches for
 * no price, and it still contradicts one. So a listing is set apart where the exact listings set it
 * apart, or where they do together with those in doubt. A model that names another relation says that
 * the listing sells something else: it is no voice at all, and may release a price it contradicted.
 *
 * A listing over the budget still sits in its set; one dearer store cannot set two cheaper ones
 * apart: budget 1000 and offers at 900, 950 and 5000 headline 900.
 */
function outliers(
  listings: readonly RankListing[],
  currency: MinorUnitCurrency,
): Map<number, SearchOutlier | null> {
  const priced = listings.filter(
    ({ observation: o, trustTier }) =>
      trustTier !== 'blocked' && o !== null && o.currency === currency && o.effective !== null,
  );
  const exact = priced.filter((l) => l.verdict?.relation === 'exact');
  const decisions = signalled(exact, currency);
  if (!priced.some(inDoubt)) return decisions;
  const together = signalled(
    priced.filter((l) => l.verdict?.relation === 'exact' || inDoubt(l)),
    currency,
  );
  for (const [id, d] of together) {
    if (!decisions.has(id) || (d?.outlier && !decisions.get(id)?.outlier)) decisions.set(id, d);
  }
  return decisions;
}

/** Exact by the code tiers, and a model could not tell. */
function inDoubt(l: RankListing): boolean {
  const { verdict: v, codeRelation } = l;
  return v?.relation === 'unknown' && v.decidedBy === 'model' && codeRelation === 'exact';
}

/** The decisions within these listings, by their title signals and by their pages' conditions. */
function signalled(
  eligible: readonly RankListing[],
  currency: MinorUnitCurrency,
): Map<number, SearchOutlier | null> {
  const byPage = (l: RankListing) => (l.condition === 'unknown' ? 'new' : l.condition);
  const decisions = judgedIn(eligible, currency, (l) => activeSignal(l) ?? byPage(l));
  if (eligible.every((l) => activeSignal(l) === null)) return decisions;
  const pageDecisions = judgedIn(eligible, currency, byPage);
  for (const { listingId } of eligible) {
    const page = pageDecisions.get(listingId) ?? null;
    if (page?.outlier && !decisions.get(listingId)?.outlier) decisions.set(listingId, page);
  }
  return decisions;
}

/** The outlier decision of each listing within its set, the listings `setOf` gives one name. */
function judgedIn(
  listings: readonly RankListing[],
  currency: MinorUnitCurrency,
  setOf: (l: RankListing) => Condition | TitleCondition,
): Map<number, SearchOutlier | null> {
  const sets = new Map<string, { ids: number[]; offers: OutlierOffer[] }>();
  for (const l of listings) {
    const o = l.observation;
    const name = setOf(l);
    const set = sets.get(name) ?? { ids: [], offers: [] };
    sets.set(name, set);
    set.ids.push(l.listingId);
    set.offers.push({
      storeId: l.storeId,
      price: o?.effective ?? 0,
      out: o?.availability === 'out',
    });
  }
  const decisions = new Map<number, SearchOutlier | null>();
  for (const { ids, offers } of sets.values()) {
    for (const [i, d] of judgeOutliers(offers, currency).entries()) {
      decisions.set(ids[i] as number, d);
    }
  }
  return decisions;
}

function exclusionsOf(
  l: RankListing,
  intent: RankIntent,
  basis: PriceBasis,
  outlier: SearchOutlier | null,
): HeadlineExclusion[] {
  const o = l.observation;
  const relation = l.verdict?.relation ?? 'unknown';
  const priced = o !== null && o.currency !== UNKNOWN_CURRENCY && o.effective !== null;
  const home = priced && o?.currency === intent.currency;
  const budget = intent.budget;
  const signal = activeSignal(l);
  const holds: Record<HeadlineExclusion, boolean> = {
    invalid_listing: false,
    blocked_store: l.trustTier === 'blocked',
    not_the_product: relation === 'accessory_or_part',
    identity_unconfirmed: relation === 'unknown',
    not_exact: NOT_EXACT.has(relation),
    no_verified_price: !priced,
    other_currency: priced && !home,
    over_budget: home && budget !== null && (o?.effective ?? 0) > budget.amountMinor,
    // The title's signal can only add to this: a page that states new stays unasked in a search
    // for refurbished, whatever its title says.
    condition_not_asked:
      (l.condition !== 'unknown' && !asks(intent, l.condition)) ||
      (signal !== null && !ASKED_BY[signal].some((c) => intent.conditions.includes(c))),
    // An unstated condition may headline from a retail store when new was asked (S§5.5): stores
    // often leave the condition unstated, and a run had nine exact priced rows and no headline.
    condition_unknown:
      l.condition === 'unknown' && !(l.channel === 'retail' && intent.conditions.includes('new')),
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
  outlier: SearchOutlier | null,
): Work {
  const o = l.observation;
  const exclusions = exclusionsOf(l, intent, basis, outlier);
  const relation = l.verdict?.relation ?? 'unknown';
  const used =
    l.channel === 'marketplace' || !NOT_USED.has(l.condition) || activeSignal(l) !== null;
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
    link: linkOf(l),
    row: {
      listingId: l.listingId,
      observationId: o?.id ?? null,
      storeId: l.storeId,
      host: l.host,
      channel: l.channel,
      condition: l.condition,
      ...carried(l),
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
 * ordered by currency code before any amount. A tie is never broken by the time of a read, nor by
 * an id while the links differ: both follow the order of the reads (P2-F7).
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
  const unstated = (r: ResultRow) => (r.condition === 'unknown' ? 1 : 0);
  return (
    cmp(reason(x), reason(y)) ||
    cmp(x.price?.currency ?? '~', y.price?.currency ?? '~') ||
    cmp(tier(a), tier(b)) ||
    cmp(amount(a), amount(b)) ||
    cmp(unstated(x), unstated(y)) ||
    cmp(stock(x), stock(y)) ||
    cmp(trust(x), trust(y)) ||
    cmp(a.landed === null ? 1 : 0, b.landed === null ? 1 : 0) ||
    cmp(a.landed ?? 0, b.landed ?? 0) ||
    cmp(x.condition === 'new' ? 0 : 1, y.condition === 'new' ? 0 : 1) ||
    cmp(activeSignal(x) === null ? 0 : 1, activeSignal(y) === null ? 0 : 1) ||
    cmp(x.host.toLowerCase(), y.host.toLowerCase()) ||
    cmp(a.link, b.link) ||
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
    link: linkOf(l),
    row: {
      listingId: l.listingId,
      observationId: o !== null && isId(o.id) ? o.id : null,
      storeId: l.storeId,
      host: typeof l.host === 'string' ? l.host : '',
      channel: LISTING_CHANNELS.includes(l.channel) ? l.channel : null,
      condition: CONDITIONS.includes(l.condition) ? l.condition : 'unknown',
      ...(validTitleCondition(l) ? carried(l) : {}),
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
 * observation id given to two valid listings); never throws on what JSON can carry. Nothing one
 * listing holds refuses the run or throws: a listing with a wrong value is set apart as
 * `invalid_listing`, and one without a usable id (none, or one another listing also has) is left
 * out and counted in `leftOut`.
 */
export function rankResult(input: RankInput): RankResult {
  const refused = checkInput(input);
  if (refused !== null) return refused;
  // Each listing's own problems first, before any check across listings; a malformed listing
  // whose id another listing also has cannot be referred to: left out.
  const { problems, valid, placed } = placement(input.listings);
  const duplicate = checkIds(valid);
  if (duplicate !== null) return duplicate;
  const leftOut = input.listings.length - placed.length;
  const currency = minorUnitCurrency(input.intent.currency) as MinorUnitCurrency;
  const basis = input.basis ?? 'item';
  const decisions = outliers(valid, currency);
  const work = placed
    .map((l) => {
      const problem = problems.get(l);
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
          condition: first.condition,
        };
  return {
    ok: true,
    value: {
      currency,
      market: input.intent.location.country,
      basis,
      headline,
      noHeadline: headline !== null ? null : rows.length === 0 ? 'no_listings' : 'none_qualifies',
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
 * The invariant (PR 70's third review, rulings D and E, kept by PR 73's fourth round): no row
 * carries the label while a cheaper row of the result that qualifies for the headline is in its
 * comparison, on the result's basis. Its comparison is the qualifying rows of its condition and,
 * for a new row, the qualifying rows of unstated condition (which may headline when new was asked;
 * new and unstated are one comparison here, as in the outlier rule; N still counts the row's own
 * condition only). judgeDeal alone cannot keep it: it leaves out a peer read over 7 days before
 * `now`, so a stale cheaper headline would let a dearer fresh row claim the label. A row with a
 * cheaper row in its comparison is therefore given only its peers cheaper than it, never the
 * dearer ones or a tie: judgeDeal then finds it not the cheapest when one of them is fresh, and
 * finds no peers when none is (or when the cheaper row is of unstated condition); either way no
 * label. The other rows get every peer, as before. A row of unstated condition gets no peers, so
 * no "cheapest of N" label: judgeDeal compares no unknown condition.
 *
 * N is not `Headline.qualifiedStores`: that counts the stores of every qualifying offer, of every
 * condition asked; N counts those of the listing's own condition only.
 *
 * Cost: O(n) per call for a result of n rows; a caller labelling every row pays O(n²).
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
  if (own === undefined || ownPrice === null || own.condition === 'unknown') return [];
  const cheaper = (r: ResultRow): boolean => {
    const price = compared(r);
    return price !== null && price.amountMinor < ownPrice.amountMinor;
  };
  // For a new row, a qualifying row of unstated condition is in its comparison too.
  const compares = (r: ResultRow): boolean =>
    r.condition === own.condition || (own.condition === 'new' && r.condition === 'unknown');
  const denied = qualified.some((r) => r !== own && compares(r) && cheaper(r));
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
