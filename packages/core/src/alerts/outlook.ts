// Whether an alert can come of a watch at all, as things were last read, and if not why (S§5.8 "The
// view"). Pure. It holds no rule of its own: it asks the evaluators the sweep decides with
// (price-rules.ts, restock.ts) about the best reads a listing could give, back in stock at the
// least price there is, twice in a row. What does not fire on those fires on nothing. A reason is
// found the same way: what would fire if that one thing were otherwise.
import type {
  ListingAlerts,
  MinorUnitCurrency,
  Money,
  RulesAlerts,
  Timestamp,
  WatchAlerts,
  WatchStatus,
} from '@agentic-dasher/shared';
import { type AlertObservedRead, evaluatePriceAlert } from './price-rules.ts';
import { evaluateRestock } from './restock.ts';

/** The watch's rules, as the sweep reads them. */
export interface OutlookRules {
  /** Adopted from the first real read (S§5.8 Intake); null before it. */
  readonly currency: MinorUnitCurrency | null;
  readonly targetPrice: Money | null;
  readonly dropBasisPoints: number | null;
  /** The reference the person set; null when a drop is measured from the listing's own prices. */
  readonly userReference: Money | null;
  /** The person asked to be told of a restock. */
  readonly restockAsked: boolean;
  /** When that rule was last switched on, which is what the sweep goes by; null while it is off. */
  readonly restockOnSince: Timestamp | null;
}

const ON_SINCE = '2000-01-01T00:00:00.000Z';
const at = (minute: number): Timestamp => `2000-01-02T00:0${minute}:00.000Z`;
const NOW = at(3);

/** Out of stock, then in stock at the least price there is, and that read confirmed. */
function bestReads(currency: MinorUnitCurrency): readonly AlertObservedRead[] {
  const read = (id: number, availability: 'in' | 'out'): AlertObservedRead => ({
    kind: 'observation',
    observationId: id,
    observedAt: at(id),
    currency,
    price: 1,
    availability,
    readPath: 'platform_json',
    rung: 'api',
  });
  return [read(1, 'out'), read(2, 'in'), read(3, 'in')];
}

/** Whether any rule fires on the best reads in `read`, for a watch whose currency is `currency`. */
function fires(rules: OutlookRules, currency: MinorUnitCurrency, read: MinorUnitCurrency): boolean {
  const reads = bestReads(read);
  const { targetPrice, dropBasisPoints } = rules;
  const price = evaluatePriceAlert({
    now: NOW,
    watch: {
      currency,
      // With none of the person's own, the listing's past prices decide: as high as they come.
      referencePrice: rules.userReference ?? { amountMinor: Number.MAX_SAFE_INTEGER, currency },
      targetPrice,
      dropBasisPoints,
      cooldownSeconds: 0,
    },
    reads,
    lastAcceptedPriceAlert: null,
  });
  if (price.fire) return true;
  return evaluateRestock({
    now: NOW,
    watch: {
      currency,
      targetPrice,
      restockRuleOnSince: rules.restockOnSince === null ? null : ON_SINCE,
      lastAcceptedRestockAt: null,
    },
    listings: [{ listingId: 1, reads }],
  }).fire;
}

/** Whether the watch's rules can fire on any read at all. */
export function rulesOutlook(rules: OutlookRules): RulesAlerts {
  const { currency: own, targetPrice: target } = rules;
  // A watch with no currency takes one from a read to come: the one that suits its rules best.
  const currency = own ?? target?.currency ?? 'USD';
  const can = (more: Partial<OutlookRules> = {}) =>
    fires({ ...rules, ...more }, currency, currency);
  if (can()) return { can: true };
  if (
    own !== null &&
    target !== null &&
    target.currency !== own &&
    can({ targetPrice: { ...target, currency: own } })
  ) {
    return { can: false, reason: 'target_currency', target: target.currency, watch: own };
  }
  if (rules.restockAsked && can({ restockOnSince: ON_SINCE })) {
    return { can: false, reason: 'restock_not_on' };
  }
  return { can: false, reason: 'out_of_reach' };
}

/**
 * Whether an alert can come of a listing nothing else stands in the way of. `read` is the currency
 * its newest price was read in; null when none was.
 */
export function listingOutlook(rules: OutlookRules, read: MinorUnitCurrency | null): ListingAlerts {
  const own = rulesOutlook(rules);
  if (own.can !== true) return own;
  const { currency } = rules;
  if (read === null || currency === null) return { can: null, reason: 'no_price_yet' };
  if (fires(rules, currency, read)) return { can: true };
  return { can: false, reason: 'other_currency', watch: currency, read };
}

export interface WatchOutlookInput {
  readonly rules: OutlookRules;
  readonly status: WatchStatus;
  /** What is so of each listing the watch follows. */
  readonly listings: readonly ListingAlerts[];
  /** A lookup is waiting, which may find a listing to follow. */
  readonly looking: boolean;
}

/** The same of the whole watch (see `WatchAlerts`). */
export function watchOutlook(input: WatchOutlookInput): WatchAlerts {
  const { status, listings } = input;
  if (status === 'archived') return { can: false, reason: 'archived' };
  const own = rulesOutlook(input.rules);
  if (own.can !== true) return own;
  // Nothing is read for a paused watch, so nothing its listings say ends by itself.
  if (status === 'paused') return { can: false, reason: 'paused' };
  return ofListings(listings, input.looking);
}

function ofListings(listings: readonly ListingAlerts[], looking: boolean): WatchAlerts {
  const [first] = listings;
  if (first === undefined) {
    return looking
      ? { can: null, reason: 'no_price_yet' }
      : { can: false, reason: 'nothing_followed' };
  }
  const some = listings.find((l) => l.can === true) ?? listings.find((l) => l.can === null);
  if (some !== undefined) return some;
  return listings.every((l) => isSame(l, first)) ? first : { can: false, reason: 'each_listing' };
}

/** The same answer: the same reason, with the same currencies or condition. */
function isSame(a: ListingAlerts, b: ListingAlerts): boolean {
  const parts = (x: ListingAlerts) => Object.entries(x).sort(([p], [q]) => (p < q ? -1 : 1));
  return JSON.stringify(parts(a)) === JSON.stringify(parts(b));
}
