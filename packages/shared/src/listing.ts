// S§4.1 listing and price_observation.
import { z } from 'zod';
import { AmountMinor, distinct, Id, StoreText, Timestamp } from './common.ts';
import { ListingCurrency, UNKNOWN_CURRENCY } from './currency.ts';
import {
  Availability,
  Condition,
  ListingChannel,
  ObservationOrigin,
  PriceComponent,
  PriceUnit,
  ReadMethod,
  Rung,
  SellerKind,
  ShippingStatus,
} from './vocab.ts';

const ref = z.string().min(1).max(256).nullable();

/**
 * An http(s) URL without user-info: credentials never sit in a stored URL. Checked on the text
 * (no `@` in the authority), because packages/core loads no DOM or Node types for `URL`.
 */
const CanonicalUrl = z
  .httpUrl()
  .max(2048)
  .regex(/^https?:\/\/[^/?#@]+(?:[/?#]|$)/i, 'a canonical URL carries no user-info');

/**
 * A variant selector as a listing stores it (S§5.2 "Variant coupling"): the fields the readers
 * match, at least one of them. `code` is a product code the store states for that variant alone
 * (mpn, gtin, model) when it gives it no id and no SKU.
 */
export const StoredVariantSelector = z
  .strictObject({
    variantId: z.string().min(1).max(200).optional(),
    sku: z.string().min(1).max(256).optional(),
    code: z.string().min(1).max(256).optional(),
    options: z.record(StoreText, z.string().min(1).max(200)).optional(),
  })
  .refine(
    (s) =>
      s.variantId !== undefined ||
      s.sku !== undefined ||
      s.code !== undefined ||
      (s.options !== undefined && Object.keys(s.options).length > 0),
    'a selector names a variant by at least one field',
  );
export type StoredVariantSelector = z.infer<typeof StoredVariantSelector>;

/**
 * `listing.variant_pin_json` (migration 0008): the variant selector every read of the listing
 * sends, so that a price change is never a change of variant, and where it came from. `default`:
 * neither the link nor its options named a variant and the first priced read took the plain
 * product, the cheapest (the owner's rulings of 2026-11-29); `person`: the user chose another
 * variant the last read saw, and a listing of its own follows it.
 */
export const VariantPin = z.strictObject({
  by: z.enum(['default', 'person']),
  /** The variant's key as the reader gave it (`sku:…`, `id:…`): what the pin is compared by. */
  key: z.string().min(1).max(600),
  selector: StoredVariantSelector,
  /**
   * True when the store names the variant (its own name or options, no sibling sharing it): only
   * then can a name watch's matcher judge it (S§5.2). Absent: not known to be named.
   */
  named: z.boolean().optional(),
  /** The variant's options as the read gave them, for the matcher; absent when it gave none. */
  options: z.record(StoreText, z.string().min(1).max(200)).optional(),
  /** How the store names the variant: page text, shown as data. */
  label: z.string().min(1).max(200),
});
export type VariantPin = z.infer<typeof VariantPin>;

/** One variant a read saw: a stable key, the store's name for it and the selector naming it. */
export const SeenVariantRecord = z.strictObject({
  key: z.string().min(1).max(600),
  label: z.string().min(1).max(200),
  selector: StoredVariantSelector,
});
export type SeenVariantRecord = z.infer<typeof SeenVariantRecord>;

/** `listing.variants_seen_json` (migration 0008): the variants the last read that saw several saw. */
export const VariantsSeen = z.strictObject({
  observedAt: Timestamp,
  /** The key of the variant that read priced, or null when it could not name it. */
  chosen: z.string().min(1).max(600).nullable(),
  seen: z.array(SeenVariantRecord).max(100),
});
export type VariantsSeen = z.infer<typeof VariantsSeen>;

/**
 * `listing.identifiers_json` (migration 0009): the brand, MPN and GTIN the listing's reads stated,
 * the latest stated value of each (S§5.4 tier 1 evidence; what a link watch whose page is gone asks
 * the matcher for its replacement, S§5.8).
 */
export const ListingReadIdentifiers = z.strictObject({
  brand: z.string().min(1).max(200).nullable(),
  mpn: z.string().min(1).max(64).nullable(),
  gtin: z.string().min(1).max(32).nullable(),
});
export type ListingReadIdentifiers = z.infer<typeof ListingReadIdentifiers>;

/** The platform's own id of a product, as `listing.platform_product_id` holds one (migration 0018). */
export const PlatformProductId = z.string().min(1).max(64);

/**
 * A product page of the shop that its endpoint named as another product's while it was asked for a
 * listing's: the other product's id, and the page's address as the platform reader states it. `since`:
 * from when on the shop has led there without showing the listing's own product at its own address.
 */
export const OtherProductPage = z.strictObject({
  id: PlatformProductId,
  url: z.string().min(1).max(2048),
  since: Timestamp,
});
export type OtherProductPage = z.infer<typeof OtherProductPage>;

/** How many such pages a listing keeps, the last named first: a daily deal leads to another each day. */
export const MAX_OTHER_PRODUCT_PAGES = 20;

/**
 * `listing.other_product_json` (migration 0019, S§5.8 "Another product at the listing's address"):
 * the shop's answer under another product id than the listing's, and what a person said of it. Each
 * part is there only while it holds. `refused`: the id the last read was refused for, and that read's
 * time. `taken`: the person said it is still their product; when (the first time, where they said it
 * again of another one), and what the listing was before. `apart`: that has ended, taken back or
 * because the first product answered again; from when to when its reads were the other product's.
 * `elsewhere` (P2-S31): the pages to which the shop led the listing's address and which its endpoint
 * said are another product's, where their SKUs and their titles leave no doubt of it; each until the
 * endpoint states the listing's own product there, or names it again with a doubt. They count for seven
 * days from `since` (apps/server/src/sweep/own.ts).
 */
export const ListingOtherProduct = z.strictObject({
  refused: z.strictObject({ id: PlatformProductId, at: Timestamp }).optional(),
  taken: z
    .strictObject({
      at: Timestamp,
      before: z.strictObject({
        id: PlatformProductId,
        title: z.string(),
        sku: z.string().nullable(),
        externalId: z.string().nullable(),
        condition: Condition,
        variant: z.record(z.string(), z.string()),
        identifiers: ListingReadIdentifiers.nullable(),
        variantsSeen: VariantsSeen.nullable(),
      }),
    })
    .optional(),
  apart: z.strictObject({ from: Timestamp, to: Timestamp }).optional(),
  elsewhere: z.array(OtherProductPage).min(1).max(MAX_OTHER_PRODUCT_PAGES).optional(),
});
export type ListingOtherProduct = z.infer<typeof ListingOtherProduct>;

/**
 * One purchasable thing at one place (S§4.1, S§8). Catalogue data: not user-owned. There is no
 * status field: a listing's state is derived from `goneAt`, `trackable` and `consecutiveErrors`.
 */
export const Listing = z.strictObject({
  id: Id,
  productId: Id.nullable(),
  storeId: Id,
  channel: ListingChannel,
  urlCanonical: CanonicalUrl,
  externalId: ref,
  sku: ref,
  sellerId: ref,
  sellerKind: SellerKind,
  condition: Condition,
  currency: ListingCurrency,
  title: z.string().min(1).max(500),
  /** Variant options as the store names them ("Size": "XL", "option1": "Black"). */
  variant: z.record(StoreText, z.string().min(1).max(200)),
  trackable: z.boolean(),
  firstSeenAt: Timestamp,
  lastSeenAt: Timestamp,
  goneAt: Timestamp.nullable(),
  consecutiveErrors: z.int().nonnegative(),
  /** The pinned variant (migration 0008); null or absent when there is none. */
  variantPin: VariantPin.nullable().optional(),
  /** The variants the last read saw (migration 0008); null or absent when none was recorded. */
  variantsSeen: VariantsSeen.nullable().optional(),
  /** The identifiers its reads stated (migration 0009); null or absent when none was. */
  identifiers: ListingReadIdentifiers.nullable().optional(),
  /** The platform's own id of its product (migration 0018, S§5.8); null or absent when not known. */
  platformProductId: PlatformProductId.nullable().optional(),
  /** Another product id the shop answered with (migration 0019, S§5.8); null or absent for none. */
  otherProduct: ListingOtherProduct.nullable().optional(),
});
export type Listing = z.infer<typeof Listing>;

/** One price candidate as read, kept as text (S§5.2); the confidence is assigned by code. */
export const RawCandidate = z.strictObject({
  method: ReadMethod,
  confidence: z.number().min(0).max(1),
  value: z.string().min(1).max(256),
});
export type RawCandidate = z.infer<typeof RawCandidate>;

/** Every amount field of an observation: integer minor units of the observation's currency. */
export const OBSERVATION_AMOUNT_FIELDS = [
  'sticker',
  'referenceClaimed',
  'coupon',
  'memberPrice',
  'shipping',
  'tax',
  'dutyEstimate',
  'unitPrice',
  'effective',
  'landed',
] as const;

const amount = AmountMinor.nullable();

const fields = z.strictObject({
  id: Id,
  listingId: Id,
  observedAt: Timestamp,
  currency: ListingCurrency,
  sticker: amount,
  /** A struck-through or "was" price: a claim, never a baseline (S§5.5). */
  referenceClaimed: amount,
  /** An amount off. A percentage coupon becomes an amount only when its base is known. */
  coupon: amount,
  memberPrice: amount,
  shipping: amount,
  shippingStatus: ShippingStatus,
  tax: amount,
  taxIncluded: z.boolean().nullable(),
  dutyEstimate: amount,
  unitPrice: amount,
  unit: PriceUnit.nullable(),
  effective: amount,
  landed: amount,
  missingComponents: distinct(PriceComponent, 4),
  availability: Availability,
  readPath: ReadMethod,
  rung: Rung,
  rawCandidates: z.array(RawCandidate).max(20),
  /** Who made it (migration 0012): null or absent is the sweep; `search` a search run (S§5.6). */
  origin: ObservationOrigin.nullable().optional(),
  /**
   * What this read gave (migration 0016), where the listing has what it adopted: the condition (null
   * or absent: not recorded; `unknown`: the read gave none of the others, which says nothing of the
   * page, since it may state one this read did not take) and its `listing_title` row.
   */
  statedCondition: Condition.nullable().optional(),
  statedTitleId: Id.nullable().optional(),
});
type Fields = z.infer<typeof fields>;

/**
 * Whether each component must be listed as missing (true), must not be (false), or is left to
 * the Phase 1 derivation's policy (null). Only rules that need no policy are fixed here.
 */
function mustList(o: Fields): Record<PriceComponent, boolean | null> {
  const shipping = { known: false, estimated: null, conditional: true, unknown: true } as const;
  return {
    sticker: o.sticker === null,
    shipping: shipping[o.shippingStatus],
    // taxIncluded false with no amount: listed or not by the "before tax" policy (S§5.5, S§9 #10).
    tax: o.taxIncluded === null ? true : o.taxIncluded || o.tax !== null ? false : null,
    duty_estimate: o.dutyEstimate !== null ? false : null,
  };
}

/**
 * One read of a listing's price and availability (S§4.1). Append-only. One currency for every
 * amount; with `unknown` every amount is null and the figures read stay as text in rawCandidates.
 *
 * `effective` and `landed` are derived by the Phase 1 function in packages/core. This schema
 * guarantees only: `missingComponents` agrees with the fields it describes as far as `mustList`
 * fixes it; `effective` needs a sticker and is at most the sticker; `landed` needs `effective`,
 * known shipping and an empty missing list (so tax inclusion is known), and is at least
 * `effective`. It does not check the arithmetic, nor which taxes or duties a total includes.
 */
export const PriceObservation = fields.superRefine((o, ctx) => {
  const refuse = (path: string, message: string) =>
    ctx.addIssue({ code: 'custom', path: [path], message });
  if (o.currency === UNKNOWN_CURRENCY) {
    for (const field of OBSERVATION_AMOUNT_FIELDS) {
      if (o[field] !== null) refuse(field, 'currency is unknown, so every amount is null (S§2.2)');
    }
  }
  if (o.statedTitleId != null && o.statedCondition == null) {
    refuse('statedTitleId', 'a stated title is recorded with the stated condition');
  }
  const shippingHasAmount = o.shippingStatus === 'known' || o.shippingStatus === 'estimated';
  if (shippingHasAmount !== (o.shipping !== null)) {
    refuse('shipping', 'an amount goes with known or estimated shipping only');
  }
  if ((o.unitPrice === null) !== (o.unit === null)) {
    refuse('unit', 'a unit price and its unit come together');
  }
  for (const [component, rule] of Object.entries(mustList(o))) {
    if (rule !== null && rule !== o.missingComponents.includes(component as PriceComponent)) {
      refuse('missingComponents', `${component} must ${rule ? '' : 'not '}be listed as missing`);
    }
  }
  if (o.effective !== null && (o.sticker === null || o.effective > o.sticker)) {
    refuse('effective', 'an effective price needs the sticker and is at most the sticker');
  }
  if (
    o.landed !== null &&
    (o.effective === null ||
      o.landed < o.effective ||
      o.shippingStatus !== 'known' ||
      o.missingComponents.length > 0)
  ) {
    refuse('landed', 'a landed price needs effective (≤ landed), known shipping, nothing missing');
  }
  if (o.sticker !== null && o.rawCandidates.length === 0) {
    refuse('rawCandidates', 'a price keeps the candidates it was read from (S§5.2)');
  }
  const keepsText = o.currency === UNKNOWN_CURRENCY && o.rawCandidates.length > 0;
  if (o.sticker === null && o.availability !== 'out' && !keepsText) {
    refuse('sticker', 'no price, no stock signal and nothing read: a failed read (S§2.10)');
  }
});
export type PriceObservation = z.infer<typeof PriceObservation>;
