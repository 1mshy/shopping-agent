// Is the product page gone? (S§5.8 "Gone listings"; the owner's ruling of 2026-11-29: "If the
// product page is gone, blacklist that URL and try to find it elsewhere. It could even be the same
// site just changed the url to it.") Decided from what one check already has, without another
// request: the ladder's failed result, the page fetch of the listing's own URL (its outcome and the
// URL the response came from after redirects) and whether a platform endpoint answered 404.
//
// Conservative on purpose: a false "gone" blocks a working listing. Only a failed read is judged
// (an observation is never a gone read), and only these are gone reads:
// - `not_found`: the page fetch of the listing's URL ended `not_found` (HTTP 404 or 410), on the
//   listing's own site (a 404 after a redirect to another site says nothing of this store's page);
// - `redirected_home`: the product URL was redirected, on the same site, to the store's home page;
// - `redirected_listing`: ... to a collection, category or search page of the same store (sail.ca's
//   `/en-ca/products/…` → `/en-ca/collections/the-north-face`, where Shopify's `.js` also answers
//   404: that 404 is kept as evidence, `platformNotFound`, never a gone read on its own, since a
//   headless storefront answers it for every product).
// A redirect to another product page of the same store is `moved`: a replacement candidate, never
// a gone read. Everything else is no signal: a wall, a rate limit, a network error or timeout, a
// 5xx, a robots or budget refusal, a redirect to another site or to a page of no known kind, and a
// page that was there but gave no price.
import type { FetchOutcome, GoneReason } from '@agentic-dasher/shared';
import { parseShopifyProductUrl, parseWooProductUrl } from '@agentic-dasher/sources';

/** The ladder's page fetch of the listing's own URL, as the check's reader context saw it. */
export interface PageFetchSeen {
  readonly outcome: FetchOutcome;
  /** The URL the response came from, after redirects; null when no response was read. */
  readonly finalUrl: string | null;
}

export interface ReadSeen {
  /** The listing's URL (`listing.url_canonical`), the one the ladder fetched. */
  readonly url: string;
  /** The store's market prefix ("/en-ca"), or "". */
  readonly marketPrefix: string;
  /** Null when the ladder made no page fetch (an endpoint reader's refusal was final). */
  readonly page: PageFetchSeen | null;
  /** A platform endpoint of the listing (Shopify `.js`) answered 404 in this read. */
  readonly platformNotFound: boolean;
}

/** The ladder's failed result, as far as this decision reads it. */
export interface FailedReadSeen {
  readonly reason: string;
  readonly fetch: FetchOutcome | null;
}

export type GoneSignal =
  | {
      readonly kind: 'gone';
      readonly reason: GoneReason;
      /** Where the page fetch ended; null when not known. */
      readonly finalUrl: string | null;
      readonly platformNotFound: boolean;
    }
  | {
      readonly kind: 'moved';
      /** The other product page of the same store, without its query (a stale `?variant=`). */
      readonly to: string;
    }
  | { readonly kind: 'none' };

export const NO_GONE_SIGNAL: GoneSignal = { kind: 'none' };

/** A listing's page URL: its canonical URL without the `#variant=` key a followed variant adds. */
export function pageUrlOf(urlCanonical: string): string {
  const url = URL.parse(urlCanonical);
  if (url === null || !url.hash.startsWith('#variant=')) return urlCanonical;
  url.hash = '';
  return url.href;
}

/** Host names equal but for a leading `www.` (the same site). */
function sameSite(a: string, b: string): boolean {
  const bare = (h: string) => h.toLowerCase().replace(/^www\./, '');
  return bare(a) === bare(b);
}

const LOCALE = /^[a-z]{2}(?:-[a-z]{2})?$/;

/** Path segments, lower case, without empty ones (a trailing slash is the same page). */
function segmentsOf(pathname: string): string[] {
  return pathname
    .toLowerCase()
    .split('/')
    .filter((s) => s !== '');
}

/** The listing URL's own locale segment ("en-ca"), when more path follows it; else null. */
function localeOf(segments: readonly string[]): string | null {
  const first = segments[0];
  return first !== undefined && LOCALE.test(first) && segments.length > 1 ? first : null;
}

/**
 * Segments that name a page listing many products. A product page never starts with one of these
 * (Shopify's `/collections/<c>/products/<p>` is checked as a product first).
 */
const LISTING_ROOTS = new Set([
  'collections',
  'search',
  'catalogsearch',
  'category',
  'categories',
  'product-category',
]);

type PageKind =
  | { readonly kind: 'home' }
  | { readonly kind: 'listing' }
  | { readonly kind: 'product'; readonly key: string }
  | { readonly kind: 'other' };

/**
 * What kind of page a URL of the store is, by its path alone, after the store's market prefix (or
 * the listing URL's own locale segment) is set aside. Only kinds a path states beyond doubt: the
 * home page, a Shopify collection, a search, a category; a Shopify `/products/<handle>` or a
 * WooCommerce `/product/<slug>` page. Anything else is `other`, which is never a signal.
 */
function pageKind(url: URL, prefixes: ReadonlySet<string>): PageKind {
  let segments = segmentsOf(url.pathname);
  const first = segments[0];
  if (first !== undefined && prefixes.has(first)) segments = segments.slice(1);
  if (segments.length === 0) return { kind: 'home' };
  const shopify = parseShopifyProductUrl(url.href);
  if (shopify !== null) return { kind: 'product', key: `shopify:${shopify.handle.toLowerCase()}` };
  if (segments.length === 2 && segments[0] === 'product') {
    const woo = parseWooProductUrl(url.href);
    if (woo?.slug) return { kind: 'product', key: `woo:${woo.slug.toLowerCase()}` };
  }
  const root = segments[0] as string;
  // A locale segment other than the listing's ("/fr-ca/collections/…") still names a listing page.
  const after = LOCALE.test(root) && segments.length > 1 ? (segments[1] as string) : root;
  if (LISTING_ROOTS.has(after)) return { kind: 'listing' };
  if (segments.length === 1 && root === 'shop') return { kind: 'listing' };
  return { kind: 'other' };
}

/** The gone signal of one failed read (see the header). */
export function goneSignal(result: FailedReadSeen, seen: ReadSeen): GoneSignal {
  const from = URL.parse(seen.url);
  if (from === null) return NO_GONE_SIGNAL;
  const finalUrl = seen.page?.finalUrl ?? null;
  const to = finalUrl === null ? null : URL.parse(finalUrl);

  // The page itself answered 404 or 410 (the ladder's `fetch` is its page fetch's outcome).
  if (result.reason === 'fetch_failed' && result.fetch?.kind === 'not_found') {
    if (to !== null && !sameSite(from.hostname, to.hostname)) return NO_GONE_SIGNAL;
    return {
      kind: 'gone',
      reason: 'not_found',
      finalUrl,
      platformNotFound: seen.platformNotFound,
    };
  }

  // A redirect of the product URL, on the same site, to a page that answered.
  if (seen.page === null || seen.page.outcome.kind !== 'ok' || to === null) return NO_GONE_SIGNAL;
  if (!sameSite(from.hostname, to.hostname)) return NO_GONE_SIGNAL;
  const fromSegments = segmentsOf(from.pathname);
  if (fromSegments.join('/') === segmentsOf(to.pathname).join('/')) return NO_GONE_SIGNAL;
  const prefixes = new Set<string>();
  const store = seen.marketPrefix.replace(/^\//, '').toLowerCase();
  if (LOCALE.test(store)) prefixes.add(store);
  const own = localeOf(fromSegments);
  if (own !== null) prefixes.add(own);
  const was = pageKind(from, prefixes);
  // Only a product URL can go: a listing URL that was a home or listing page never read a price.
  if (was.kind === 'home' || was.kind === 'listing') return NO_GONE_SIGNAL;
  const now = pageKind(to, prefixes);
  if (now.kind === 'home' || now.kind === 'listing') {
    return {
      kind: 'gone',
      reason: now.kind === 'home' ? 'redirected_home' : 'redirected_listing',
      finalUrl,
      platformNotFound: seen.platformNotFound,
    };
  }
  if (now.kind === 'product' && was.kind === 'product' && now.key !== was.key) {
    return { kind: 'moved', to: `${to.origin}${to.pathname}` };
  }
  return NO_GONE_SIGNAL;
}
