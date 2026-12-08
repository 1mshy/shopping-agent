// What the Shopify Global Catalog gives the search: leads (S§8 "Lead"), never prices. A lead names
// a shop, the product page to re-read there, what to match it by, and the link the user is finally
// sent to. The Catalog's own price and availability ride along only to order which leads are read
// first; they sit in a type that is not Money, not an observation and not a read, and that forgets
// them 10 minutes after they were fetched (Shopify's caching limit, lab/catalog/SOURCES.md §5).
//
// Neither a lead nor a price hint can be serialised: `toJSON` throws, so `JSON.stringify` of a
// lead, a list of leads or an outcome holding them fails instead of writing a Catalog payload to a
// database column, a file or a log (S§5.3: no Catalog payload is persisted).
import type { MinorUnitCurrency } from '@agentic-dasher/shared';

/** Price and availability may be held at most this long after they were fetched (Shopify's terms). */
export const CATALOG_PRICE_HOLD_MS = 10 * 60 * 1000;
/** Other product metadata (titles, links, identifiers) may be held at most this long. */
export const CATALOG_METADATA_HOLD_MS = 24 * 60 * 60 * 1000;

const NOT_STORED =
  'Shopify Catalog results are held in memory only and are never serialised or stored (S§5.3)';

/** The Catalog's figure for one offer, while it may still be held. A hint, never a price. */
export interface CatalogPriceReading {
  /** The Catalog's amount in minor units of `currency`. Unverified: only for ordering reads. */
  readonly unverifiedMinor: number;
  /** Always the currency the search asked for: an offer in any other one is dropped. */
  readonly currency: MinorUnitCurrency;
  /** The Catalog's availability flag; null when it gave none. */
  readonly available: boolean | null;
}

/**
 * The Catalog's price and availability of one offer, for ordering which leads to read first. The
 * figures are private: `at(now)` gives them only while `now` is within `CATALOG_PRICE_HOLD_MS` of
 * `fetchedAt`, and forgets them for good at the first ask after that.
 */
export class CatalogPriceHint {
  #reading: CatalogPriceReading | null;
  /** When the Catalog answered, epoch milliseconds. */
  readonly fetchedAt: number;
  /** The last instant the figures may be used: `fetchedAt + CATALOG_PRICE_HOLD_MS`. */
  readonly expiresAt: number;

  constructor(reading: CatalogPriceReading, fetchedAt: number) {
    this.#reading = Object.freeze({ ...reading });
    this.fetchedAt = fetchedAt;
    this.expiresAt = fetchedAt + CATALOG_PRICE_HOLD_MS;
    Object.freeze(this);
  }

  /** The figures while they may be held, else null (and they are forgotten). */
  at(now: number): CatalogPriceReading | null {
    if (now > this.expiresAt) this.#reading = null;
    return this.#reading;
  }

  toJSON(): never {
    throw new TypeError(NOT_STORED);
  }
}

/** The shop, with the merchant attribution exactly as the Catalog gave it. */
export interface CatalogShop {
  /**
   * The seller's name, id and domain as sent; null where the Catalog gave none. In the live answers
   * of 2026-12-07 the domain was the shop's `*.myshopify.com` name, not the storefront's host.
   */
  readonly name: string | null;
  readonly id: string | null;
  readonly domain: string | null;
  /** The host of the product link, lower case: where the re-read goes. */
  readonly host: string;
}

/** Identifiers for matching (S§5.4), as text the Catalog sent; never inferred from a title. */
export interface CatalogIdentifiers {
  /** The Catalog's product and variant ids (`gid://shopify/...`), verbatim. */
  readonly productId: string | null;
  readonly variantId: string | null;
  readonly brand: string | null;
  readonly gtin: string | null;
  readonly mpn: string | null;
  readonly sku: string | null;
}

export interface CatalogLeadFields {
  readonly id: string;
  readonly title: string;
  readonly variantTitle: string | null;
  readonly shop: CatalogShop;
  readonly readUrl: string;
  readonly outboundUrl: string;
  readonly checkoutUrl: string | null;
  readonly identifiers: CatalogIdentifiers;
  readonly options: Readonly<Record<string, string>>;
  readonly fetchedAt: number;
  readonly price: CatalogPriceHint | null;
}

/**
 * One offer the Catalog named. Not verified and never shown as verified: the search re-reads
 * `readUrl` at the shop (S§5.3, S§5.6 step 4) and only that read can price it.
 */
export class CatalogLead {
  readonly source = 'shopify_global_catalog';
  /** A lead is never verified (S§8): only a read at the shop is. */
  readonly verified = false;
  /**
   * Opaque, random, and meaningful only to the source that made the lead: the search stream names
   * a lead by it, and `CatalogSource.outboundLink(id)` gives its attributed link at click time
   * while the 24-hour hold lasts.
   */
  readonly id: string;
  readonly title: string;
  readonly variantTitle: string | null;
  readonly shop: CatalogShop;
  /**
   * The product page to re-read at the shop: the link with the Catalog's attribution parameters
   * (`_gsid`, `utm_*`, `shcgid`, `shclid`) taken off, so the engine's own read is not counted as a
   * shopper's click. Never shown to the user; `outboundUrl` is.
   */
  readonly readUrl: string;
  /**
   * The link the user is sent to: the Catalog's variant (else product) URL, byte for byte, every
   * attribution parameter intact. Never parsed and rebuilt.
   */
  readonly outboundUrl: string;
  /** The Catalog's checkout URL, byte for byte; null when it gave none. */
  readonly checkoutUrl: string | null;
  readonly identifiers: CatalogIdentifiers;
  /** The variant's options as the Catalog names them ("Size": "10"). */
  readonly options: Readonly<Record<string, string>>;
  /** When the Catalog answered, epoch milliseconds. */
  readonly fetchedAt: number;
  /** The Catalog's price and availability, for ordering reads only; null when none or expired. */
  readonly price: CatalogPriceHint | null;

  constructor(fields: CatalogLeadFields) {
    this.id = fields.id;
    this.title = fields.title;
    this.variantTitle = fields.variantTitle;
    this.shop = Object.freeze({ ...fields.shop });
    this.readUrl = fields.readUrl;
    this.outboundUrl = fields.outboundUrl;
    this.checkoutUrl = fields.checkoutUrl;
    this.identifiers = Object.freeze({ ...fields.identifiers });
    this.options = Object.freeze({ ...fields.options });
    this.fetchedAt = fields.fetchedAt;
    this.price = fields.price;
    Object.freeze(this);
  }

  /** The same lead without the Catalog's price and availability (past their 10 minutes). */
  withoutPrice(): CatalogLead {
    return this.price === null ? this : new CatalogLead({ ...this, price: null });
  }

  toJSON(): never {
    throw new TypeError(NOT_STORED);
  }
}
