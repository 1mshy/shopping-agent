// What the Shopify Global Catalog gives the search: leads (S§8 "Lead"), never prices. A lead names
// a shop, the product page to re-read there, what to match it by, and the link the user is finally
// sent to. The Catalog's own price and availability ride along only to order which leads are read
// first; they sit in a type that is not Money, not an observation and not a read, and that forgets
// them 10 minutes after they were fetched (Shopify's caching limit, lab/catalog/SOURCES.md §5), on
// a monotonic clock the source owns: no caller passes a time, and setting the wall clock back does
// not extend the hold.
//
// A lead does not serialise by accident (S§5.3: no Catalog payload is persisted). Its data and a
// price hint's live in private fields behind getters: `toJSON` throws, so `JSON.stringify` of a
// lead, a list of leads or an outcome holding them fails instead of writing a Catalog payload to a
// database column, a file or a log; a spread, a rest-destructure or a `structuredClone` copies own
// enumerable properties only, of which there are none, so it carries no Catalog data; and
// `util.inspect` (and so `console.log`) prints a fixed label. Reading a field is always a
// deliberate property access.
import type { MinorUnitCurrency } from '@agentic-dasher/shared';

/** Price and availability may be held at most this long after they were fetched (Shopify's terms). */
export const CATALOG_PRICE_HOLD_MS = 10 * 60 * 1000;
/** Other product metadata (titles, links, identifiers) may be held at most this long. */
export const CATALOG_METADATA_HOLD_MS = 24 * 60 * 60 * 1000;

const NOT_STORED =
  'Shopify Catalog results are held in memory only and are never serialised or stored (S§5.3)';

/** `util.inspect`'s hook, without loading node:util. */
const INSPECT = Symbol.for('nodejs.util.inspect.custom');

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
 * figures are private: `at()` gives them only while `clock` has moved at most
 * `CATALOG_PRICE_HOLD_MS` since the hint was made, and forgets them for good at the first ask
 * after that (or if the clock ever reads earlier than at the start).
 */
export class CatalogPriceHint {
  #reading: CatalogPriceReading | null;
  readonly #fetchedAt: number;
  readonly #clock: () => number;
  readonly #since: number;

  /**
   * `fetchedAt`: when the Catalog answered, epoch milliseconds (for display). `clock`: the
   * source's monotonic clock in milliseconds; the hold runs on it from now.
   */
  constructor(reading: CatalogPriceReading, fetchedAt: number, clock: () => number) {
    this.#reading = Object.freeze({
      unverifiedMinor: reading.unverifiedMinor,
      currency: reading.currency,
      available: reading.available,
    });
    this.#fetchedAt = fetchedAt;
    this.#clock = clock;
    this.#since = clock();
    Object.freeze(this);
  }

  /** When the Catalog answered, epoch milliseconds. */
  get fetchedAt(): number {
    return this.#fetchedAt;
  }

  /** The last instant the figures may be used, on the wall clock: `fetchedAt + 10 min`. */
  get expiresAt(): number {
    return this.#fetchedAt + CATALOG_PRICE_HOLD_MS;
  }

  /**
   * The figures while they may be held, else null (and they are forgotten). Takes no time. What it
   * returns is a frozen plain object: reading it is a deliberate act, and a caller that keeps it
   * keeps the figures past the hold. Use it at once, to order reads; never store it.
   */
  at(): CatalogPriceReading | null {
    const age = this.#clock() - this.#since;
    if (!(age >= 0 && age <= CATALOG_PRICE_HOLD_MS)) this.#reading = null;
    return this.#reading;
  }

  toJSON(): never {
    throw new TypeError(NOT_STORED);
  }

  [INSPECT](): string {
    return 'CatalogPriceHint [Shopify Catalog figures, not shown]';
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
 * `readUrl` at the shop (S§5.3, S§5.6 step 4) and only that read can price it. Its data is private
 * (see the module comment); each getter below is the one way to it.
 */
export class CatalogLead {
  readonly #fields: CatalogLeadFields;

  constructor(fields: CatalogLeadFields) {
    this.#fields = Object.freeze({
      id: fields.id,
      title: fields.title,
      variantTitle: fields.variantTitle,
      shop: Object.freeze({ ...fields.shop }),
      readUrl: fields.readUrl,
      outboundUrl: fields.outboundUrl,
      checkoutUrl: fields.checkoutUrl,
      identifiers: Object.freeze({ ...fields.identifiers }),
      options: Object.freeze({ ...fields.options }),
      fetchedAt: fields.fetchedAt,
      price: fields.price,
    });
    Object.freeze(this);
  }

  get source(): 'shopify_global_catalog' {
    return 'shopify_global_catalog';
  }

  /** A lead is never verified (S§8): only a read at the shop is. */
  get verified(): false {
    return false;
  }

  /**
   * Opaque, random, and meaningful only to the source that made the lead: the search stream names
   * a lead by it, and `CatalogSource.outboundLink(id)` gives its attributed link at click time
   * while the 24-hour hold lasts.
   */
  get id(): string {
    return this.#fields.id;
  }

  get title(): string {
    return this.#fields.title;
  }

  get variantTitle(): string | null {
    return this.#fields.variantTitle;
  }

  /**
   * A frozen plain object, as are `identifiers` and `options`: once read, it is the caller's data,
   * serialisable like any object. Read what is needed, when it is needed; never store it.
   */
  get shop(): CatalogShop {
    return this.#fields.shop;
  }

  /**
   * The product page to re-read at the shop: the link with the Catalog's attribution parameters
   * (`_gsid`, `utm_*`, `shcgid`, `shclid`) and fragment taken off, so the engine's own read is not
   * counted as a shopper's click. Never shown to the user; `outboundUrl` is.
   */
  get readUrl(): string {
    return this.#fields.readUrl;
  }

  /**
   * The link the user is sent to: the Catalog's variant (else product) URL, byte for byte, every
   * attribution parameter intact. Never parsed and rebuilt.
   */
  get outboundUrl(): string {
    return this.#fields.outboundUrl;
  }

  /** The Catalog's checkout URL, byte for byte; null when it gave none or not a safe link. */
  get checkoutUrl(): string | null {
    return this.#fields.checkoutUrl;
  }

  get identifiers(): CatalogIdentifiers {
    return this.#fields.identifiers;
  }

  /** The variant's options as the Catalog names them ("Size": "10"). */
  get options(): Readonly<Record<string, string>> {
    return this.#fields.options;
  }

  /** When the Catalog answered, epoch milliseconds. */
  get fetchedAt(): number {
    return this.#fields.fetchedAt;
  }

  /** The Catalog's price and availability, for ordering reads only; null when none or expired. */
  get price(): CatalogPriceHint | null {
    return this.#fields.price;
  }

  /** The same lead (another instance, the same private data) without the Catalog's price. */
  withoutPrice(): CatalogLead {
    return this.#fields.price === null ? this : new CatalogLead({ ...this.#fields, price: null });
  }

  toJSON(): never {
    throw new TypeError(NOT_STORED);
  }

  [INSPECT](): string {
    return 'CatalogLead [Shopify Catalog lead, not shown]';
  }
}
