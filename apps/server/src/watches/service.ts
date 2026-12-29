// The watch service (S§5.8 Intake, S§2.9 save first): create, change and read watches, on the
// tables of migrations 0001 and 0002. It never fetches a page, writes an observation or evaluates
// an alert: the sweep (apps/server/src/sweep) reads the rows this writes, the listings whose
// `listing_check.next_check_at` is due.
//
// Save first: `create` commits the `watch` row before anything else runs. Its lookup (`runLookup`,
// also the `watch-lookup` job) then writes what a link needs (store, listing, watch_listing,
// listing_check due now) or, for a name, asks the injected `discover` for candidates. One run at a
// time: a run holds the lookup by a lease on `lookup_due_at` (`claimLookup`).
//
// Gone listings (S§5.8; the owner's ruling of 2026-11-29): when the sweep confirms a listing's
// page gone, it blocks the page for each watch that followed it (`watch_blocked_url`, one row per
// watch and listing) and queues their lookups (or asks a queued one to run once more). A lookup
// then never links a blocked page or a page confirmed gone (compared by page, without a
// `#variant=` key), searches the gone listings' stores first, offers the product pages they were
// redirected to, and, for a link watch, searches by the product its own listing read (title,
// brand, MPN, GTIN), against which every result is judged. A moved product is a new listing with a
// history of its own. A gone listing is read once a week; when its page answers again, or the
// person unblocks it, its gone state and every block it caused are cleared, for every watch.
import {
  canonicalText,
  checkWatchRules,
  decideMatch,
  type IntakeRefusal,
  intakeWatch,
  isTrackingParameter,
  type ListingUrlInput,
  listingOutlook,
  MATCHER_VERSION,
  type MatchAsked,
  normaliseWatchInput,
  type OutlookRules,
  regionalListingUrl,
  specFingerprint,
  watchOutlook,
} from '@agentic-dasher/core';
import { type Database, schema, writeVerdict } from '@agentic-dasher/db';
import {
  type Availability,
  GONE_REASONS,
  type GoneReason,
  type ListingAlerts,
  type ListingGoneRun,
  type ListingProductNumber,
  type MinorUnitCurrency,
  type Money,
  type ProductNumberBody,
  type ProductNumberResponse,
  type ReadFailureCause,
  type ReferenceKind,
  type TrustTier,
  type UnblockResponse,
  type VariantPin,
  type VariantsSeen,
  WATCH_LOOKUP_ERRORS,
  type WatchDetail,
  type WatchKind,
  type WatchLastAlert,
  type WatchListingAddedBy,
  type WatchListingRole,
  type WatchListingVariant,
  type WatchListingView,
  type WatchLookupError,
  type WatchLookupState,
  WatchRules,
  type WatchStatus,
  type WatchView,
} from '@agentic-dasher/shared';
import { VARIANT_PARAMS } from '@agentic-dasher/sources';
import { and, asc, desc, eq, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { marketPrefixOf } from '../directory/storefront.ts';
import { initialStoreTrust } from '../directory/trust.ts';
import { deliveryStatus, gatingDeliveries, lastAcceptedAlert } from '../notify/gating.ts';
import { storeWideGone } from '../sweep/check.ts';
import { conditionHoldOf, shownConditionOf } from '../sweep/condition.ts';
import { refreshReference } from '../sweep/evaluate.ts';
import { pageUrlOf } from '../sweep/gone.ts';
import {
  askedOf,
  CODE_ONLY_VERSIONS,
  cachedVerdict,
  identityOf,
  linkWatchAskedOf,
  saveCodeDecision,
  verdictKeys,
} from '../sweep/identity.ts';
import { errorSummary, type SweepLogger, stderrLogger } from '../sweep/log.ts';
import {
  anewOf,
  asItWas,
  beginAnew,
  refusedNumber,
  takeNumber,
  takeNumberBack,
  takenNumber,
} from '../sweep/other-product.ts';
import { hasHadTitle, titleKey } from '../sweep/own.ts';
import { GONE_RECHECK_MS, readWatchRules } from '../sweep/policy.ts';
import {
  activeTrackingWatchIds,
  checkOf,
  immediate,
  itsOwn,
  type ListingRow,
  latestObservation,
  listingById,
  type Member,
  pinOf,
  type StoreRow,
  sweepObservation,
  titlesOf,
  trackedMembers,
  variantsSeenOf,
  wordEndedAt,
} from '../sweep/rows.ts';

export { askedOf as askedFor } from '../sweep/identity.ts';

/** How long a listing says that a person's word on its product ended by itself (S§5.8). */
const WORD_ENDED_SHOWN_MS = 30 * 24 * 3_600_000;

export const WATCH_ERROR_CODES = [
  'invalid',
  'not_found',
  'market_not_set',
  'currency_mismatch',
  'no_currency_yet',
  'archived',
] as const;
export type WatchErrorCode = (typeof WATCH_ERROR_CODES)[number] | IntakeRefusal;

export class WatchError extends Error {
  readonly code: WatchErrorCode;
  readonly fields: Readonly<Record<string, string>> | undefined;
  constructor(code: WatchErrorCode, message: string, fields?: Record<string, string>) {
    super(message);
    this.name = 'WatchError';
    this.code = code;
    this.fields = fields;
  }
}

const REFUSAL_TEXT: Record<IntakeRefusal, [field: string, message: string]> = {
  not_one_link_or_name: ['input', 'Enter one product link or name (up to 1,000 characters).'],
  not_an_http_link: ['input', 'Use an http or https product link without login details.'],
  target_not_positive: ['targetPrice', 'A target price must be greater than zero.'],
  drop_out_of_range: ['dropBasisPoints', 'A price drop must be more than 0% and less than 100%.'],
  cooldown_too_short: ['cooldownSeconds', 'The alert cooldown must be at least one hour.'],
};

function refused(code: IntakeRefusal): WatchError {
  const [field, message] = REFUSAL_TEXT[code];
  return new WatchError(code, message, { [field]: message });
}

/** The user's configured market (S§2.3), from settings; null before the wizard set it. */
export interface UserMarketSetting {
  readonly country: string;
  readonly currency: MinorUnitCurrency;
  readonly language: string;
}

/** The storefronts of a store that runs several, from the store directory, for a pasted host. */
export type StorefrontsFor = (
  host: string,
) => Pick<ListingUrlInput, 'storefronts' | 'listingId'> | null;

/**
 * One listing a discovery source found for a name (the store directory's in-store search, S§5.2).
 * Everything in it is page text: data that is matched and stored, never an instruction (S§2.7).
 */
export interface Candidate {
  /** The listing's URL as the store gave it (http or https). */
  readonly url: string;
  /** The store's host, lower case. */
  readonly storeHost: string;
  /** The Shopify market prefix the result was found under ("/en-ca"), or "" for none. */
  readonly marketPrefix: string;
  readonly title: string;
  /** Identifiers the store states for it. */
  readonly gtin: string | null;
  readonly mpn: string | null;
  readonly sku: string | null;
  readonly brand: string | null;
  /** Variant options as the store names them. */
  readonly variant: Readonly<Record<string, string>>;
}

export interface DiscoverRequest {
  readonly name: string;
  readonly market: UserMarketSetting;
  readonly signal: AbortSignal;
  /**
   * Stores to search first, in this order: the stores of the watch's gone listings, where the
   * product may have moved to a new URL (S§5.8 "Gone listings"). Absent or empty: none.
   */
  readonly preferStores?: readonly { readonly host: string; readonly marketPrefix: string }[];
  /** True for a result the watch never adds (a blocked or gone page); such results are dropped. */
  readonly isBlocked?: (url: string) => boolean;
}

export type Discover = (request: DiscoverRequest) => Promise<readonly Candidate[]>;

export interface WatchServiceDeps {
  readonly db: Database;
  /** Milliseconds since the epoch (an injected clock in tests). */
  readonly now: () => number;
  readonly market: () => UserMarketSetting | null;
  /** Called after a lookup made listings due, so the sweep can be triggered. */
  readonly onListingsDue?: () => void;
  /** The candidate source for a name; absent until the store directory is wired. */
  readonly discover?: Discover;
  readonly storefrontsFor?: StorefrontsFor;
  /** Where a failed lookup's cause is logged (an exception's message); default: stderr. */
  readonly log?: SweepLogger;
}

export interface CreateWatchInput {
  readonly input: string;
  readonly targetPrice?: Money | null;
  readonly dropBasisPoints?: number | null;
  readonly restock?: boolean;
  readonly cooldownSeconds?: number | null;
}

export interface UpdateWatchInput {
  readonly targetPrice?: Money | null;
  readonly dropBasisPoints?: number | null;
  readonly restock?: boolean;
  readonly cooldownSeconds?: number;
  readonly paused?: boolean;
  readonly referencePrice?: Money | null;
}

/** Delays between lookup attempts that failed for a reason a retry may change. */
export const LOOKUP_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 6 * 3_600_000];
/** After this many failed attempts a lookup ends `failed`. */
export const LOOKUP_MAX_ATTEMPTS = 6;
/**
 * A lookup being run holds its watch by moving `lookup_due_at` this far ahead (a lease): the
 * `watch-lookup` job and a second caller leave it alone meanwhile (the duplicate lookup PR 48's
 * check found), and a run that dies leaves it due again then. Longer than the job's deadline.
 */
export const LOOKUP_LEASE_MS = 10 * 60_000;

/** Why a link watch whose page is gone cannot look for the product by name. */
export const NO_PRODUCT_NAME: WatchLookupError = 'no_product_name';

export const NO_DISCOVERY_SOURCE: WatchLookupError = 'no_discovery_source';

/**
 * The text `watch.lookup_error` held before it held codes (PR 59), read back as codes. Anything
 * else that is not a code (an exception's message stored then) is `lookup_failed`.
 */
const LEGACY_LOOKUP_ERRORS: Readonly<Record<string, WatchLookupError>> = {
  'the gone listing never read a product name to look for; paste a name or another link':
    'no_product_name',
  'no discovery source is configured yet: a name is looked up once the store directory can search stores':
    'no_discovery_source',
  'the market is not set': 'market_not_set',
  'the discovery source answered something other than a list': 'discovery_bad_answer',
  'the saved link is not a URL': 'link_not_url',
};

/** A stored lookup error as the view's code (the column is free text: no migration). */
export function lookupErrorCode(stored: string | null): WatchLookupError | null {
  if (stored === null) return null;
  if ((WATCH_LOOKUP_ERRORS as readonly string[]).includes(stored))
    return stored as WatchLookupError;
  return LEGACY_LOOKUP_ERRORS[stored] ?? 'lookup_failed';
}

const iso = (ms: number): string => new Date(ms).toISOString();

type WatchRow = typeof schema.watch.$inferSelect;

function statusOf(w: Pick<WatchRow, 'archivedAt' | 'pausedAt'>): WatchStatus {
  return w.archivedAt !== null ? 'archived' : w.pausedAt !== null ? 'paused' : 'active';
}

function rulesOf(w: WatchRow): WatchRules {
  const parsed = WatchRules.safeParse(w.rules);
  if (parsed.success) return parsed.data;
  // A row written by something else; shown with no rule rather than guessed.
  return { targetPrice: null, dropBasisPoints: null, restock: w.restockEnabledAt !== null };
}

/** S§5.3's candidate filter caps. */
export const MAX_LINKS_PER_HOST = 2;
export const MAX_CANDIDATE_HOSTS = 25;

/** Variant options that fit listing.variant_json (StoreText keys, values of 1-200 characters). */
function cleanVariant(variant: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (variant === null || typeof variant !== 'object') return out;
  for (const [name, value] of Object.entries(variant)) {
    if (
      typeof value === 'string' &&
      /^\S(?:.{0,98}\S)?$/.test(name) &&
      value.length >= 1 &&
      value.length <= 200
    ) {
      out[name] = value;
    }
  }
  return out;
}

/**
 * The variant options a pasted link stores in `listing.variant_json` (S§5.2, S§5.8 Intake): every
 * query parameter except the variant-naming ones (`VARIANT_PARAMS`: `?variant=42` stays in the URL,
 * where each reader's URL rule reads it; stored as an option named `variant` it matched no store,
 * the root cause the re-read of 2026-11-29 found) and the tracking ones (packages/core
 * `isTrackingParameter`, the one list). What is left (`?color=Red`)
 * is what the store's page may select by option, and nothing else reads it. Rows stored before
 * this keep their options; the ladder drops those that repeat the URL's own variant-naming
 * parameters (`withoutUrlEcho`).
 */
function variantOf(url: URL): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of url.searchParams) {
    const key = name.toLowerCase();
    if (VARIANT_PARAMS.has(key) || isTrackingParameter(key)) continue;
    // listing.variant_json holds option names as the store writes them (StoreText) and values.
    if (/^\S(?:.{0,98}\S)?$/.test(name) && value.length >= 1 && value.length <= 200) {
      out[name] = value;
    }
  }
  return out;
}

/**
 * What the matcher reads of a variant pinned by default (S§5.4): the options the read gave it and
 * its name as the store writes it ("500GB"), as variant text beside the listing's title.
 */
function pinEvidence(pin: VariantPin): Record<string, string> {
  const options = pin.options ?? {};
  return Object.hasOwn(options, 'variant') ? { ...options } : { ...options, variant: pin.label };
}

/** The address a listing shows: its page, without the `#variant=` key a followed variant adds. */
const pageOf = pageUrlOf;

/** A stored gone reason, or null for one this code does not know. */
function goneReasonOf(value: string | null): GoneReason | null {
  return (GONE_REASONS as readonly string[]).includes(value ?? '') ? (value as GoneReason) : null;
}

/**
 * What the watch view shows of a listing's variant (S§5.12): which one it tracks (the last read's
 * name for it, else the pin's), how it was chosen, and the other variants that read saw, each a
 * choice. Variants are compared by key. Null when the listing has neither a pin nor a record of
 * variants.
 */
function variantView(
  pin: VariantPin | null,
  seen: VariantsSeen | null,
): WatchListingVariant | null {
  if (pin === null && seen === null) return null;
  const all = seen?.seen ?? [];
  const key = pin?.key ?? seen?.chosen ?? null;
  const tracked = key === null ? undefined : all.find((s) => s.key === key);
  return {
    label: tracked?.label ?? pin?.label ?? null,
    chosenBy: pin?.by ?? 'link',
    choices: all.filter((s) => s !== tracked).map((s) => ({ key: s.key, label: s.label })),
    seenAt: seen?.observedAt ?? null,
  };
}

export function createWatchService(deps: WatchServiceDeps) {
  const { db } = deps;
  const log = deps.log ?? stderrLogger;
  const o = db.orm;
  const { watch, watchListing, watchBlockedUrl, listing, listingCheck, store, priceObservation } =
    schema;

  function row(profileId: number, id: number): WatchRow {
    const w = o
      .select()
      .from(watch)
      .where(and(eq(watch.id, id), eq(watch.profileId, profileId)))
      .get();
    if (w === undefined) throw new WatchError('not_found', 'no such watch');
    return w;
  }

  function lastAlert(
    profileId: number,
    watchId: number,
    kind: 'price_drop' | 'restock',
  ): WatchLastAlert | null {
    const latest = o
      .select({ id: schema.notificationEvent.id, createdAt: schema.notificationEvent.createdAt })
      .from(schema.notificationEvent)
      .where(
        and(
          eq(schema.notificationEvent.profileId, profileId),
          eq(schema.notificationEvent.watchId, watchId),
          eq(schema.notificationEvent.kind, kind),
        ),
      )
      .orderBy(desc(schema.notificationEvent.createdAt), desc(schema.notificationEvent.id))
      .limit(1)
      .get();
    if (latest === undefined) return null;
    const accepted = lastAcceptedAlert(db, { profileId, watchId, kind });
    const mine = accepted?.eventId === latest.id ? accepted : null;
    const obs = o
      .select({ effective: priceObservation.effective, currency: priceObservation.currency })
      .from(schema.notificationEvent)
      .innerJoin(priceObservation, eq(priceObservation.id, schema.notificationEvent.observationId))
      .where(and(eq(schema.notificationEvent.id, latest.id), sweepObservation()))
      .get();
    return {
      eventId: latest.id,
      createdAt: latest.createdAt,
      delivery: deliveryStatus(gatingDeliveries(db, latest.id)),
      acceptedAt: mine?.acceptedAt ?? null,
      price:
        obs === undefined || obs.effective === null || obs.currency === 'unknown'
          ? null
          : { amountMinor: obs.effective, currency: obs.currency },
    };
  }

  function view(w: WatchRow): WatchView {
    const rules = rulesOf(w);
    const counts = { tracked: 0, candidate: 0, excluded: 0 };
    for (const r of o
      .select({ role: watchListing.role, n: sql<number>`count(*)` })
      .from(watchListing)
      .where(eq(watchListing.watchId, w.id))
      .groupBy(watchListing.role)
      .all()) {
      counts[r.role] = r.n;
    }
    return {
      id: w.id,
      kind: w.kind,
      input: w.input,
      market: w.market,
      currency: w.currency,
      rules,
      targetCurrencyMismatch:
        rules.targetPrice !== null &&
        w.currency !== null &&
        rules.targetPrice.currency !== w.currency,
      cooldownSeconds: w.cooldownS,
      status: statusOf(w),
      alerts: watchOutlook({
        rules: outlookRules(w),
        status: statusOf(w),
        listings: trackedMembers(db, w.id).map((m) => listingAlerts(w, m)),
        looking: w.lookupState === 'queued',
      }),
      createdAt: w.createdAt,
      pausedAt: w.pausedAt,
      archivedAt: w.archivedAt,
      restockEnabledAt: w.restockEnabledAt,
      reference:
        w.referencePrice !== null && w.referenceKind !== null && w.currency !== null
          ? {
              price: { amountMinor: w.referencePrice, currency: w.currency },
              kind: w.referenceKind,
            }
          : null,
      lookup:
        w.lookupState === null || w.lookupQueuedAt === null || w.lookupAttempts === null
          ? null
          : {
              state: w.lookupState,
              queuedAt: w.lookupQueuedAt,
              dueAt: w.lookupDueAt,
              attempts: w.lookupAttempts,
              error: lookupErrorCode(w.lookupError),
            },
      counts,
      lastAlerts: {
        price_drop: lastAlert(w.profileId, w.id, 'price_drop'),
        restock: lastAlert(w.profileId, w.id, 'restock'),
      },
    };
  }

  /** A listing's row in a watch, with what the UI shows; every figure is a stored observation. */
  function listingView(
    watchId: number,
    r: {
      listingId: number;
      role: WatchListingRole;
      addedBy: WatchListingAddedBy;
    },
  ): WatchListingView {
    const l = o
      .select({
        url: listing.urlCanonical,
        title: listing.title,
        consecutiveErrors: listing.consecutiveErrors,
        storeHost: store.host,
        trustTier: store.trustTier,
        trustReasons: store.trustReasons,
        nextCheckAt: listingCheck.nextCheckAt,
        lastReadAt: listingCheck.lastReadAt,
        lastError: listingCheck.lastError,
        variantPin: listing.variantPin,
        variantsSeen: listing.variantsSeen,
        goneAt: listing.goneAt,
        goneReason: listingCheck.goneReason,
        goneSince: listingCheck.goneSince,
        goneReads: listingCheck.goneReads,
        currency: listing.currency,
        listing,
        store,
      })
      .from(listing)
      .innerJoin(store, eq(store.id, listing.storeId))
      .leftJoin(listingCheck, eq(listingCheck.listingId, listing.id))
      .where(eq(listing.id, r.listingId))
      .get();
    if (l === undefined) throw new WatchError('not_found', 'no such listing');
    // The listing's price is its latest priced read in its own currency (S§2.2: the currency
    // belongs to the listing); a newer read in another currency is shown beside it, never as it. Nor is
    // one of another product that a person took for the listing's until that word ended.
    const own = itsOwn(db, r.listingId);
    const pricedIn = (currency: string | null) =>
      o
        .select()
        .from(priceObservation)
        .where(
          and(
            eq(priceObservation.listingId, r.listingId),
            sweepObservation(),
            own,
            sql`${priceObservation.sticker} is not null`,
            currency === null
              ? sql`${priceObservation.currency} <> 'unknown'`
              : eq(priceObservation.currency, currency as MinorUnitCurrency),
          ),
        )
        .orderBy(desc(priceObservation.observedAt), desc(priceObservation.id))
        .limit(1)
        .get();
    const newestPriced = pricedIn(null);
    const priced = l.currency === 'unknown' ? newestPriced : pricedIn(l.currency);
    const otherCurrency =
      newestPriced !== undefined && newestPriced.id !== priced?.id ? newestPriced : undefined;
    const newestObservation = o
      .select({ observedAt: priceObservation.observedAt })
      .from(priceObservation)
      .where(and(eq(priceObservation.listingId, r.listingId), sweepObservation()))
      .orderBy(desc(priceObservation.observedAt), desc(priceObservation.id))
      .limit(1)
      .get();
    const latest = o
      .select({
        availability: priceObservation.availability,
        observedAt: priceObservation.observedAt,
      })
      .from(priceObservation)
      .where(
        and(
          eq(priceObservation.listingId, r.listingId),
          sweepObservation(),
          own,
          sql`${priceObservation.availability} <> 'unknown'`,
        ),
      )
      .orderBy(desc(priceObservation.observedAt), desc(priceObservation.id))
      .limit(1)
      .get();
    const money = (amount: number | null, currency: string): Money | null =>
      amount === null || currency === 'unknown'
        ? null
        : { amountMinor: amount, currency: currency as MinorUnitCurrency };
    // stale-read's reading: a price is current exactly when the listing's latest read produced it.
    const freshness =
      priced === undefined
        ? 'none'
        : l.consecutiveErrors === 0 && l.lastReadAt !== null && l.lastReadAt === priced.observedAt
          ? 'current'
          : 'stale';
    const priceRead = (row: NonNullable<typeof priced>) => ({
      effective: money(row.effective, row.currency),
      sticker: money(row.sticker, row.currency),
      observedAt: row.observedAt,
      observationId: row.id,
    });
    const condition = shownConditionOf(db, l.listing);
    return {
      listingId: r.listingId,
      role: r.role,
      addedBy: r.addedBy,
      url: pageOf(l.url),
      // A listing an earlier variant switch made carries its own address as its title until a
      // read names it: that address is internal, so no title is shown instead.
      title: l.title === l.url ? '' : l.title,
      storeHost: l.storeHost,
      trustTier: l.trustTier as TrustTier,
      trustReasons: Array.isArray(l.trustReasons)
        ? l.trustReasons.filter((reason): reason is string => typeof reason === 'string')
        : [],
      condition,
      conditionUnknown: condition === 'unknown',
      alerts: r.role === 'tracked' ? alertsOf(watchId, l.listing, l.store) : null,
      currency: l.currency,
      price: priced === undefined ? null : priceRead(priced),
      freshness,
      otherCurrencyRead: otherCurrency === undefined ? null : priceRead(otherCurrency),
      availability: (latest?.availability ?? 'unknown') as Availability,
      availabilityAt: latest?.observedAt ?? null,
      lastObservedAt: newestObservation?.observedAt ?? null,
      lastReadAt: l.lastReadAt ?? null,
      consecutiveErrors: l.consecutiveErrors,
      lastError: (l.lastError ?? null) as ReadFailureCause | null,
      nextCheckAt: l.nextCheckAt ?? null,
      variant: variantView(pinOf(l), variantsSeenOf(l)),
      gone: l.goneAt === null ? null : { at: l.goneAt, reason: goneReasonOf(l.goneReason ?? null) },
      goneRun: goneRunOf(r.listingId, l),
      blocked: blockedListing(watchId, r.listingId),
      product: productNumberOf(l.listing, l),
    };
  }

  /** The number the listing's product has at the shop, and what stands beside it (S§5.8). */
  function productNumberOf(
    l: ListingRow,
    check: { lastReadAt: string | null; lastError: ReadFailureCause | null },
  ): ListingProductNumber | null {
    if (l.platformProductId === null) return null;
    const taken = takenNumber(l);
    const refused = refusedNumber(l, check);
    const ended = wordEndedAt(db, l);
    const old = ended !== null && deps.now() - Date.parse(ended) >= WORD_ENDED_SHOWN_MS;
    return {
      now: l.platformProductId,
      refused,
      taken: taken === null ? null : { at: taken.at, before: taken.before.id },
      ended: old && refused === null ? null : ended,
    };
  }

  /** The same of a listing the view shows, by its row alone. */
  function alertsOf(watchId: number, l: ListingRow, s: StoreRow): ListingAlerts | null {
    const w = o.select().from(watch).where(eq(watch.id, watchId)).get();
    const linkRow = o
      .select()
      .from(watchListing)
      .where(and(eq(watchListing.watchId, watchId), eq(watchListing.listingId, l.id)))
      .get();
    if (w === undefined || linkRow === undefined) return null;
    return listingAlerts(w, { link: linkRow, listing: l, store: s });
  }

  /** What the sweep decides the watch's alerts by, from the watch's own row. */
  function outlookRules(w: WatchRow): OutlookRules {
    const { targetPrice, dropBasisPoints } = readWatchRules(w.rules);
    return {
      currency: w.currency,
      targetPrice,
      dropBasisPoints,
      userReference:
        w.referenceKind === 'user_confirmed' && w.referencePrice !== null && w.currency !== null
          ? { amountMinor: w.referencePrice, currency: w.currency }
          : null,
      restockAsked: rulesOf(w).restock,
      restockOnSince: w.restockEnabledAt,
    };
  }

  /** Whether the sweep's alert rules can send an alert of a followed listing, by their own checks. */
  function listingAlerts(
    w: WatchRow,
    m: Pick<Member, 'link' | 'listing' | 'store'>,
  ): ListingAlerts {
    const { listing: l, store: s } = m;
    const member = { watch: w, link: m.link, listing: l, store: s };
    const identity = identityOf(db, { ...member, versions: CODE_ONLY_VERSIONS });
    if (identity.markedWrong) return { can: false, reason: 'marked_wrong' };
    if (!identity.confirmed) return { can: false, reason: 'unconfirmed' };
    if (l.goneAt !== null) return { can: false, reason: 'gone' };
    if (s.trustTier === 'blocked') return { can: false, reason: 'store_blocked' };
    const says = conditionHoldOf(db, { ...member, identity }, null);
    if (says !== null) return { can: false, reason: 'condition', says };
    const newest = o
      .select({ currency: priceObservation.currency })
      .from(priceObservation)
      .where(
        and(
          eq(priceObservation.listingId, l.id),
          sweepObservation(),
          itsOwn(db, l.id),
          sql`${priceObservation.effective} > 0`,
          sql`${priceObservation.currency} <> 'unknown'`,
        ),
      )
      .orderBy(desc(priceObservation.observedAt), desc(priceObservation.id))
      .limit(1)
      .get();
    const read = newest === undefined ? null : (newest.currency as MinorUnitCurrency);
    return listingOutlook(outlookRules(w), read);
  }

  /**
   * Recomputes a watch's reference from the listings it tracks now (the sweep's own
   * `refreshReference`: no rule evaluated, but a watch with no currency yet takes that of the
   * reference it sets), in the caller's transaction. Without a market set there is no reference to
   * choose, and nothing changes.
   */
  function refreshWatchReference(watchId: number): void {
    const market = deps.market();
    if (market === null) return;
    refreshReference(
      { db, now: deps.now, market, versions: CODE_ONLY_VERSIONS, log: () => {} },
      watchId,
    );
  }

  /**
   * The open run of gone reads of a listing not confirmed gone (S§5.8 "Gone listings"), as the
   * sweep left it in listing_check; null when there is none or the listing is confirmed gone. The
   * view does not judge the confirmation rule again (the sweep does, and why it withheld one is not
   * stored); `storeWide` says only whether other pages of the store look gone by redirect now.
   */
  function goneRunOf(
    listingId: number,
    l: {
      goneAt: string | null;
      goneSince: string | null;
      goneReason: string | null;
      goneReads: number | null;
      store: StoreRow;
    },
  ): ListingGoneRun | null {
    if (l.goneAt !== null || l.goneSince === null || (l.goneReads ?? 0) < 1) return null;
    const reason = goneReasonOf(l.goneReason);
    // Guard (ii) is about redirects only: a page that answers 404 is never held for the store.
    const storeWide =
      reason !== null &&
      reason !== 'not_found' &&
      storeWideGone(db, l.store, listingId, l.goneSince);
    return { reason, since: l.goneSince, reads: l.goneReads as number, storeWide };
  }

  /**
   * A person's word that a listing is to be read afresh, for every watch that follows it: its gone
   * state and every block its confirmation caused are cleared, its failed reads no longer count, and
   * it is due now while an active watch tracks it. In the caller's transaction.
   */
  function readAfresh(listingId: number, goneAt: string | null, nowIso: string): void {
    o.delete(watchBlockedUrl).where(eq(watchBlockedUrl.listingId, listingId)).run();
    if (goneAt !== null) {
      o.update(listing).set({ goneAt: null }).where(eq(listing.id, listingId)).run();
      o.update(listingCheck)
        .set({ goneSince: null, goneReason: null, goneReads: null, movedTo: null })
        .where(eq(listingCheck.listingId, listingId))
        .run();
    }
    // The failed reads that confirmed it gone no longer count, or the first failed read after this
    // would at once count as a long run of errors and queue a new search for every watch that tracks
    // it (S§5.8 re-discovery after 3+ errors).
    o.update(listing).set({ consecutiveErrors: 0 }).where(eq(listing.id, listingId)).run();
    o.update(listingCheck)
      .set({ firstErrorAt: null, lastError: null })
      .where(eq(listingCheck.listingId, listingId))
      .run();
    rescheduleListing(listingId, nowIso);
  }

  /**
   * Recomputes when a listing is read next: due now while an active watch tracks it, else null. A
   * listing confirmed gone is due only at its weekly re-read (S§5.8 "Gone listings":
   * GONE_RECHECK_MS after its last read, not before now), whatever made it due.
   */
  function rescheduleListing(listingId: number, nowIso: string): void {
    const followed = o.get<{ n: number }>(sql`
      select count(*) as n from watch_listing wl join watch w on w.id = wl.watch_id
      where wl.listing_id = ${listingId} and wl.role = 'tracked'
        and w.archived_at is null and w.paused_at is null`);
    const gone = o
      .select({ goneAt: listing.goneAt, lastReadAt: listingCheck.lastReadAt })
      .from(listing)
      .leftJoin(listingCheck, eq(listingCheck.listingId, listing.id))
      .where(eq(listing.id, listingId))
      .get();
    if ((followed?.n ?? 0) > 0 && gone?.goneAt != null) {
      const last = Date.parse(gone.lastReadAt ?? gone.goneAt);
      const recheck = iso(Math.max(Date.parse(nowIso), last + GONE_RECHECK_MS));
      o.run(sql`
        insert into listing_check (listing_id, next_check_at, last_read_at, first_error_at, last_error)
        values (${listingId}, ${recheck}, null, null, null)
        on conflict (listing_id) do update set next_check_at = ${recheck}`);
    } else if ((followed?.n ?? 0) > 0) {
      o.run(sql`
        insert into listing_check (listing_id, next_check_at, last_read_at, first_error_at, last_error)
        values (${listingId}, ${nowIso}, null, null, null)
        on conflict (listing_id) do update set next_check_at = case
          when listing_check.next_check_at is null or listing_check.next_check_at > ${nowIso}
          then ${nowIso} else listing_check.next_check_at end`);
    } else {
      o.update(listingCheck)
        .set({ nextCheckAt: null })
        .where(eq(listingCheck.listingId, listingId))
        .run();
    }
  }

  function rescheduleWatchListings(watchId: number, nowIso: string): void {
    for (const l of o
      .select({ listingId: watchListing.listingId })
      .from(watchListing)
      .where(eq(watchListing.watchId, watchId))
      .all()) {
      rescheduleListing(l.listingId, nowIso);
    }
  }

  /** The page URLs this watch's lookups never add back (S§5.8 "Gone listings"). */
  function blockedPagesOf(watchId: number): Set<string> {
    return new Set(
      o
        .select({ url: watchBlockedUrl.urlCanonical })
        .from(watchBlockedUrl)
        .where(eq(watchBlockedUrl.watchId, watchId))
        .all()
        .map((r) => r.url),
    );
  }

  /** This watch's block of this listing (S§5.8 "Gone listings"): set while it is gone. */
  function blockedListing(watchId: number, listingId: number): boolean {
    return (
      o
        .select({ id: watchBlockedUrl.id })
        .from(watchBlockedUrl)
        .where(and(eq(watchBlockedUrl.watchId, watchId), eq(watchBlockedUrl.listingId, listingId)))
        .get() !== undefined
    );
  }

  /** The pages of every listing confirmed gone (a `#variant=` listing's page is its bare page). */
  function gonePages(): Set<string> {
    return new Set(
      o
        .select({ url: listing.urlCanonical })
        .from(listing)
        .where(isNotNull(listing.goneAt))
        .all()
        .map((r) => pageOf(r.url)),
    );
  }

  /**
   * What this watch's lookups never add (S§5.8 "Gone listings"): a page blocked for it, and a page
   * confirmed gone, whichever watch followed it (it is read only weekly, so it would add nothing).
   * A URL is compared by its page (canonical form, as intake and discovery store it, without a
   * `#variant=` key), so a gone variant listing keeps its bare page out too.
   */
  function blockedFor(watchId: number): (url: string) => boolean {
    const pages = blockedPagesOf(watchId);
    const gone = gonePages();
    return (raw) => {
      if (typeof raw !== 'string') return false;
      const n = normaliseWatchInput(raw);
      if (!n.ok || n.kind !== 'product') return false;
      const page = pageOf(n.value);
      return pages.has(page) || gone.has(page);
    };
  }

  /** Blocks a gone listing's page for this watch, with the listing's gone reason (idempotent). */
  function blockPage(w: WatchRow, l: { id: number; urlCanonical: string }, nowIso: string): void {
    const reason = o
      .select({ reason: listingCheck.goneReason })
      .from(listingCheck)
      .where(eq(listingCheck.listingId, l.id))
      .get()?.reason;
    o.insert(watchBlockedUrl)
      .values({
        profileId: w.profileId,
        watchId: w.id,
        urlCanonical: pageOf(l.urlCanonical),
        listingId: l.id,
        reason: reason ?? 'unrecorded',
        blockedAt: nowIso,
      })
      .onConflictDoNothing()
      .run();
  }

  /** The listings this watch follows whose page is confirmed gone, the latest gone first. */
  function goneListingsOf(watchId: number) {
    return o
      .select({ listing, store })
      .from(watchListing)
      .innerJoin(listing, eq(listing.id, watchListing.listingId))
      .innerJoin(store, eq(store.id, listing.storeId))
      .where(and(eq(watchListing.watchId, watchId), isNotNull(listing.goneAt)))
      .orderBy(desc(listing.goneAt), asc(listing.id))
      .all();
  }

  /**
   * The other product pages of the same store that this watch's tracked listings were last
   * redirected to (listing_check.moved_to): replacement candidates, with no title of their own, so
   * the matcher judges them like any result (S§5.8 "Gone listings").
   */
  function movedCandidatesOf(watchId: number): Candidate[] {
    return o
      .select({ url: listingCheck.movedTo, host: store.host, marketPrefix: store.marketPrefix })
      .from(watchListing)
      .innerJoin(listing, eq(listing.id, watchListing.listingId))
      .innerJoin(store, eq(store.id, listing.storeId))
      .innerJoin(listingCheck, eq(listingCheck.listingId, listing.id))
      .where(
        and(
          eq(watchListing.watchId, watchId),
          eq(watchListing.role, 'tracked'),
          isNotNull(listingCheck.movedTo),
        ),
      )
      .orderBy(asc(watchListing.id))
      .all()
      .map((r) => ({
        url: r.url as string,
        storeHost: r.host,
        marketPrefix: r.marketPrefix,
        title: '',
        gtin: null,
        mpn: null,
        sku: null,
        brand: null,
        variant: {},
      }));
  }

  /** Find or insert the store and listing by their durable keys. */
  function upsertListing(
    url: URL,
    canonicalUrl: string,
    marketPrefix: string,
    title: string,
    variant: Record<string, string>,
    nowIso: string,
  ) {
    const host = url.hostname.toLowerCase();
    const trust = initialStoreTrust(db, host);
    o.run(sql`
      insert into store (host, market_prefix, platform, platform_evidence, country, base_currency,
        markets_json, ships_to_json, search_route, read_route, identifiers_offered, is_shop,
        trust_tier, trust_reasons_json, source, fingerprinted_at, consecutive_errors, last_ok_at,
        last_error_at, last_error)
      values (${host}, ${marketPrefix}, 'unknown', null, null, 'unknown', null, null, null, null,
        null, 'unknown', ${trust.tier}, ${JSON.stringify(trust.reasons)}, 'pasted', null, 0, null, null, null)
      on conflict (host, market_prefix) do nothing`);
    const storeRow = o
      .select()
      .from(store)
      .where(and(eq(store.host, host), eq(store.marketPrefix, marketPrefix)))
      .get();
    if (storeRow === undefined) throw new Error(`store ${host} was not written`);
    const canonical = canonicalUrl;
    o.run(sql`
      insert into listing (product_id, store_id, channel, url_canonical, external_id, sku,
        seller_id, seller_kind, condition, currency, title, variant_json, trackable, first_seen_at,
        last_seen_at, gone_at, consecutive_errors)
      values (null, ${storeRow.id}, 'retail', ${canonical}, null, null, null, 'first_party',
        'unknown', 'unknown', ${title.slice(0, 500)}, ${JSON.stringify(variant)}, 1, ${nowIso},
        ${nowIso}, null, 0)
      on conflict (store_id, url_canonical) do nothing`);
    const l = o
      .select()
      .from(listing)
      .where(and(eq(listing.storeId, storeRow.id), eq(listing.urlCanonical, canonical)))
      .get();
    if (l === undefined) throw new Error(`listing ${canonical} was not written`);
    return { listing: l, store: storeRow };
  }

  function link(
    profileId: number,
    watchId: number,
    listingId: number,
    role: WatchListingRole,
    addedBy: WatchListingAddedBy,
    nowIso: string,
  ): void {
    // tracked_since (migration 0014): the instant the row took the role tracked. A row inserted
    // tracked gets now; an existing one gets now only when its role changes to tracked from
    // another, and keeps what it had otherwise (S§5.2 "Currency steering").
    o.run(sql`
      insert into watch_listing (profile_id, watch_id, listing_id, role, added_by, tracked_since)
      values (${profileId}, ${watchId}, ${listingId}, ${role}, ${addedBy},
        ${role === 'tracked' ? nowIso : null})
      on conflict (watch_id, listing_id) do update set role = excluded.role,
        tracked_since = case
          when excluded.role = 'tracked' and watch_listing.role <> 'tracked' then ${nowIso}
          else watch_listing.tracked_since end
      where watch_listing.added_by = 'discovery'`);
  }

  /**
   * Ends a run's lookup as done; or, when it was asked for again while it ran (its
   * `lookup_generation` moved: a listing of the watch was confirmed gone meanwhile, S§5.8), queued
   * again and due now, so the next run sees what the request was for.
   */
  function lookupDone(w: WatchRow, attempts: number): void {
    const now = o
      .select({ generation: watch.lookupGeneration })
      .from(watch)
      .where(eq(watch.id, w.id))
      .get();
    if (now !== undefined && (now.generation ?? 0) !== (w.lookupGeneration ?? 0)) {
      o.update(watch)
        .set({
          lookupState: 'queued',
          lookupDueAt: iso(deps.now()),
          lookupAttempts: 0,
          lookupError: null,
        })
        .where(eq(watch.id, w.id))
        .run();
      return;
    }
    o.update(watch)
      .set({ lookupState: 'done', lookupDueAt: null, lookupAttempts: attempts, lookupError: null })
      .where(eq(watch.id, w.id))
      .run();
  }

  function lookupFailed(
    watchId: number,
    attempts: number,
    error: WatchLookupError,
    nowMs: number,
  ): void {
    const transient = attempts < LOOKUP_MAX_ATTEMPTS;
    const delay =
      LOOKUP_RETRY_DELAYS_MS[Math.min(attempts - 1, LOOKUP_RETRY_DELAYS_MS.length - 1)] ?? 60_000;
    o.update(watch)
      .set(
        transient
          ? {
              lookupState: 'queued',
              lookupDueAt: iso(nowMs + delay),
              lookupAttempts: attempts,
              lookupError: error,
            }
          : {
              lookupState: 'failed',
              lookupDueAt: null,
              lookupAttempts: attempts,
              lookupError: error,
            },
      )
      .where(eq(watch.id, watchId))
      .run();
  }

  /**
   * A link watch's lookup: the pasted link's store, listing and link, due now. When the link's page
   * is blocked for this watch, or confirmed gone (a new watch pasting a gone page), it is not made
   * due: the page is blocked for this watch and the product is looked for again by name
   * (`searchFor`, S§5.8 "Gone listings").
   */
  async function lookupProduct(
    w: WatchRow,
    attempts: number,
    nowIso: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    const url = URL.parse(w.input);
    if (url === null) {
      // The intake decision never saves such a link; a row written elsewhere ends here.
      o.update(watch)
        .set({
          lookupState: 'failed',
          lookupDueAt: null,
          lookupAttempts: attempts,
          lookupError: 'link_not_url' satisfies WatchLookupError,
        })
        .where(eq(watch.id, w.id))
        .run();
      return false;
    }
    const gone = db.orm.transaction(() => {
      // Blocked for this watch: never added back, nor made due.
      if (blockedPagesOf(w.id).has(pageOf(w.input))) return true;
      const saved = upsertListing(
        url,
        w.input,
        marketPrefixOf(url.pathname),
        w.input,
        variantOf(url),
        nowIso,
      );
      link(w.profileId, w.id, saved.listing.id, 'tracked', 'user', nowIso);
      if (saved.listing.goneAt !== null) {
        // The page is confirmed gone: this watch follows it as gone (read on its weekly re-read),
        // and it is blocked for it.
        blockPage(w, saved.listing, nowIso);
        rescheduleListing(saved.listing.id, nowIso);
        return true;
      }
      rescheduleListing(saved.listing.id, nowIso);
      // A product page its reads were redirected to is offered beside it, judged by the matcher
      // like any result (with no title of its own: a candidate the person can track).
      const isBlocked = blockedFor(w.id);
      const asked = linkWatchAskedOf(db, w.id) ?? askedOf(w);
      const specFp = specFingerprint(askedOf(w));
      for (const c of capCandidates(movedCandidatesOf(w.id).filter((m) => !isBlocked(m.url)))) {
        linkCandidate(w, c, asked, specFp, nowIso);
      }
      lookupDone(w, attempts);
      return false;
    });
    if (!gone) return true;
    // The product its own listing read (a link watch has no name of its own).
    return searchFor(w, attempts, signal, linkWatchAskedOf(db, w.id)?.name ?? null);
  }

  async function lookupQuery(w: WatchRow, attempts: number, signal: AbortSignal): Promise<boolean> {
    return searchFor(w, attempts, signal, w.input);
  }

  /**
   * Asks `discover` for `name` and links what it found: a name watch's lookup and re-discovery, and
   * a link watch's search for a product whose page is gone (`name` is then the gone listing's last
   * title, null when it never read one). The stores of the watch's gone listings are searched
   * first (the product may have moved there to a new URL), and the other product pages its tracked
   * listings were redirected to come before every result. Nothing blocked for the watch, and no
   * page confirmed gone, is linked (S§5.8 "Gone listings").
   */
  async function searchFor(
    w: WatchRow,
    attempts: number,
    signal: AbortSignal,
    name: string | null,
  ): Promise<boolean> {
    const nowMs = deps.now();
    const moved = movedCandidatesOf(w.id);
    if (deps.discover === undefined && moved.length === 0) {
      // Not a transient failure: nothing changes until a source is configured. The re-discovery
      // rule (3+ failed reads over a day, at most daily) queues it again then, and so does the
      // weekly re-read of a listing confirmed gone that the watch tracks (sweep/check.ts).
      o.update(watch)
        .set({
          lookupState: 'failed',
          lookupDueAt: null,
          lookupAttempts: attempts,
          lookupError: NO_DISCOVERY_SOURCE,
        })
        .where(eq(watch.id, w.id))
        .run();
      return false;
    }
    if (name === null && moved.length === 0) {
      o.update(watch)
        .set({
          lookupState: 'failed',
          lookupDueAt: null,
          lookupAttempts: attempts,
          lookupError: NO_PRODUCT_NAME,
        })
        .where(eq(watch.id, w.id))
        .run();
      return false;
    }
    const market = deps.market();
    if (market === null) {
      lookupFailed(w.id, attempts, 'market_not_set', nowMs);
      return false;
    }
    const isBlocked = blockedFor(w.id);
    const preferStores: { host: string; marketPrefix: string }[] = [];
    for (const g of goneListingsOf(w.id)) {
      const key = { host: g.store.host, marketPrefix: g.store.marketPrefix };
      if (!preferStores.some((p) => p.host === key.host && p.marketPrefix === key.marketPrefix)) {
        preferStores.push(key);
      }
    }
    let candidates: readonly Candidate[] = [];
    if (deps.discover !== undefined && name !== null) {
      try {
        candidates = await deps.discover({
          name,
          market,
          signal,
          ...(preferStores.length > 0 ? { preferStores } : {}),
          isBlocked,
        });
      } catch (error) {
        // The card says the store search failed; what failed is for the log (and Diagnostics).
        log({
          level: 'warn',
          event: 'lookup_failed',
          at: iso(nowMs),
          watchId: w.id,
          attempts,
          code: 'discovery_failed',
          error: errorSummary(error),
        });
        lookupFailed(w.id, attempts, 'discovery_failed', nowMs);
        return false;
      }
      if (!Array.isArray(candidates)) {
        lookupFailed(w.id, attempts, 'discovery_bad_answer', nowMs);
        return false;
      }
    }
    // Still the watch's own lookup? (It may have been paused or archived while discovery ran.)
    const still = o.select().from(watch).where(eq(watch.id, w.id)).get();
    if (still === undefined || still.lookupState !== 'queued' || statusOf(still) !== 'active') {
      // Paused meanwhile: the run lets its lease go, so the lookup runs as soon as the watch
      // resumes (the job skips a paused watch). An archived watch's lookup ended at archive.
      if (still?.lookupState === 'queued' && still.lookupDueAt === w.lookupDueAt) {
        o.update(watch)
          .set({ lookupDueAt: iso(deps.now()) })
          .where(eq(watch.id, w.id))
          .run();
      }
      return false;
    }
    const nowIso = iso(deps.now());
    // The verdict is cached under the watch's own key, the one every later judgement reads
    // (identity.ts). A link watch has no name: its results are judged against the product its own
    // listing read (`linkWatchAskedOf`: title, brand, MPN, GTIN), what the link was tracking.
    const asked = (still.kind === 'product' ? linkWatchAskedOf(db, w.id) : null) ?? askedOf(still);
    const specFp = specFingerprint(askedOf(still));
    let tracked = 0;
    db.orm.transaction(() => {
      // Read again: a listing confirmed gone while discovery ran is not linked back.
      const blockedNow = blockedFor(w.id);
      const kept = [...moved, ...candidates].filter((c) => !blockedNow(c?.url));
      for (const c of capCandidates(kept)) {
        const role = linkCandidate(w, c, asked, specFp, nowIso);
        if (role === 'tracked') tracked++;
      }
      lookupDone(w, attempts);
    });
    return tracked > 0;
  }

  /**
   * The candidate filter's caps (S§5.3): at most 2 links per host and 25 hosts, in the order the
   * source gave. A candidate whose URL is not an http(s) link is dropped.
   */
  function capCandidates(
    candidates: readonly Candidate[],
  ): { c: Candidate; url: URL; link: string }[] {
    const perHost = new Map<string, number>();
    const out: { c: Candidate; url: URL; link: string }[] = [];
    for (const c of candidates) {
      if (typeof c?.url !== 'string') continue;
      const n = normaliseWatchInput(c.url);
      if (!n.ok || n.kind !== 'product') continue;
      const url = URL.parse(n.value);
      if (url === null) continue;
      const host = url.hostname.toLowerCase();
      const seen = perHost.get(host) ?? 0;
      if (seen === 0 && perHost.size >= MAX_CANDIDATE_HOSTS) continue;
      if (seen >= MAX_LINKS_PER_HOST) continue;
      perHost.set(host, seen + 1);
      out.push({ c, url, link: n.value });
    }
    return out;
  }

  /** Now, or the millisecond after the listing's last read where the clock is behind that. */
  function afterReads(listingId: number, nowIso: string): string {
    const last = latestObservation(db, listingId)?.observedAt;
    return last === undefined || last < nowIso ? nowIso : iso(Date.parse(last) + 1);
  }

  /**
   * What a result that is `exact` for this watch may do to a listing whose other watches are all
   * archived. `anew`: its last read was refused by its product number, it has never had the result's
   * title, no person said that the other product is theirs, and nobody marked it wrong for this watch.
   * `own`: this watch was there when it began anew, and writes its title and SKU as a watch alone does.
   * Null: nothing, as beside any other. Never where the result's options are not the listing's.
   */
  function besideArchived(
    w: WatchRow,
    saved: { readonly listing: ListingRow; readonly store: StoreRow },
    { c, link }: { readonly c: Candidate; readonly link: string },
    found: {
      readonly title: string;
      readonly variant: Record<string, string>;
      readonly strangers: boolean;
    },
    asked: MatchAsked,
    specFp: string,
  ): 'anew' | 'own' | null {
    const { listing: l, store } = saved;
    const stored = new Map(
      Object.entries(l.variant).map(([k, v]) => [canonicalText(k), canonicalText(v)]),
    );
    const fits = Object.entries(found.variant).every(
      ([k, v]) => stored.get(canonicalText(k)) === canonicalText(v),
    );
    if (!fits) return null;
    const text = (v: unknown, max: number): string | null =>
      typeof v === 'string' && v.trim() !== '' && v.length <= max ? v.trim() : null;
    const { relation } = decideMatch({
      asked,
      listing: {
        title: found.title,
        brand: text(c.brand, 200),
        mpn: text(c.mpn, 64),
        gtin: text(c.gtin, 32),
        variant: l.variant,
        url: link,
      },
    });
    if (relation !== 'exact') return null;
    const begun = anewOf(l);
    if (begun !== null && w.createdAt <= begun.at) return 'own';
    if (!found.strangers || takenNumber(l) !== null) return null;
    if (refusedNumber(l, checkOf(db, l.id)) === null) return null;
    const said = cachedVerdict(db, specFp, verdictKeys(l, store, l.sku), CODE_ONLY_VERSIONS);
    return said?.decidedBy === 'person' && said.relation !== 'exact' ? null : 'anew';
  }

  /**
   * Links one candidate: tiers 1-2 of the matcher (or a person's cached verdict, which wins) decide;
   * only `exact` is tracked, everything else is a candidate the UI shows as unconfirmed. A person's choice
   * of role survives rediscovery. So does `tracked` where the result is likely another product that
   * the shop put at the listing's address (sweep/own.ts): the listing's product id is known and it has
   * never had the result's title. Taken out of the watch it would not be read again, also once its
   * own product is back. The title is written on the listing all the same, so it has had it from then
   * on: that product's reads are taken for its own, and the next such result takes it out.
   *
   * A listing that other watches have as well keeps its title, SKU and options. Where all of those are
   * archived, for good, and its reads are refused as another product's, a result that is `exact` for
   * this watch makes the listing begin anew as that product (sweep/other-product.ts): its title would
   * otherwise never be learnt and every read refused. Its options stay, as does all that a person said.
   */
  function linkCandidate(
    w: WatchRow,
    entry: { c: Candidate; url: URL; link: string },
    asked: MatchAsked,
    specFp: string,
    nowIso: string,
  ): WatchListingRole {
    const { c, url, link: canonical } = entry;
    const prefix =
      typeof c.marketPrefix === 'string' && /^(?:\/[a-z]{2}(?:-[a-z]{2})?)?$/.test(c.marketPrefix)
        ? c.marketPrefix
        : '';
    const title = typeof c.title === 'string' ? c.title.trim().slice(0, 500) : '';
    const variant = cleanVariant(c.variant);
    const text = (v: unknown, max: number): string | null =>
      typeof v === 'string' && v.trim() !== '' && v.length <= max ? v.trim() : null;
    const saved = upsertListing(url, canonical, prefix, title || canonical, variant, nowIso);
    const listingId = saved.listing.id;
    /** This watch's role for the listing as it stands; none before the first link. */
    const roleOf = (): WatchListingRole | undefined =>
      o
        .select({ role: watchListing.role })
        .from(watchListing)
        .where(and(eq(watchListing.watchId, w.id), eq(watchListing.listingId, listingId)))
        .get()?.role;
    // One shared row can serve several watches. A different result's display title or options
    // must not change the catalogue identity and check request already used by another watch.
    const others = o
      .select({ archivedAt: watch.archivedAt })
      .from(watchListing)
      .innerJoin(watch, eq(watch.id, watchListing.watchId))
      .where(and(eq(watchListing.listingId, listingId), ne(watchListing.watchId, w.id)))
      .all();
    const shared = others.length > 0;
    // A listing pinned to a variant keeps what its reads gave it: a search result names no variant.
    const pinned = pinOf(saved.listing);
    // A listing that began anew has had the titles of its first product as well.
    const was = asItWas(saved.listing);
    const strangers =
      saved.listing.platformProductId !== null &&
      titleKey(title) !== '' &&
      !hasHadTitle(saved.listing, title, () => titlesOf(db, saved.listing)) &&
      !(was !== null && hasHadTitle(was, title, () => titlesOf(db, saved.listing, true)));
    const beside =
      shared && pinned === null && others.every((other) => other.archivedAt !== null)
        ? besideArchived(w, saved, entry, { title, variant, strangers }, asked, specFp)
        : null;
    const keep = pinned !== null || (shared && beside === null);
    const current = keep
      ? saved.listing
      : {
          ...saved.listing,
          title: title || saved.listing.title,
          variant: shared ? saved.listing.variant : variant,
          sku: text(c.sku, 256) ?? (beside === 'anew' ? null : saved.listing.sku),
        };
    const keys = verdictKeys(current, saved.store, saved.listing.sku);
    const verdict = cachedVerdict(db, specFp, keys, CODE_ONLY_VERSIONS);
    if (!keep) {
      o.update(listing)
        .set(
          beside === 'anew'
            ? beginAnew(
                saved.listing,
                { ...current, id: refusedNumber(saved.listing, checkOf(db, listingId)) as string },
                afterReads(listingId, nowIso),
              )
            : { title: current.title, variant: current.variant, sku: current.sku },
        )
        .where(eq(listing.id, listingId))
        .run();
    }
    const selector = new Map(
      Object.entries(current.variant).map(([k, v]) => [canonicalText(k), canonicalText(v)]),
    );
    const sameSelection = Object.entries(variant).every(
      ([k, v]) => selector.get(canonicalText(k)) === canonicalText(v),
    );
    let relation = verdict?.relation;
    let undecided = false;
    if (verdict?.decidedBy === 'person') {
      if (verdict.listingFp !== keys.primary)
        writeVerdict(db, { ...verdict, listingFp: keys.primary });
    } else if (pinned?.by === 'default') {
      // The price is of the variant a read took by default (S§5.2); the search result's title says
      // nothing of it. A variant the store names is judged here on the pin's own name and options
      // (and by every read, sweep/identity.ts `recordReadIdentity`). One it does not name is left
      // undecided: never confirmed for a name watch, but still tracked, so it stays readable.
      if (pinned.named === true) {
        const decision = decideMatch({
          asked,
          listing: {
            title:
              current.title === current.urlCanonical || current.title === canonical
                ? ''
                : current.title,
            brand: text(c.brand, 200),
            mpn: null,
            gtin: null,
            variant: pinEvidence(pinned),
            url: canonical,
          },
        });
        if (decision.rule !== 'unconfirmed') {
          saveCodeDecision(db, specFp, keys, decision, nowIso);
          relation = decision.relation;
        }
      }
      undecided = relation === undefined || relation === 'unknown';
    } else if (!sameSelection) {
      // This URL is already scheduled with different options. Another variant's evidence
      // cannot establish or invalidate the identity of the one the reader will actually request.
      relation = 'unknown';
    } else {
      // Brand, MPN and GTIN can change while the cache fingerprint stays the same. Re-evaluate
      // the cheap code tiers and replace any old code decision, including a formerly stronger tier.
      const decision = decideMatch({
        asked,
        listing: {
          title: title === canonical ? '' : title,
          brand: text(c.brand, 200),
          mpn: text(c.mpn, 64),
          gtin: text(c.gtin, 32),
          variant: current.variant,
          url: canonical,
        },
      });
      saveCodeDecision(db, specFp, keys, decision, nowIso);
      if (beside === 'anew') {
        // Also as the listing it was, for the time its first product is back.
        const first = verdictKeys(saved.listing, saved.store, saved.listing.sku);
        saveCodeDecision(db, specFp, first, decision, nowIso);
      }
      relation = decision.relation;
    }
    const role: WatchListingRole =
      relation === 'exact' || undecided || (strangers && roleOf() === 'tracked')
        ? 'tracked'
        : 'candidate';
    link(w.profileId, w.id, listingId, role, 'discovery', nowIso);
    const actual = roleOf();
    rescheduleListing(listingId, nowIso);
    return actual ?? role;
  }

  /**
   * Claims a watch's queued lookup for one run: an active watch whose lookup is queued and due
   * gets `lookup_due_at` moved LOOKUP_LEASE_MS ahead, in one IMMEDIATE transaction, so another
   * run (the `watch-lookup` job while `POST /watches` is still running it, or another process)
   * finds it not due and leaves it alone. Every end of the run writes `lookup_due_at` again (done,
   * failed, or a retry); a run that dies leaves it due when the lease ends. Null: not claimed.
   */
  function claimLookup(watchId: number): WatchRow | null {
    const nowMs = deps.now();
    return immediate(db, () => {
      const w = o.select().from(watch).where(eq(watch.id, watchId)).get();
      if (w === undefined || w.lookupState !== 'queued' || statusOf(w) !== 'active') return null;
      if (w.lookupDueAt !== null && w.lookupDueAt > iso(nowMs)) return null;
      const lease = iso(nowMs + LOOKUP_LEASE_MS);
      o.update(watch).set({ lookupDueAt: lease }).where(eq(watch.id, watchId)).run();
      return { ...w, lookupDueAt: lease };
    });
  }

  /**
   * Runs one watch's queued lookup now, when it is due and no other run holds it (`claimLookup`).
   * A product watch needs no network unless its page is gone; a query watch asks `discover`.
   * Returns true when listings became due.
   */
  async function runLookup(
    watchId: number,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<boolean> {
    const w = claimLookup(watchId);
    if (w === null) return false;
    const attempts = (w.lookupAttempts ?? 0) + 1;
    const nowIso = iso(deps.now());
    let due = false;
    if (w.kind === 'product') {
      due = await lookupProduct(w, attempts, nowIso, signal);
    } else if (w.kind === 'query') {
      due = await lookupQuery(w, attempts, signal);
    } else {
      return false;
    }
    if (due) deps.onListingsDue?.();
    return due;
  }

  /** The `watch-lookup` job's pass: every active watch whose queued lookup is due. */
  async function runDueLookups(signal: AbortSignal): Promise<{ attempted: number; done: number }> {
    const nowIso = iso(deps.now());
    const due = o
      .select({ id: watch.id })
      .from(watch)
      .where(
        and(
          sql`${watch.lookupDueAt} <= ${nowIso}`,
          isNull(watch.archivedAt),
          isNull(watch.pausedAt),
        ),
      )
      .orderBy(asc(watch.lookupDueAt), asc(watch.id))
      .all();
    let done = 0;
    for (const { id } of due) {
      if (signal.aborted) break;
      if (await runLookup(id, signal)) done++;
    }
    return { attempted: due.length, done };
  }

  return {
    /**
     * Save first (S§2.9): the watch row is committed before anything else happens. A duplicate of
     * a watch that is not archived returns that watch. The lookup is not run here: the caller
     * (the route) runs `runLookup` right after, once the row is saved.
     */
    create(profileId: number, input: CreateWatchInput): { created: boolean; watch: WatchView } {
      const market = deps.market();
      const rules = {
        targetPrice: input.targetPrice ?? null,
        dropBasisPoints: input.dropBasisPoints ?? null,
        restock: input.restock ?? false,
        cooldownSeconds: input.cooldownSeconds ?? null,
      };
      // A link is moved to the user's regional storefront before its key is taken (S§5.8).
      let typed = input.input;
      const first = normaliseWatchInput(typed);
      if (first.ok && first.kind === 'product' && market !== null) {
        const url = URL.parse(first.value);
        const fronts = url === null ? null : (deps.storefrontsFor?.(url.hostname) ?? null);
        if (fronts !== null) {
          const moved = regionalListingUrl({ url: first.value, market, ...fronts });
          if (moved.kind === 'rewritten') typed = moved.url;
        }
      }
      const key = normaliseWatchInput(typed);
      const existing = key.ok
        ? o
            .select({ id: watch.id, pausedAt: watch.pausedAt })
            .from(watch)
            .where(
              and(
                eq(watch.profileId, profileId),
                eq(watch.dedupeKey, key.key),
                isNull(watch.archivedAt),
              ),
            )
            .all()
            .map((w) => ({ watchId: w.id, key: key.key, active: w.pausedAt === null }))
        : [];
      const decision = intakeWatch({ input: typed, rules, existing });
      if (!decision.ok) throw refused(decision.refusal);
      if (decision.action === 'existing') {
        return { created: false, watch: view(row(profileId, decision.watchId)) };
      }
      if (market === null) {
        throw new WatchError(
          'market_not_set',
          'Set your country and currency in Settings first: a watch searches your market.',
        );
      }
      const nowIso = iso(deps.now());
      const saved = decision.rules;
      const stored: WatchRules = WatchRules.parse({
        targetPrice: saved.targetPrice,
        dropBasisPoints: saved.dropBasisPoints,
        restock: saved.restock,
      });
      const id = db.orm.transaction((tx) => {
        const r = tx
          .insert(watch)
          .values({
            profileId,
            kind: decision.kind satisfies WatchKind,
            input: decision.normalised,
            spec: null,
            market: market.country,
            currency: null,
            rules: stored,
            referencePrice: null,
            referenceKind: null,
            cooldownS: saved.cooldownSeconds,
            createdAt: nowIso,
            pausedAt: null,
            archivedAt: null,
            dedupeKey: decision.key,
            restockEnabledAt: saved.restock ? nowIso : null,
            lookupState: 'queued' satisfies WatchLookupState,
            lookupQueuedAt: nowIso,
            lookupDueAt: nowIso,
            lookupAttempts: 0,
            lookupError: null,
          })
          .returning({ id: watch.id })
          .get();
        return r.id;
      });
      return { created: true, watch: view(row(profileId, id)) };
    },

    runLookup,
    runDueLookups,

    /**
     * What stands between a watch and a check of its listings (S§5.8): paused, no market set, or the
     * next checks of the listings it tracks, soonest first (empty when it tracks none). Read only.
     */
    checksOf(
      profileId: number,
      watchId: number,
    ):
      | { readonly kind: 'paused' | 'market_not_set' }
      | { readonly kind: 'checked'; readonly nextCheckAts: readonly string[] } {
      const w = row(profileId, watchId);
      const status = statusOf(w);
      if (status === 'archived') {
        throw new WatchError('archived', 'an archived watch is not checked');
      }
      if (status === 'paused') return { kind: 'paused' };
      if (deps.market() === null) return { kind: 'market_not_set' };
      const nextCheckAts = o
        .select({ at: listingCheck.nextCheckAt })
        .from(watchListing)
        .innerJoin(listingCheck, eq(listingCheck.listingId, watchListing.listingId))
        .where(
          and(
            eq(watchListing.watchId, watchId),
            eq(watchListing.role, 'tracked'),
            isNotNull(listingCheck.nextCheckAt),
          ),
        )
        .orderBy(asc(listingCheck.nextCheckAt))
        .all()
        .map((r) => r.at as string);
      return { kind: 'checked', nextCheckAts };
    },

    /**
     * A person's action on one listing of a watch (S§5.12): `exclude` stops following it, `track`
     * follows it again (a person's word confirms it), `wrong_match` excludes it, writes a person's
     * verdict to the cache (it overrides rules and models, S§4.1) and appends a `wrong_match` event.
     */
    setListingRole(
      profileId: number,
      watchId: number,
      listingId: number,
      action: 'exclude' | 'track' | 'wrong_match',
    ): WatchListingView {
      const w = row(profileId, watchId);
      if (w.archivedAt !== null)
        throw new WatchError('archived', 'an archived watch cannot change');
      const linkRow = o
        .select({ id: watchListing.id })
        .from(watchListing)
        .where(and(eq(watchListing.watchId, watchId), eq(watchListing.listingId, listingId)))
        .get();
      if (linkRow === undefined) throw new WatchError('not_found', 'no such listing on this watch');
      const nowIso = iso(deps.now());
      db.orm.transaction((tx) => {
        tx.update(watchListing)
          .set(
            action === 'track'
              ? {
                  role: 'tracked',
                  addedBy: 'user',
                  // Now only when the role changes to tracked (migration 0014).
                  trackedSince: sql`case when ${watchListing.role} = 'tracked' then ${watchListing.trackedSince} else ${nowIso} end`,
                }
              : { role: 'excluded', addedBy: 'user' },
          )
          .where(eq(watchListing.id, linkRow.id))
          .run();
        if (action !== 'exclude') {
          const l = o
            .select({
              listing,
              store,
            })
            .from(listing)
            .innerJoin(store, eq(store.id, listing.storeId))
            .where(eq(listing.id, listingId))
            .get();
          if (l !== undefined) {
            writeVerdict(db, {
              specFp: specFingerprint(askedOf(w)),
              listingFp: verdictKeys(l.listing, l.store).primary,
              relation: action === 'track' ? 'exact' : 'other_model',
              differingAttrs: [],
              decidedBy: 'person',
              matcherVersion: MATCHER_VERSION,
              promptVersion: null,
              modelId: null,
              decidedAt: nowIso,
            });
          }
        }
        if (action === 'wrong_match') {
          tx.insert(schema.event)
            .values({ profileId, kind: 'wrong_match', createdAt: nowIso })
            .run();
        }
        rescheduleListing(listingId, nowIso);
        // The reference is made of the listings the watch tracks, which this changed. A watch with
        // no currency has none, and must not be given a currency here: its first real read does
        // that (S§5.8 Intake), and a target in another currency is never compared.
        if (row(profileId, watchId).currency !== null) refreshWatchReference(watchId);
      });
      if (action === 'track') deps.onListingsDue?.();
      const r = o
        .select({
          listingId: watchListing.listingId,
          role: watchListing.role,
          addedBy: watchListing.addedBy,
        })
        .from(watchListing)
        .where(eq(watchListing.id, linkRow.id))
        .get();
      if (r === undefined) throw new WatchError('not_found', 'no such listing on this watch');
      return listingView(watchId, r);
    },

    /**
     * A person's switch to another variant the listing's last read saw (S§5.12, S§5.2 "Variant
     * coupling"). A listing's prices are the history of one variant, so the switch never re-pins it:
     * the watch follows a listing of its own for the chosen variant (the same page, its address
     * ending `#variant=<key>`, pinned to that variant `by: person`) and stops following this one,
     * which keeps its history. Choosing a variant this watch already followed on that page (the
     * original listing whose pin it is, or one made by an earlier switch) follows that listing
     * again. Variants are compared by key. The view shows every such listing's page as its link.
     */
    switchVariant(
      profileId: number,
      watchId: number,
      listingId: number,
      key: string,
    ): WatchListingView {
      const w = row(profileId, watchId);
      if (w.archivedAt !== null)
        throw new WatchError('archived', 'an archived watch cannot change');
      const linkRow = o
        .select({ id: watchListing.id })
        .from(watchListing)
        .where(and(eq(watchListing.watchId, watchId), eq(watchListing.listingId, listingId)))
        .get();
      if (linkRow === undefined) throw new WatchError('not_found', 'no such listing on this watch');
      const current = o
        .select({ listing, store })
        .from(listing)
        .innerJoin(store, eq(store.id, listing.storeId))
        .where(eq(listing.id, listingId))
        .get();
      if (current === undefined) throw new WatchError('not_found', 'no such listing');
      const seen = variantsSeenOf(current.listing);
      const entry = seen?.seen.find((s) => s.key === key);
      if (seen === null || entry === undefined) {
        throw new WatchError('not_found', 'That variant is not one the last read saw.', {
          key: 'not among the variants seen',
        });
      }
      const pin = pinOf(current.listing);
      if ((pin?.key ?? seen.chosen) === entry.key) {
        throw new WatchError('invalid', 'This listing already tracks that variant.', {
          key: 'already tracked',
        });
      }
      const page = pageOf(current.listing.urlCanonical);
      // A listing this watch has followed for that variant on the same page (the original one
      // whose pin it is, or one made by an earlier switch) is followed again: its history stays one.
      const earlier = o
        .select({ listing })
        .from(watchListing)
        .innerJoin(listing, eq(listing.id, watchListing.listingId))
        .where(and(eq(watchListing.watchId, watchId), eq(listing.storeId, current.listing.storeId)))
        .all()
        .map((r) => r.listing)
        .find(
          (l) =>
            l.id !== listingId &&
            pageOf(l.urlCanonical) === page &&
            // Its pin, or with none the variant its last read priced (a link that names it).
            (pinOf(l)?.key ?? variantsSeenOf(l)?.chosen) === entry.key,
        );
      const address = `${page}#variant=${encodeURIComponent(entry.key)}`;
      const target = URL.parse(address);
      if (earlier === undefined && (target === null || address.length > 2048)) {
        throw new WatchError('invalid', 'That variant cannot be given an address of its own.');
      }
      const nowIso = iso(deps.now());
      let next = 0;
      db.orm.transaction(() => {
        if (earlier !== undefined) next = earlier.id;
        else {
          // Titled with the product's title until its own first read names it: its address
          // (`…#variant=…`) is internal and never a heading.
          const saved = upsertListing(
            target as URL,
            address,
            current.store.marketPrefix,
            current.listing.title === current.listing.urlCanonical ? '' : current.listing.title,
            {},
            nowIso,
          );
          next = saved.listing.id;
          if (saved.listing.variantPin == null) {
            o.update(listing)
              .set({
                variantPin: {
                  by: 'person',
                  key: entry.key,
                  selector: entry.selector,
                  label: entry.label,
                },
                // Until its first read, the new listing offers the same choices.
                variantsSeen: saved.listing.variantsSeen ?? { ...seen, chosen: entry.key },
              })
              .where(eq(listing.id, next))
              .run();
          }
        }
        o.run(sql`
          insert into watch_listing (profile_id, watch_id, listing_id, role, added_by, tracked_since)
          values (${profileId}, ${watchId}, ${next}, 'tracked', 'user', ${nowIso})
          on conflict (watch_id, listing_id) do update set role = 'tracked', added_by = 'user',
            tracked_since = case when watch_listing.role = 'tracked'
              then watch_listing.tracked_since else excluded.tracked_since end`);
        o.update(watchListing)
          .set({ role: 'excluded', addedBy: 'user' })
          .where(eq(watchListing.id, linkRow.id))
          .run();
        rescheduleListing(next, nowIso);
        rescheduleListing(listingId, nowIso);
        // The reference is made of the listings the watch tracks: the old variant's no longer is.
        refreshWatchReference(watchId);
      });
      deps.onListingsDue?.();
      const r = o
        .select({
          listingId: watchListing.listingId,
          role: watchListing.role,
          addedBy: watchListing.addedBy,
        })
        .from(watchListing)
        .where(and(eq(watchListing.watchId, watchId), eq(watchListing.listingId, next)))
        .get();
      if (r === undefined) throw new WatchError('not_found', 'no such listing on this watch');
      return listingView(watchId, r);
    },

    /**
     * A person's unblock of a listing of this watch whose page was confirmed gone (S§5.8 "Gone
     * listings"): the listing is read again, for every watch that follows it. Its gone state, its
     * run of gone reads and its count of failed reads are cleared, every block its confirmation
     * caused is removed (for every
     * watch: no watch keeps a block on a listing it reads and may alert on), and it is due now
     * while an active watch tracks it. If the page is still gone, the rule confirms it again.
     * A listing neither gone nor blocked for this watch is left as it is (`changed: false`): its
     * failed reads still count. Idempotent.
     */
    unblockListing(profileId: number, watchId: number, listingId: number): UnblockResponse {
      const w = row(profileId, watchId);
      if (w.archivedAt !== null)
        throw new WatchError('archived', 'an archived watch cannot change');
      const linkRow = o
        .select({
          listingId: watchListing.listingId,
          role: watchListing.role,
          addedBy: watchListing.addedBy,
        })
        .from(watchListing)
        .where(and(eq(watchListing.watchId, watchId), eq(watchListing.listingId, listingId)))
        .get();
      if (linkRow === undefined) throw new WatchError('not_found', 'no such listing on this watch');
      const l = o.select().from(listing).where(eq(listing.id, listingId)).get();
      if (l === undefined) throw new WatchError('not_found', 'no such listing');
      // Neither gone nor blocked for this watch: there is nothing to unblock, and nothing changes.
      if (l.goneAt === null && !blockedListing(watchId, listingId)) {
        return { changed: false, listing: listingView(watchId, linkRow) };
      }
      const nowIso = iso(deps.now());
      db.orm.transaction(() => readAfresh(listingId, l.goneAt, nowIso));
      deps.onListingsDue?.();
      return { changed: true, listing: listingView(watchId, linkRow) };
    },

    /**
     * A person's word that what the shop has under another product number is still their product, and
     * the same act back (S§5.8 "Another product at the listing's address"; sweep/other-product.ts).
     * For every watch that follows the listing: the number, and so what is read, is the listing's. It
     * is then read afresh, as after an unblock; nothing is fetched here. `from` and `to` are the
     * numbers as the page showed them. Where they are no longer so, or the watch is paused or does not
     * follow the listing, nothing changes (`changed: false`).
     */
    setProductNumber(
      profileId: number,
      watchId: number,
      listingId: number,
      { from, to }: ProductNumberBody,
    ): ProductNumberResponse {
      const w = row(profileId, watchId);
      if (w.archivedAt !== null)
        throw new WatchError('archived', 'an archived watch cannot change');
      const linkRow = o
        .select({
          listingId: watchListing.listingId,
          role: watchListing.role,
          addedBy: watchListing.addedBy,
        })
        .from(watchListing)
        .where(and(eq(watchListing.watchId, watchId), eq(watchListing.listingId, listingId)))
        .get();
      if (linkRow === undefined) throw new WatchError('not_found', 'no such listing on this watch');
      const act = immediate(db, (): 'taken' | 'taken_back' | null => {
        const l = listingById(db, listingId);
        const check = checkOf(db, listingId);
        if (l === undefined || l.platformProductId !== from) return null;
        if (linkRow.role !== 'tracked' || w.pausedAt !== null) return null;
        const nowMs = deps.now();
        const last = check?.lastReadAt ?? null;
        const taken = takenNumber(l);
        const back = taken !== null && taken.before.id === to;
        if (!back && refusedNumber(l, check) !== to) return null;
        // The next read's time is after the last one's, whatever the clock says (sweep/check.ts).
        const at = iso(Math.max(nowMs, last === null ? 0 : Date.parse(last) + 1));
        // A read stored just before the app stopped is in no `last_read_at` yet.
        const newest = latestObservation(db, listingId)?.observedAt ?? null;
        const until = last === null || (newest !== null && newest > last) ? newest : last;
        const patch = back ? takeNumberBack(l, taken, until) : takeNumber(l, to, at);
        o.update(listing).set(patch).where(eq(listing.id, listingId)).run();
        readAfresh(listingId, l.goneAt, iso(nowMs));
        // A read of the other product that was stored and not judged is not judged any more. The
        // millisecond more keeps the next read, whatever the clock says, from the one time at which it
        // would look like the read that ended the word (sweep/rows.ts `wordEndedAt`).
        if (back)
          o.update(listingCheck)
            .set({ lastReadAt: until === null ? null : iso(Date.parse(until) + 1) })
            .where(eq(listingCheck.listingId, listingId))
            .run();
        // The reference was made of the other product's prices too; no good read may come for long.
        if (back) for (const id of activeTrackingWatchIds(db, listingId)) refreshWatchReference(id);
        return back ? 'taken_back' : 'taken';
      });
      if (act !== null) {
        log({
          level: 'info',
          event: 'product_number_set',
          at: iso(deps.now()),
          listingId,
          watchId,
          act,
          from,
          to,
        });
        deps.onListingsDue?.();
      }
      return { changed: act !== null, listing: listingView(watchId, linkRow) };
    },

    /** The user's market as `create` reads it at this moment; null: `create` makes no new watch. */
    market(): UserMarketSetting | null {
      return deps.market();
    },

    list(profileId: number, options: { includeArchived?: boolean } = {}): WatchView[] {
      return o
        .select()
        .from(watch)
        .where(
          and(
            eq(watch.profileId, profileId),
            options.includeArchived ? sql`1` : isNull(watch.archivedAt),
          ),
        )
        .orderBy(desc(watch.createdAt), desc(watch.id))
        .all()
        .map(view);
    },

    get(profileId: number, id: number): WatchDetail {
      const w = row(profileId, id);
      const links = o
        .select({
          listingId: watchListing.listingId,
          role: watchListing.role,
          addedBy: watchListing.addedBy,
        })
        .from(watchListing)
        .where(eq(watchListing.watchId, id))
        .orderBy(asc(watchListing.id))
        .all();
      return { watch: view(w), listings: links.map((l) => listingView(id, l)) };
    },

    update(profileId: number, id: number, input: UpdateWatchInput): WatchView {
      const w = row(profileId, id);
      if (w.archivedAt !== null)
        throw new WatchError('archived', 'an archived watch cannot change');
      const nowMs = deps.now();
      const nowIso = iso(nowMs);
      const current = rulesOf(w);
      const touchesRules =
        input.targetPrice !== undefined ||
        input.dropBasisPoints !== undefined ||
        input.restock !== undefined ||
        input.cooldownSeconds !== undefined;
      const set: Partial<typeof watch.$inferInsert> = {};
      if (touchesRules) {
        const next = {
          targetPrice: input.targetPrice !== undefined ? input.targetPrice : current.targetPrice,
          dropBasisPoints:
            input.dropBasisPoints !== undefined ? input.dropBasisPoints : current.dropBasisPoints,
          restock: input.restock ?? current.restock,
          cooldownSeconds: input.cooldownSeconds ?? w.cooldownS,
        };
        // A target in another currency than the adopted one would never be compared (S§2.2).
        if (
          input.targetPrice != null &&
          w.currency !== null &&
          input.targetPrice.currency !== w.currency
        ) {
          throw new WatchError(
            'currency_mismatch',
            `This watch's prices are in ${w.currency}; a target in ${input.targetPrice.currency} would never be compared.`,
            { targetPrice: 'currency differs from the watch' },
          );
        }
        // The intake decision's validation; with every rule off, its default (5% drop) applies.
        const checked = checkWatchRules(next);
        if (!checked.ok) throw refused(checked.refusal);
        set.rules = WatchRules.parse({
          targetPrice: checked.rules.targetPrice,
          dropBasisPoints: checked.rules.dropBasisPoints,
          restock: checked.rules.restock,
        });
        set.cooldownS = checked.rules.cooldownSeconds;
        if (checked.rules.restock && !current.restock) set.restockEnabledAt = nowIso;
        if (!checked.rules.restock) set.restockEnabledAt = null;
      }
      if (input.referencePrice !== undefined) {
        if (input.referencePrice === null) {
          set.referencePrice = null;
          set.referenceKind = null;
        } else {
          if (w.currency === null) {
            throw new WatchError(
              'no_currency_yet',
              'A reference price can be set once the first price has been read.',
              { referencePrice: 'no currency adopted yet' },
            );
          }
          if (input.referencePrice.currency !== w.currency) {
            throw new WatchError('currency_mismatch', `This watch's prices are in ${w.currency}.`, {
              referencePrice: 'currency differs from the watch',
            });
          }
          if (input.referencePrice.amountMinor <= 0) {
            throw new WatchError('invalid', 'A reference price must be greater than zero.', {
              referencePrice: 'not positive',
            });
          }
          set.referencePrice = input.referencePrice.amountMinor;
          set.referenceKind = 'user_confirmed' satisfies ReferenceKind;
        }
      }
      if (input.paused === true && w.pausedAt === null) set.pausedAt = nowIso;
      if (input.paused === false && w.pausedAt !== null) set.pausedAt = null;
      db.orm.transaction((tx) => {
        if (Object.keys(set).length > 0) tx.update(watch).set(set).where(eq(watch.id, id)).run();
        if (input.paused !== undefined) rescheduleWatchListings(id, nowIso);
      });
      if (input.paused === false && w.pausedAt !== null) deps.onListingsDue?.();
      return view(row(profileId, id));
    },

    /**
     * The UI's delete: archives (a watch that alerted keeps its audit trail; S§4.2). Its key is free
     * again, and a listing no other active watch tracks stops being due (next_check_at null).
     */
    archive(profileId: number, id: number): WatchView {
      const w = row(profileId, id);
      if (w.archivedAt === null) {
        const nowIso = iso(deps.now());
        db.orm.transaction((tx) => {
          tx.update(watch)
            .set({
              archivedAt: nowIso,
              ...(w.lookupState === 'queued'
                ? {
                    lookupState: 'failed',
                    lookupDueAt: null,
                    lookupError: 'archived' satisfies WatchLookupError,
                  }
                : {}),
            })
            .where(eq(watch.id, id))
            .run();
          rescheduleWatchListings(id, nowIso);
        });
      }
      return view(row(profileId, id));
    },
  };
}

export type WatchService = ReturnType<typeof createWatchService>;
