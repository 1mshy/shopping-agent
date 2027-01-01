// The reader contract (S§5.2 "Reader ladder"): what a reader is asked, what it answers, and the two
// shapes a reader has. Written once, before the readers, so the platform readers and the
// structured-data readers can be built side by side.
//
// A reader turns what a store says into what was read: amounts as integer minor units of the
// currency the store bills in, with every figure it saw kept as text (S§2.1, S§2.2, S§4.1). It
// never derives `effective` or `landed` (packages/core does), never converts a currency, never
// picks a default currency and never guesses between two prices: with no clear answer it says so.
import type { PageResponse, PageResult, ReaderGetRequest } from '@agentic-dasher/fetch';
import type {
  Availability,
  Condition,
  ListingCurrency,
  MinorUnitCurrency,
  PriceUnit,
  RawCandidate,
  ReadMethod,
  Rung,
  ShippingStatus,
  StorePlatform,
} from '@agentic-dasher/shared';

/** The user's market. It steers every read that can be steered (S§2.3). */
export interface Market {
  /** ISO 3166-1 alpha-2, upper case. */
  readonly country: string;
  readonly currency: MinorUnitCurrency;
  /** BCP 47 language tag. */
  readonly language: string;
  /**
   * The currency the user wants prices in: a store that bills in another one and offers its own
   * switch is steered to it (S§5.2 "Currency steering", the owner's ruling of 2026-11-29). Absent:
   * the market's `currency`. The server sets it in `userMarket` (apps/server/src/settings), where a
   * user setting will supply it; readers ask `desiredCurrency(request)` (read/steer.ts).
   */
  readonly desiredCurrency?: MinorUnitCurrency;
}

/** What the store directory knows about the store before the read. Any of it may be unknown. */
export interface StoreHints {
  readonly platform: StorePlatform;
  /** '' when the storefront has no market prefix (S§4.1 store.market_prefix). */
  readonly marketPrefix: string;
  /** ISO 3166-1 alpha-2, upper case; null when unknown. */
  readonly country: string | null;
  readonly baseCurrency: ListingCurrency;
  /** The storefront's locale (BCP 47) when a page or the platform declared one; null when unclear. */
  readonly locale: string | null;
}

/**
 * Which variant the caller wants priced (S§5.2 variant coupling). A reader attaches a price only
 * to the variant this selects, or, with no selector, to the variant the URL itself selects. With
 * neither, and several variants each priced in one currency, it takes the cheapest by default, an
 * in-stock one first (the owner's rulings of 2026-11-29; `read/variants.ts`) and says so in
 * `ListingRead.variants`; a requested variant is never priced from another one, and a range is
 * never a variant's price.
 */
export interface VariantSelector {
  /** The platform's variant id (Shopify `?variant=`, a Woo variation id), as text. */
  readonly variantId?: string;
  readonly sku?: string;
  /**
   * Another product code the store states for the variant and for no other one (schema.org
   * `mpn`, `gtin*`, `model` or `productID`), for a variant with no id and no sku (Lee Valley's
   * offers name only a model). A platform reader matches it against the variant's SKU.
   */
  readonly code?: string;
  /** Option names and values as the store writes them ("Capacity": "2TB"). */
  readonly options?: Readonly<Record<string, string>>;
}

/** One variant a reader saw, named so that a later read can select exactly it. */
export interface SeenVariant {
  /** Stable for the same variant from read to read: its selector as text (`id:…`, `sku:…`). */
  readonly key: string;
  /**
   * How the store names it ("A1 mini", "Red / L"): page text, at most 200 characters. With no name
   * of the store's, the selector's own value (a SKU, a code).
   */
  readonly label: string;
  /**
   * True when the label is the store's own name for this variant (its options or its own name) and
   * no sibling carries the same name: what tells it apart when matching the product (S§5.4). False
   * when the label is only its selector's value or a name its siblings share.
   */
  readonly named: boolean;
  /** A selector that names this variant and no other one the reader saw. */
  readonly selector: VariantSelector;
}

/**
 * The variants a read saw and which one it priced (S§5.2 variant coupling). Absent from a read of a
 * product with one variant, or whose variants cannot be told apart.
 */
export interface ReadVariants {
  /**
   * True when neither the selector nor the URL named a variant and the read took the cheapest
   * candidate (in stock, or stating when it is back; with none, any; ties: the store's own default,
   * then page order): chosen by default, not requested. Such a read always names the variant it
   * chose (`chosen` is not null), so the caller can pin it.
   */
  readonly byDefault: boolean;
  /** The variant priced, or null when the reader cannot name it among the others. */
  readonly chosen: SeenVariant | null;
  /** Every variant the reader could name, in the store's order, at most `MAX_SEEN_VARIANTS`. */
  readonly seen: readonly SeenVariant[];
}

/** The most variants a read lists in `ReadVariants.seen`. */
export const MAX_SEEN_VARIANTS = 100;

/**
 * The kinds of store switch steering tells apart (read/steer.ts `acceptStoreSwitch` decides what
 * each needs): Shopify Markets' `?currency=`; a same-origin link or GET form on a page; and, so they
 * can be recorded and left alone, a WooCommerce plugin's switcher, Magento's, and an osCommerce or
 * Zen Cart currency box.
 */
export type StoreSwitchKind =
  | 'shopify_markets'
  | 'page_switch'
  | 'woo_plugin'
  | 'magento'
  | 'oscommerce';

/**
 * Whether and how a read was steered to its target currency (S§5.2 "Currency steering"): the
 * listing's own currency when it has one, else the desired one (read/steer.ts `targetCurrency`).
 * Present on a read whose store stated a known currency other than the target; absent otherwise.
 * A detail for logs and Diagnostics, never a figure: nothing here is converted or relabelled. Only
 * `steered` changes the read; with any other outcome the read is in the store's own currency.
 *
 * - `steered`: the store's own switch was followed and the platform itself then stated the target
 *   currency (the owner's ruling of 2026-11-29, "proven billing only").
 * - `no_switch`: the store offers no switch of its own to the target currency.
 * - `not_used`: a switch of a kind that converts at the store's own rates (WooCommerce, Magento,
 *   osCommerce or Zen Cart); not asked.
 * - `unproven_billing`: a switch found on the page, which no platform answer could prove the store
 *   bills in (page markup is not billing evidence); not asked.
 * - `other_market`: the read is under another market's locale prefix than the user's; steering it
 *   would show that market's prices in the target currency. Not asked.
 * - `held`: a steer of this store and market to this currency did not take within
 *   `STEERING_HOLD_MS`; not asked again yet.
 * - `gave_up`: the listing has no currency yet, its last `STEER_GIVE_UP_AFTER` checks failed and
 *   `listingSince` is `STEER_GIVE_UP_AFTER_MS` ago or more; steering is not asked and the store's
 *   own read stands (to be adopted).
 * - `failed`: the switch was asked and no steered read stating the target currency came of it.
 */
export interface CurrencySteering {
  /** The currency the read was steered to. */
  readonly target: MinorUnitCurrency;
  /** The currency the store stated before steering. */
  readonly stated: MinorUnitCurrency;
  readonly outcome:
    | 'steered'
    | 'no_switch'
    | 'not_used'
    | 'unproven_billing'
    | 'other_market'
    | 'held'
    | 'gave_up'
    | 'failed';
  /** The kind of switch, or null when none was found. */
  readonly via: StoreSwitchKind | null;
  /** What carries it: a link, a GET form, or a query parameter of the platform's; null with none. */
  readonly element: 'link' | 'form' | 'query_parameter' | null;
  /** The switch URL (asked, or found and not asked), or null. */
  readonly url: string | null;
  /** Code-written. */
  readonly detail: string;
}

/**
 * Failed steers, remembered so a store that never takes a currency is not asked on every sweep
 * (read/steer.ts `createSteeringMemory`). Keyed by store, market prefix and target currency.
 */
export interface SteeringMemory {
  /** The failure remembered for `key` that is still held at `now`, or null. */
  held(key: string, now: number): { readonly at: number; readonly detail: string } | null;
  remember(key: string, at: number, detail: string): void;
  /** The wall or 429 that backed steering off for `key`, while it lasts at `now`; else null. */
  backedOff(
    key: string,
    now: number,
  ): { readonly until: number; readonly outcome: PageResult['outcome'] } | null;
  backOff(key: string, until: number, outcome: PageResult['outcome']): void;
}

export interface ReadRequest {
  /** The listing URL to read. Already through intake normalisation and the regional rewrite. */
  readonly url: string;
  readonly market: Market;
  readonly store: StoreHints | null;
  readonly variant: VariantSelector | null;
  /**
   * The currency the listing has adopted (S§5.8 Intake), when it has one. Currency belongs to the
   * listing (S§2.2): a read is steered to it, and only a listing with none yet is steered to the
   * desired currency (read/steer.ts `targetCurrency`). Absent or `unknown`: none yet.
   */
  readonly listingCurrency?: ListingCurrency;
  /**
   * How many checks of the listing have failed in a row before this one (`listing.consecutive_errors`).
   * A listing with no currency yet gives up currency steering after `STEER_GIVE_UP_AFTER` of them
   * and `STEER_GIVE_UP_AFTER_MS` (S§5.2 "Currency steering"). Absent: none.
   */
  readonly failedChecks?: number;
  /**
   * When a watch began tracking the listing, epoch milliseconds: the sweep sends the earliest
   * `watch_listing.tracked_since` of an active watch's tracked link (migration 0014), else
   * `listing.first_seen_at`; a search's read sends `first_seen_at`. A listing with no currency yet
   * gives up steering only once `STEER_GIVE_UP_AFTER_MS` have passed since then as well. Absent:
   * never gives up.
   */
  readonly listingSince?: number;
  /**
   * When the read happens, epoch milliseconds: a stated date of return counts only after it
   * (S§5.2 default variant). Readers stay pure, so it is passed in: the ladder sets it from the
   * context's clock when the caller leaves it out. A document reader without it uses the page's
   * own `Date` header, and with neither no date of return counts.
   */
  readonly readAt?: number;
}

/** What a reader may use besides its input. Bound to one read by the caller. */
export interface ReaderContext {
  /**
   * One guarded, paced request under the read's deadline. The optional storefront catalog
   * operation is a fixed search; other requests are GETs.
   * `api` for a platform or public JSON endpoint, `http` for a page.
   */
  get(request: ReaderGetRequest): Promise<PageResult>;
  /** Epoch milliseconds. */
  now(): number;
  /** Failed currency steers to hold (S§5.2); absent, every read may ask its switch. */
  readonly steering?: SteeringMemory;
}

/** Identifiers the page or payload states. Text as read, trimmed; never inferred from a title. */
export interface ReadIdentifiers {
  readonly brand: string | null;
  readonly gtin: string | null;
  readonly mpn: string | null;
  readonly sku: string | null;
  /** The platform's own id of the thing priced (a variant id), as text. */
  readonly externalId: string | null;
}

/**
 * One reading of one listing by one method. Field meanings and their rules are those of
 * `price_observation` (S§4.1, packages/shared `PriceObservation`): every amount is integer minor
 * units of `currency`; with currency `unknown` every amount is null and the figures stay as text
 * in `candidates`; a sticker needs at least one candidate.
 */
export interface ListingRead {
  readonly method: ReadMethod;
  /** The rung of the request the price came from. */
  readonly rung: Extract<Rung, 'api' | 'http'>;
  readonly title: string | null;
  readonly identifiers: ReadIdentifiers;
  /** The options of the variant priced, as the store names them. Empty when there are none. */
  readonly variant: Readonly<Record<string, string>>;
  readonly condition: Condition;
  readonly currency: ListingCurrency;
  readonly sticker: number | null;
  /** A struck-through or "was" price: a claim, never a baseline (S§5.5). */
  readonly referenceClaimed: number | null;
  /** The amount off of a coupon the buyer must clip or enter; it never lowers the sticker. */
  readonly coupon: number | null;
  readonly memberPrice: number | null;
  readonly shipping: number | null;
  readonly shippingStatus: ShippingStatus;
  readonly taxIncluded: boolean | null;
  readonly unitPrice: number | null;
  readonly unit: PriceUnit | null;
  readonly availability: Availability;
  /** Every price figure this method saw, as text, with a confidence set by code (S§5.2). */
  readonly candidates: readonly RawCandidate[];
  /** The variants the reader saw and how the priced one was chosen; absent with one variant. */
  readonly variants?: ReadVariants;
  /** Currency steering, when the store stated another currency than the read's target one. */
  readonly steering?: CurrencySteering;
}

/**
 * Why a method that applies read no usable listing. `multiple_prices`: more than one distinct
 * price and no rule picks one (S§5.2). `variant_not_found`: the selector names no variant here,
 * or several and none is selected and the default (the cheapest) cannot be taken: the URL names a
 * variant, a variant has no one price, they are priced as a range or in several currencies, or the
 * cheapest has nothing to name it by. `converted_currency`: the figure is in a currency the store
 * converted for the visitor (S§2.3). `unreadable_price`: a figure was there and the price-text
 * rules refused it. `no_price`: the method's data is there and carries no price and no stock
 * signal. `too_much_work`: the page was refused unread, for the work that reading it would ask
 * (structured/work.ts). `fetch_failed`: the reader's own request did not end `ok` (the outcome says
 * how).
 */
export type NoReadReason =
  | 'multiple_prices'
  | 'variant_not_found'
  | 'converted_currency'
  | 'unreadable_price'
  | 'no_price'
  | 'too_much_work'
  | 'fetch_failed';

/**
 * The product a platform's own endpoint answered with (S§5.8 "Another product at the listing's
 * address"), whatever the reader then made of its price: a shop can give a product's address to
 * another product, and only the platform's own ids say so. Text as the platform writes it.
 */
export interface StatedProduct {
  /**
   * The platform's id of the product itself: Shopify's product id, a WooCommerce product's post id
   * (the parent's, for a variation), a Magento product's entity id (the configurable one's, for a
   * variant). Null when the answer states none.
   */
  readonly id: string | null;
  /** The ids of its variants, as the platform names them. */
  readonly variantIds: readonly string[];
  /** The product's SKU and its variants', where stated. */
  readonly skus: readonly string[];
  readonly title: string | null;
  /**
   * The product page the answer is for. Shopify redirects a `.js` to another handle's, so it is
   * where the answer came from, with the handle it states; WooCommerce and Magento are asked for the
   * listing's own slug or key and answer for no other, so it is the URL asked.
   */
  readonly url: string;
}

export type ReaderOutcome =
  | {
      readonly kind: 'read';
      readonly read: ListingRead;
      /** An endpoint reader's: the product the platform answered with. */
      readonly product?: StatedProduct;
    }
  /** This method has nothing of its kind here (no JSON-LD block, not this platform). */
  | { readonly kind: 'not_applicable' }
  | {
      readonly kind: 'no_read';
      readonly method: ReadMethod;
      readonly reason: NoReadReason;
      /** Code-written, for logs and Diagnostics; never shown as a figure. */
      readonly detail: string;
      /** What was seen, kept for the failed read's record. */
      readonly candidates: readonly RawCandidate[];
      /** The fetch result behind a `fetch_failed`, null otherwise. */
      readonly fetch: PageResult['outcome'] | null;
      /**
       * Ends the ladder whatever the reason: the page must not answer instead. A Shopify read whose
       * currency steering the listing needed met a passing failure (S§5.2 "Currency steering"):
       * the page would only state the store's own currency.
       */
      readonly final?: true;
      /**
       * A platform reader that could have steered the currency failed for a passing reason: a
       * later rung's read in another currency than the target is not taken (read/ladder.ts).
       */
      readonly steerable?: true;
      /** An endpoint reader's: the product the platform answered with, when it answered with one. */
      readonly product?: StatedProduct;
    };

/**
 * A reader that asks an endpoint of its own (platform JSON, a hand-written adapter). It runs
 * before the page is fetched. `applies` is cheap and makes no request.
 */
export interface EndpointReader {
  readonly method: ReadMethod;
  applies(request: ReadRequest): boolean;
  read(request: ReadRequest, context: ReaderContext): Promise<ReaderOutcome>;
}

/** A reader of the fetched page (JSON-LD, microdata, OpenGraph). Pure: no request, no clock. */
export interface DocumentReader {
  readonly method: ReadMethod;
  read(request: ReadRequest, page: PageResponse): ReaderOutcome;
}
