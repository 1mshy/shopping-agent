// Is the product page gone? (S§5.8 "Gone listings"; the owner's ruling of 2026-11-29: "If the
// product page is gone, blacklist that URL and try to find it elsewhere. It could even be the same
// site just changed the url to it."; the rule tightened on 2026-12-01.) Decided from what one check
// already has, without another request: the ladder's failed result, the page fetch of the listing's
// own URL (its outcome and the URL the response came from after redirects) and what the platform's
// own product endpoint of the listing (Shopify's `/products/<handle>.js` or `.json`) answered in
// the same check.
//
// Conservative on purpose: a false "gone" blocks a working listing, and the fetcher passes on only
// the final URL of a redirect (a temporary 302 looks like a permanent 301). Only a failed read is
// judged (an observation is the page there), and only these are gone reads:
// - `not_found`: the page fetch of the listing's URL ended `not_found` (HTTP 404 or 410) at the
//   listing's own page (the same page but for a trailing slash, case, http/https, `www.`, a
//   tracking parameter or a session in the path). A 404 after a redirect to any other page (another
//   market, a login page, a renamed product, another query, another site) is a `weak` signal;
// - `redirected_home` / `redirected_listing`: the product URL was redirected, on the same site, to
//   the store's home page, or to a collection, category or search page, AND the platform's own
//   product endpoint of the listing answered 404 or 410 in the same check, at the endpoint asked
//   (not after a redirect to another market's), AND that endpoint is known to answer for products
//   that exist on this store (`endpointProven`, check.ts: fresh dated proof). sail.ca with such
//   proof: the `.js` 404 and `/en-ca/products/…` → `/en-ca/collections/…`. Without
//   both, the redirect is a `weak` signal: logged, never counted (a sold-out product 302'd to its
//   collection, a maintenance or bot redirect home; a store that is not Shopify, or a headless
//   Shopify store, answers the `.js` probe 404 for every product). The endpoint's 404 alone is
//   never a gone read either.
// A redirect to another product page of the same store is `moved`: a replacement candidate, never
// a gone read. The page `answered` when it was fetched at its own URL (no price, several prices:
// still a product page) or the product endpoint answered for it: that starts the count again.
// An endpoint that answered with another product did not answer for this one: it counts as its 404
// (check.ts, own.ts). On a listing confirmed gone, one that stated no product (an HTML page, `{}`)
// counts as not asked.
// Everything else is no signal: a wall, a rate limit, a network error or timeout, a 5xx, a robots
// or budget refusal, a redirect to another site or to a page of no known kind.
import { isTrackingParameter } from '@agentic-dasher/core';
import type { FetchOutcome, GoneReason } from '@agentic-dasher/shared';
import { parseShopifyProductUrl, parseWooProductUrl } from '@agentic-dasher/sources';

/** The ladder's page fetch of the listing's own URL, as the check's reader context saw it. */
export interface PageFetchSeen {
  readonly outcome: FetchOutcome;
  /** The URL the response came from, after redirects; null when no response was read. */
  readonly finalUrl: string | null;
}

/**
 * What the platform's own product endpoint of the listing answered in this check (`productEndpointOf`):
 * `ok` (it answered for the product), `not_found` (404 or 410), null (not asked, or anything else).
 */
export type ProductEndpointSeen = 'ok' | 'not_found' | null;

export interface ReadSeen {
  /** The listing's URL (`listing.url_canonical`), the one the ladder fetched. */
  readonly url: string;
  /** The store's market prefix ("/en-ca"), or "". */
  readonly marketPrefix: string;
  /** Null when the ladder made no page fetch (an endpoint reader's refusal was final). */
  readonly page: PageFetchSeen | null;
  readonly productEndpoint: ProductEndpointSeen;
  /**
   * Positive evidence that this store's product endpoint answers for products that exist: only
   * then is its 404 evidence that this product is gone (check.ts `endpointProven`).
   */
  readonly endpointProven: boolean;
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
      /** The product endpoint answered 404 or 410 in this check. */
      readonly endpointNotFound: boolean;
    }
  | {
      /**
       * A redirect to the home or a listing page the product endpoint did not corroborate, or a
       * 404 at another page than the listing's own.
       */
      readonly kind: 'weak';
      readonly reason: GoneReason;
      readonly finalUrl: string;
    }
  | {
      readonly kind: 'moved';
      /** The other product page of the same store, without its query (a stale `?variant=`). */
      readonly to: string;
    }
  | { readonly kind: 'answered' }
  | { readonly kind: 'none' };

export const NO_GONE_SIGNAL: GoneSignal = { kind: 'none' };
/** A read whose product page or endpoint answered for the listing (it is there). */
export const PAGE_ANSWERED: GoneSignal = { kind: 'answered' };

/** A listing's page URL: its canonical URL without the `#variant=` key a followed variant adds. */
export function pageUrlOf(urlCanonical: string): string {
  const url = URL.parse(urlCanonical);
  if (url === null || !url.hash.startsWith('#variant=')) return urlCanonical;
  url.hash = '';
  return url.href;
}

/** Host names equal but for a leading `www.` (the same site). */
export function sameSite(a: string, b: string): boolean {
  const bare = (h: string) => h.toLowerCase().replace(/^www\./, '');
  return bare(a) === bare(b);
}

/**
 * Whether `requestUrl` is the platform's own product endpoint of the listing: Shopify's
 * `/products/<handle>.js` or `.json` of the listing's handle, on its site (any market prefix). A
 * WooCommerce or Magento listing has none: their APIs answer a missing product with an empty list,
 * and a 404 there means the API is not served, which says nothing of the product.
 */
export function productEndpointOf(listingUrl: string, requestUrl: string): boolean {
  const listing = parseShopifyProductUrl(listingUrl);
  const request = URL.parse(requestUrl);
  if (listing === null || request === null || !/\.(?:js|json)$/i.test(request.pathname)) {
    return false;
  }
  const endpoint = parseShopifyProductUrl(requestUrl);
  return (
    endpoint !== null &&
    sameSite(listing.host, endpoint.host) &&
    endpoint.handle.toLowerCase() === listing.handle.toLowerCase()
  );
}

/**
 * Whether a product endpoint's answer came from the endpoint asked: the same site, market prefix
 * and handle (Shopify Markets can redirect `/en-ca/products/x.js` to `/en-us/…`, whose 404 says
 * nothing of the en-ca product).
 */
export function sameEndpoint(asked: string, answered: string): boolean {
  const a = parseShopifyProductUrl(asked);
  const b = parseShopifyProductUrl(answered);
  return (
    a !== null &&
    b !== null &&
    sameSite(a.host, b.host) &&
    a.localePrefix === b.localePrefix &&
    a.handle.toLowerCase() === b.handle.toLowerCase()
  );
}

/** A URL's query without its tracking parameters, in a stable order. */
export function queryOf(url: URL): string {
  return [...url.searchParams]
    .filter(([name, value]) => !isTrackingParameter(name, value))
    .map(([name, value]) => `${name}=${value}`)
    .sort()
    .join('&');
}

const LOCALE = /^[a-z]{2}(?:-[a-z]{2})?$/;

/** Path segments, lower case, without empty ones (a trailing slash is the same page). */
export function segmentsOf(pathname: string): string[] {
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

/** The market segments set aside before a path is read: the store's, and the listing URL's own. */
function prefixesOf(marketPrefix: string, listing: readonly string[]): ReadonlySet<string> {
  const store = marketPrefix.replace(/^\//, '').toLowerCase();
  const own = localeOf(listing);
  return new Set([...(LOCALE.test(store) ? [store] : []), ...(own === null ? [] : [own])]);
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

/** A session kept in the path, as Java servlets do: `/search;jsessionid=1?q=x`. */
const PATH_SESSION = /;(?:\w*sess(?:ion)?_?id|sid)=[^/;]*/gi;

/** An address without the sessions in its path: to compare it or tell its kind of page, never kept. */
function withoutSession(url: URL): URL {
  const bare = new URL(url);
  bare.pathname = url.pathname.replace(PATH_SESSION, '');
  return bare;
}

const isShopPage = ({ kind }: PageKind) => kind === 'home' || kind === 'listing';

/**
 * What kind of page a listing's request ended at: `pageKind`, which also knows the home page or a
 * listing page by its address without a session. Another product is never told that way. Another path
 * parameter can name a product, so it is not set aside.
 */
function endKind(to: URL, prefixes: ReadonlySet<string>): PageKind {
  const kind = pageKind(to, prefixes);
  if (kind.kind !== 'other') return kind;
  const bare = pageKind(withoutSession(to), prefixes);
  return isShopPage(bare) ? bare : kind;
}

/**
 * Whether the request of a product page ended at a page that is no product's: the store's home
 * page, a collection, a category or a search, on the same site. What such a page prices is not the
 * listing's product (S§5.8 "Another product at the listing's address"). Narrower than `pageKind`,
 * because here it refuses a read that has a price: a home or `/shop` address with a query of its own
 * (`/?p=12`, `/?product=x`) can be a product's, and so can a path below a collection or a category
 * (`/collections/home/x`, `/category/shoes/x`, `/category/x.html`): some shops keep their product
 * pages there. A search is one at any depth. A listing whose own URL is such a page is never judged.
 * A session in the path of either address is set aside.
 */
export function endedAtListingPage(
  listingUrl: string,
  marketPrefix: string,
  finalUrl: string,
): boolean {
  const listed = URL.parse(listingUrl);
  const to = URL.parse(finalUrl);
  if (listed === null || to === null || !sameSite(listed.hostname, to.hostname)) return false;
  const from = withoutSession(listed);
  const prefixes = prefixesOf(marketPrefix, segmentsOf(from.pathname));
  const was = pageKind(from, prefixes);
  if (isShopPage(was)) return false;
  const now = endKind(to, prefixes);
  if (now.kind === 'home') return queryOf(to) === '';
  if (now.kind !== 'listing') return false;
  const segments = segmentsOf(withoutSession(to).pathname);
  const at = segments.findIndex((s) => s === 'shop' || LISTING_ROOTS.has(s));
  const root = segments[at] as string;
  if (root === 'shop') return queryOf(to) === '';
  if (root === 'search' || root === 'catalogsearch') return true;
  const below = segments.slice(at + 1);
  return below.length <= 1 && !/\.html?$/.test(below[0] ?? '');
}

/**
 * The gone signal of one failed read of the ladder (see the header). Whether the request ended at the
 * listing's own page is told without the sessions in either path: a shop that puts a new one in every
 * address sends the listing on to its own page each time.
 */
export function goneSignal(result: FailedReadSeen, seen: ReadSeen): GoneSignal {
  const listed = URL.parse(seen.url);
  if (listed === null) return NO_GONE_SIGNAL;
  const from = withoutSession(listed);
  // The platform answered for the product: it is there, whatever the page did.
  if (seen.productEndpoint === 'ok') return PAGE_ANSWERED;
  const finalUrl = seen.page?.finalUrl ?? null;
  const to = finalUrl === null ? null : URL.parse(finalUrl);
  const end = to === null ? null : withoutSession(to);
  const endpointNotFound = seen.productEndpoint === 'not_found';

  // The page answered 404 or 410 (the ladder's `fetch` is its page fetch's outcome): a gone read
  // at the listing's own page only (with no final URL, the fetch of the listing's URL itself).
  if (result.reason === 'fetch_failed' && result.fetch?.kind === 'not_found') {
    const ownPage =
      end === null ||
      (sameSite(from.hostname, end.hostname) &&
        segmentsOf(from.pathname).join('/') === segmentsOf(end.pathname).join('/') &&
        queryOf(from) === queryOf(end));
    if (!ownPage && finalUrl !== null) return { kind: 'weak', reason: 'not_found', finalUrl };
    return { kind: 'gone', reason: 'not_found', finalUrl, endpointNotFound };
  }

  // A page that answered, on the same site: at the product URL itself, or after a redirect.
  if (seen.page?.outcome.kind !== 'ok' || to === null || end === null || finalUrl === null) {
    return NO_GONE_SIGNAL;
  }
  if (!sameSite(from.hostname, to.hostname)) return NO_GONE_SIGNAL;
  const fromSegments = segmentsOf(from.pathname);
  if (fromSegments.join('/') === segmentsOf(end.pathname).join('/')) return PAGE_ANSWERED;
  const prefixes = prefixesOf(seen.marketPrefix, fromSegments);
  const was = pageKind(from, prefixes);
  // Only a product URL can go: a listing URL that was a home or listing page never read a price.
  if (isShopPage(was)) return NO_GONE_SIGNAL;
  const now = endKind(to, prefixes);
  // The same product under another market or collection path: the page answered.
  const same = (page: PageKind) =>
    was.kind === 'product' && page.kind === 'product' && page.key === was.key;
  if (same(now) || same(pageKind(end, prefixes))) return PAGE_ANSWERED;
  if (now.kind === 'home' || now.kind === 'listing') {
    const reason = now.kind === 'home' ? 'redirected_home' : 'redirected_listing';
    return endpointNotFound && seen.endpointProven
      ? { kind: 'gone', reason, finalUrl, endpointNotFound }
      : { kind: 'weak', reason, finalUrl };
  }
  if (now.kind === 'product' && was.kind === 'product') {
    return { kind: 'moved', to: `${to.origin}${to.pathname}` };
  }
  return NO_GONE_SIGNAL;
}
