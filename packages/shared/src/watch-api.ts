// The watch API (S§5.8 Intake, S§5.12 Watches) and the stored `watch.rules_json`. The server's
// routes validate every body and query with these schemas, and the web client imports the same
// schemas and types. Money is always Money: an amount and its currency together (S§2.2).
import { z } from 'zod';
import { Id, type Timestamp } from './common.ts';
import type { ListingCurrency, MinorUnitCurrency } from './currency.ts';
import { PlatformProductId } from './listing.ts';
import { Money } from './money.ts';
import type {
  Availability,
  Condition,
  NotificationKind,
  ReadFailureCause,
  ReferenceKind,
  TrustTier,
  WatchKind,
  WatchListingAddedBy,
  WatchListingRole,
  WatchLookupState,
} from './vocab.ts';

/** A drop threshold in basis points: 0 < bp < 10000 (500 = 5%). */
export const DropBasisPoints = z.int().gt(0).lt(10_000);

/**
 * `watch.rules_json`. The target price carries its own currency (it is Money); it is compared only
 * with prices in that same currency, never converted (S§2.2). The cooldown is the `cooldown_s`
 * column and the restock switch's time is `restock_enabled_at`, so neither is repeated here.
 */
export const WatchRules = z.strictObject({
  targetPrice: Money.nullable(),
  dropBasisPoints: DropBasisPoints.nullable(),
  restock: z.boolean(),
});
export type WatchRules = z.infer<typeof WatchRules>;

/**
 * POST /watches: one link or one name, and optional rules. Range checks (a positive target, the
 * drop band, a cooldown of at least an hour) are the intake decision's, so they answer its refusal
 * codes; this schema checks only the shapes.
 */
export const CreateWatchBody = z.strictObject({
  input: z.string().max(4000),
  targetPrice: Money.nullable().optional(),
  dropBasisPoints: z.int().nullable().optional(),
  restock: z.boolean().optional(),
  cooldownSeconds: z.int().nullable().optional(),
});
export type CreateWatchBody = z.infer<typeof CreateWatchBody>;

/**
 * PATCH /watches/:id. Every field is optional; a field left out keeps its value. `paused` pauses or
 * resumes. `referencePrice` sets a user-confirmed reference in the watch's currency, or null hands
 * the reference back to the median of verified listings (the sweep recomputes it).
 */
export const UpdateWatchBody = z.strictObject({
  targetPrice: Money.nullable().optional(),
  dropBasisPoints: z.int().nullable().optional(),
  restock: z.boolean().optional(),
  cooldownSeconds: z.int().optional(),
  paused: z.boolean().optional(),
  referencePrice: Money.nullable().optional(),
});
export type UpdateWatchBody = z.infer<typeof UpdateWatchBody>;

/**
 * POST /watches/:id/listings/:listingId/variant: follow another variant the listing's last read
 * saw, named by its key (`WatchListingVariant.choices`).
 */
export const SwitchVariantBody = z.strictObject({
  key: z.string().min(1).max(600),
});
export type SwitchVariantBody = z.infer<typeof SwitchVariantBody>;

/**
 * POST /watches/:id/listings/:listingId/product (S§5.8 "Another product at the listing's address"):
 * give the listing the product number `to` in the place of `from`, both as the page showed them
 * (`ListingProductNumber`): the one its last read was refused for, or, to take that back, the one it
 * had before.
 */
export const ProductNumberBody = z.strictObject({
  from: PlatformProductId,
  to: PlatformProductId,
});
export type ProductNumberBody = z.infer<typeof ProductNumberBody>;

/** GET /notifications: newest first, `before` an event id from the previous page. */
export const NotificationsQuery = z.strictObject({
  before: z.coerce.number().pipe(Id).optional(),
  limit: z.coerce.number().pipe(z.int().min(1).max(100)).optional(),
});
export type NotificationsQuery = z.infer<typeof NotificationsQuery>;

/** Every refusal of these routes (400, 404 or 409). */
export interface ApiError {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly fields?: Readonly<Record<string, string>>;
  };
}

export type WatchStatus = 'active' | 'paused' | 'archived';

/**
 * Why a watch's lookup did not end done (`watch.lookup_error`), as a code the UI puts in words.
 * `no_discovery_source`: nothing can search stores for a name yet; `no_product_name`: a link
 * watch whose page is gone never read a name to look for; `market_not_set`; `discovery_failed`:
 * the store search raised an error (its message goes to the log, not here);
 * `discovery_bad_answer`: it answered something other than a list; `link_not_url`: the saved
 * link is not a URL; `archived`: the watch was archived while its lookup was queued;
 * `lookup_failed`: any other cause, such as a row written before these codes.
 */
export const WATCH_LOOKUP_ERRORS = [
  'no_discovery_source',
  'no_product_name',
  'market_not_set',
  'discovery_failed',
  'discovery_bad_answer',
  'link_not_url',
  'archived',
  'lookup_failed',
] as const;
export type WatchLookupError = (typeof WATCH_LOOKUP_ERRORS)[number];
/** `unanswered`: sent until its end and no answer came, so it may have arrived (S§5.11). */
export type AlertDeliveryState = 'accepted' | 'awaiting_delivery' | 'unanswered' | 'undelivered';

/** The last alert of one kind and how its delivery stands (S§2.11). */
export interface WatchLastAlert {
  readonly eventId: number;
  readonly createdAt: Timestamp;
  readonly delivery: AlertDeliveryState;
  /** When it counts as delivered; null while it does not. */
  readonly acceptedAt: Timestamp | null;
  readonly price: Money | null;
}

export interface WatchView {
  readonly id: number;
  readonly kind: WatchKind;
  readonly input: string;
  readonly market: string;
  /** Adopted from the first real read; null until then. */
  readonly currency: MinorUnitCurrency | null;
  readonly rules: WatchRules;
  /** True when the target's currency is not the adopted one: it is never compared (S§2.2). */
  readonly targetCurrencyMismatch: boolean;
  readonly cooldownSeconds: number;
  readonly status: WatchStatus;
  /** Whether an alert can come of the watch as things were last read, and if not, why. */
  readonly alerts: WatchAlerts;
  /**
   * An active watch that gets no price at the moment: of every page it follows that is not confirmed
   * gone, the last three reads or more failed. False where the one reason is another product number
   * at those addresses, which `alerts` says.
   */
  readonly noShopReadable: boolean;
  readonly createdAt: Timestamp;
  readonly pausedAt: Timestamp | null;
  readonly archivedAt: Timestamp | null;
  readonly restockEnabledAt: Timestamp | null;
  readonly reference: { readonly price: Money; readonly kind: ReferenceKind } | null;
  readonly lookup: {
    readonly state: WatchLookupState;
    readonly queuedAt: Timestamp;
    readonly dueAt: Timestamp | null;
    readonly attempts: number;
    readonly error: WatchLookupError | null;
  } | null;
  readonly counts: {
    readonly tracked: number;
    readonly candidate: number;
    readonly excluded: number;
  };
  readonly lastAlerts: {
    readonly price_drop: WatchLastAlert | null;
    readonly restock: WatchLastAlert | null;
  };
}

/** `current`: the latest read produced it; `stale`: a later read failed or had no price. */
export type PriceFreshness = 'current' | 'stale' | 'none';

/**
 * Why a listing's product page reads as gone (S§5.8 "Gone listings"): `not_found`, the page
 * answered 404 or 410; `redirected_home`, its URL redirected to the store's home page;
 * `redirected_listing`, to a collection, category or search page of the same store. A redirect
 * counts only when the platform's own product endpoint answered 404 or 410 in the same check.
 */
export const GONE_REASONS = ['not_found', 'redirected_home', 'redirected_listing'] as const;
export type GoneReason = (typeof GONE_REASONS)[number];

/**
 * Which variant a listing tracks and how it was chosen (S§5.2 "Variant coupling", S§5.12). Names
 * are page text, shown as data; no price is given here.
 */
export interface WatchListingVariant {
  /** How the store names the tracked variant; null when no read has named it yet. */
  readonly label: string | null;
  /**
   * `default`: neither the link nor its options named one, so the first read took the plain
   * product, the cheapest (the owner's ruling of 2026-11-29); `person`: the user chose it; `link`:
   * the pasted link (or the options found with it) named it.
   */
  readonly chosenBy: 'default' | 'person' | 'link';
  /** The other variants the last read saw: each can be followed instead. */
  readonly choices: readonly { readonly key: string; readonly label: string }[];
  /** When those variants were seen; null when no read recorded any. */
  readonly seenAt: Timestamp | null;
}

/** One priced observation as the listing view shows it: effective price and sticker, never a model figure. */
export interface ListingPriceRead {
  readonly effective: Money | null;
  readonly sticker: Money | null;
  readonly observedAt: Timestamp;
  readonly observationId: number;
}

/**
 * A listing's open run of gone reads that has not confirmed it gone (S§5.8 "Gone listings"): the
 * page read as gone `reads` times since `since`, and it is still read on its normal schedule.
 * `storeWide`: other pages of the same store read as gone by redirect around the same time and the
 * store's product endpoint has not answered since (guard (ii) holds now). That is a fact about the
 * store now, not the recorded reason a confirmation was withheld (which is not stored).
 */
export interface ListingGoneRun {
  readonly reason: GoneReason | null;
  readonly since: Timestamp;
  readonly reads: number;
  readonly storeWide: boolean;
}

/** POST …/unblock answers the listing, and whether anything changed (it was gone or blocked). */
export interface UnblockResponse {
  readonly changed: boolean;
  readonly listing: WatchListingView;
}

/**
 * The shop's own number of the listing's product (S§5.8 "Another product at the listing's address").
 * `refused`: the other number the last read was answered with and refused for; null once any other
 * read is the last. `taken`: a person said that what the shop has under `now` is still their
 * product, when, and the number the listing had `before`; null when nobody did, when it was taken
 * back, or when the listing has that number again. `ended`: the last such word ended by itself, at the
 * read that found the product the listing had before; null when there was none, when one holds or was
 * taken back, and 30 days after that read unless `refused` is there.
 */
export interface ListingProductNumber {
  readonly now: string;
  readonly refused: string | null;
  readonly taken: { readonly at: Timestamp; readonly before: string } | null;
  readonly ended: Timestamp | null;
}

/** POST …/product answers the listing, and whether its number changed: false on an old page. */
export interface ProductNumberResponse {
  readonly changed: boolean;
  readonly listing: WatchListingView;
}

/** What a listing that says it is not new says it is; `used` whatever the grade. */
export type NotNew = 'open_box' | 'refurbished' | 'used' | 'for_parts';

/**
 * Whether a watch's own rules can send an alert at all, whatever price is read (S§5.8), and if not,
 * why: `target_currency`, its only rule is a target in another currency than the watch's;
 * `restock_not_on`, restock is asked for and was never switched on; `out_of_reach`, no price could
 * meet a rule it has, or it has none. Only a person can end these.
 */
export type RulesAlerts =
  | { readonly can: true }
  | {
      readonly can: false;
      readonly reason: 'target_currency';
      readonly target: MinorUnitCurrency;
      readonly watch: MinorUnitCurrency;
    }
  | { readonly can: false; readonly reason: 'restock_not_on' | 'out_of_reach' };

/**
 * Whether a watch's alert rules can send an alert of a listing it follows, as things were last
 * read, and if not, the first reason they find (S§5.8): `marked_wrong`, a person said it is another
 * product; `unconfirmed`, nothing has confirmed that it is this one (S§5.4); `gone`, its page is;
 * `store_blocked`; `other_product`, its last read was answered with another product number and
 * refused, which ends by itself if its own product comes back, or by the person's word that it is
 * still theirs; `condition`, it says it is not new (`says`) and the watch does not ask for that,
 * which the person ends for this listing by `track`; the watch's rules (`RulesAlerts`); and
 * `other_currency`, its newest price was read in another currency than the watch's, which a read in
 * the watch's ends by itself. `can: null` is not known yet: it depends on the next price read (no
 * read has given one with its currency, or the watch has no currency yet). A price that meets no
 * rule, a drop not confirmed or a cooldown can each still mean no alert.
 */
export type ListingAlerts =
  | RulesAlerts
  | { readonly can: null; readonly reason: 'no_price_yet' }
  | {
      readonly can: false;
      readonly reason: 'marked_wrong' | 'unconfirmed' | 'gone' | 'store_blocked' | 'other_product';
    }
  | { readonly can: false; readonly reason: 'condition'; readonly says: NotNew }
  | {
      readonly can: false;
      readonly reason: 'other_currency';
      readonly watch: MinorUnitCurrency;
      readonly read: MinorUnitCurrency;
    };

/**
 * The same of the whole watch: it can when one listing can. A reason of `ListingAlerts` holds for
 * every listing it follows; `each_listing`: none can, and not all for one reason. An archived watch
 * says so whatever else is so; a paused one says so unless its own rules (`RulesAlerts`) cannot,
 * which resuming would not mend.
 */
export type WatchAlerts =
  | ListingAlerts
  | {
      readonly can: false;
      readonly reason: 'archived' | 'paused' | 'nothing_followed' | 'each_listing';
    };

/**
 * A drop that the watch's rule finds at a listing's newest read and does not tell, because the page
 * changed what it sells: the goods never cost more in the condition they have now (S§5.8 "A drop is
 * of the same goods"). `from` is what the drop is measured from, the listing's own recent prices.
 */
export interface UntoldDrop {
  readonly price: Money;
  readonly from: Money;
}

export interface WatchListingView {
  readonly listingId: number;
  readonly role: WatchListingRole;
  readonly addedBy: WatchListingAddedBy;
  readonly url: string;
  /** The title the store gives the product; '' until a read names it. */
  readonly title: string;
  readonly storeHost: string;
  readonly trustTier: TrustTier;
  readonly trustReasons: readonly string[];
  /**
   * The newest condition its page stated: a later read that states none does not take it back. Where
   * that is only `used`, which has no grade, the word its title or an option gives (S§5.5).
   */
  readonly condition: Condition;
  /** No read has stated one. Shown with a flag; left out of the reference, as `used` is (S§5.8). */
  readonly conditionUnknown: boolean;
  /** Whether alerts can come of it, and if not, why; null for a listing the watch does not follow. */
  readonly alerts: ListingAlerts | null;
  /** Null for none, for a listing no alert can come of, and on a watch that is not active. */
  readonly dropNotTold: UntoldDrop | null;
  /**
   * The listing's own currency (S§2.2: currency belongs to the listing), recorded by its first
   * priced read; `unknown` until then. `price` is only ever in this currency once it is known.
   */
  readonly currency: ListingCurrency;
  /**
   * The latest priced read in the listing's own currency (or, while that is `unknown`, in any),
   * with the sticker beside it. Its freshness says whether the latest read produced it.
   */
  readonly price: ListingPriceRead | null;
  readonly freshness: PriceFreshness;
  /**
   * The newest priced read when it is in a currency other than the listing's: shown as such, never
   * compared with the listing's prices and never its "current" price. Null otherwise.
   */
  readonly otherCurrencyRead: ListingPriceRead | null;
  readonly availability: Availability;
  /** When the read that gave `availability` was made; null when no read has told it. */
  readonly availabilityAt: Timestamp | null;
  /** The newest observation of any kind; null while no read has produced one. */
  readonly lastObservedAt: Timestamp | null;
  readonly lastReadAt: Timestamp | null;
  readonly consecutiveErrors: number;
  readonly lastError: ReadFailureCause | null;
  readonly nextCheckAt: Timestamp | null;
  /** The variant tracked and the others seen; null when the listing names none. */
  readonly variant: WatchListingVariant | null;
  /**
   * Set once the listing's page is confirmed gone (S§5.8 "Gone listings": at least three gone reads
   * spanning at least a day, with no observed read and no answering page between them): it is read
   * once a week, never alerts and does not count toward the reference until its page answers again
   * or the person unblocks it. `reason` is null only for a row whose reason was not recorded.
   */
  readonly gone: { readonly at: Timestamp; readonly reason: GoneReason | null } | null;
  /** Gone reads not (yet) confirmed: null when the page answered last, or once `gone` is set. */
  readonly goneRun: ListingGoneRun | null;
  /** This watch's lookups do not add the listing's page back while it is gone. */
  readonly blocked: boolean;
  /** Its product's number at the shop; null while none is known. */
  readonly product: ListingProductNumber | null;
}

export interface WatchDetail {
  readonly watch: WatchView;
  readonly listings: readonly WatchListingView[];
}

/** POST /watches answers the watch, and whether it was created (201) or already there (200). */
export interface CreateWatchResponse {
  readonly created: boolean;
  readonly watch: WatchView;
}

export interface HistoryPoint {
  readonly observationId: number;
  readonly observedAt: Timestamp;
  readonly currency: string;
  readonly effective: number | null;
  readonly sticker: number | null;
  readonly availability: Availability;
}

export interface ListingHistory {
  readonly listingId: number;
  /**
   * The listing's own currency: the price line is drawn from the points in it, and points in any
   * other currency are left out of it (never converted). `unknown` until a priced read records it.
   */
  readonly currency: ListingCurrency;
  readonly points: readonly HistoryPoint[];
}

export interface NotificationItem {
  readonly eventId: number;
  readonly kind: NotificationKind;
  readonly createdAt: Timestamp;
  readonly watchId: number | null;
  readonly listingId: number | null;
  readonly title: string;
  readonly body: string;
  readonly url: string | null;
  /** The in-app delivery's state; null when the event has no in-app delivery. */
  readonly inApp: 'pending' | 'accepted' | 'failed' | null;
}

export interface NotificationsPage {
  readonly items: readonly NotificationItem[];
  /** Pass as `before` for the next page; null on the last page. */
  readonly next: number | null;
}
