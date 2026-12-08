// The listing key that deduplicates web hits (S§5.3 "store + SKU, else clean URL"; ported from the
// predecessor's web_discovery.listing_key, corpus area `listing-key`). Two hits, or a hit and a
// listing already held, with one key are one listing. The store is one storefront (S§4.1: host and
// market prefix), not the retailer: amazon.com and amazon.ca, or a Shopify store's /en-ca and
// default markets, sell one SKU as two listings in two currencies.
import { normaliseHost } from '../currency/host.ts';
import { canonicalText } from '../matching/fingerprint.ts';
import { normaliseWatchInput } from '../watches/intake.ts';

export interface ListingKeyInput {
  /** The listing's URL as found or read. */
  readonly url: string;
  /** The store's own item id as a read reported it; null when it reported none. */
  readonly sku: string | null;
  /** The storefront's Shopify Markets prefix ("/en-ca"); "" or absent for the default market. */
  readonly marketPrefix?: string;
}

// A Markets locale path: "/xx" or "/xx-yy" (packages/core market/shopify.ts).
const MARKET_PREFIX = /^\/[a-z]{2}(?:-[a-z]{2})?$/;

/**
 * The key. With a SKU: `sku:<host><market prefix>:<sku>` (host as normaliseHost gives it, prefix in
 * lower case, SKU in canonical text as the listing fingerprint has it). Without one: `url:<clean
 * URL>`, the link as watch intake stores it, so the key is a watch's dedupe key for that link. Null
 * when the URL is not an http(s) link intake accepts, or the market prefix is not a locale path.
 */
export function listingKey(input: ListingKeyInput): string | null {
  const raw = input.marketPrefix ?? '';
  if (typeof raw !== 'string') return null;
  const prefix = raw.toLowerCase();
  if (prefix !== '' && !MARKET_PREFIX.test(prefix)) return null;
  const normalised = typeof input.url === 'string' ? normaliseWatchInput(input.url) : null;
  if (normalised === null || !normalised.ok || normalised.kind !== 'product') return null;
  const sku = canonicalText(input.sku);
  const host = normaliseHost(URL.parse(normalised.value)?.hostname);
  if (sku !== '' && host !== null) return `sku:${host}${prefix}:${sku}`;
  return `url:${normalised.value}`;
}
