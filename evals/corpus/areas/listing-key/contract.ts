// Contract of the listing key that deduplicates web hits (S§5.3 "Web hits are deduplicated with a
// listing key (store + SKU, else clean URL)"; S§4.1 a store is one storefront, host + market prefix;
// port map S§7 row "Web discovery candidate filter, listing key": web_discovery.listing_key). Pure:
// a listing's URL, the SKU its read reported and the storefront's market prefix in, a key out.

/** How a case's expected value was established. */
export type How =
  | 'test assertion'
  | 'reading the function'
  | 'running the function offline'
  | 'spec';

export interface Provenance {
  readonly file: string;
  readonly at: string;
  readonly how: How;
  readonly note?: string;
}

export interface ListingKeyInput {
  /** The listing's URL as found or read. */
  readonly url: string;
  /** The store's own item id, as the read reported it; null when it reported none. */
  readonly sku: string | null;
  /** The storefront's Shopify Markets prefix ("/en-ca"); "" or absent for the default market. */
  readonly marketPrefix?: string;
}

/**
 * The key. With a SKU: `sku:<host><market prefix>:<sku>`, the host lower case without "www." or a
 * port, the prefix lower case, the SKU in canonical text (NFKC, lower case, whitespace collapsed).
 * Without one: `url:<clean URL>`, the clean URL as watch intake writes it (normaliseWatchInput), so
 * the key equals a watch's dedupe key for the same link. Null when the URL is not an http(s) link
 * that normalisation accepts, or the market prefix is not a locale ("/xx" or "/xx-yy").
 */
export type ListingKey = (input: ListingKeyInput) => string | null;

export interface ListingKeyCase {
  readonly id: string;
  readonly what: string;
  readonly input: ListingKeyInput;
  readonly expected: string | null;
  readonly from: readonly [Provenance, ...Provenance[]];
  readonly divergence?: string;
  readonly specSilent?: true;
}
