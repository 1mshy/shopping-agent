// The watch API (S§5.8 Intake, S§5.12 Watches) and the stored `watch.rules_json`. The server's
// routes validate every body and query with these schemas, and the web client imports the same
// schemas and types. Money is always Money: an amount and its currency together (S§2.2).
import { z } from 'zod';
import { Id, type Timestamp } from './common.ts';
import type { ListingCurrency, MinorUnitCurrency } from './currency.ts';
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
export type AlertDeliveryState = 'accepted' | 'awaiting_delivery' | 'undelivered';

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
    readonly error: string | null;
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
 * A listing's open run of gone reads that has not (yet) confirmed it gone (S§5.8 "Gone listings"):
 * the page read as gone `reads` times since `since` and is still read on its normal schedule.
 * `withheld` is `store_wide` when the run already meets the confirmation rule but confirmation is
 * held because other pages of the same store look gone at the same time (guard (ii)).
 */
export interface ListingGoneRun {
  readonly reason: GoneReason | null;
  readonly since: Timestamp;
  readonly reads: number;
  readonly withheld: 'store_wide' | null;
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
  readonly condition: Condition;
  /** Shown with a flag; left out of the reference and of new-item alerts (S§5.8). */
  readonly conditionUnknown: boolean;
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
