// The page a listing is counted under. Row ids are of one search's database, so they cannot say that
// two trials showed one page; the link can. The engine's own key for a link without a SKU
// (`listingKey`, which is also the link it stores) drops utm_*, fbclid, gclid, ref, ref_, tag and
// the fragment, and sorts the parameters. It keeps what a search result or a shop's own search and
// collections add, so those are folded here. Every other parameter stays: `variant` is another item.
import { listingKey } from '@agentic-dasher/core';

/** Google's result id, and Shopify's search and recommendation positions. */
const ADDED = new Set(['srsltid', '_pos', '_sid', '_psq', '_ss', '_v']);
/** A Shopify product under a collection, after its market prefix if any (`/en-ca`). */
const IN_COLLECTION = /^((?:\/[a-z]{2}(?:-[a-z]{2})?)?)\/collections\/[^/]+(\/products\/[^/]+)$/i;

/** One text for every form of a page's link that this knows; the text itself when it is no link. */
export function pageKey(link: string): string {
  const clean = listingKey({ url: link, sku: null })?.replace(/^url:/, '');
  const url = clean === undefined ? null : URL.parse(clean);
  if (url === null) return link;
  const query = url.search
    .slice(1)
    .split('&')
    .filter((part) => part !== '' && !ADDED.has((part.split('=')[0] ?? '').toLowerCase()))
    .join('&');
  const path = url.pathname.replace(/\/$/, '').replace(IN_COLLECTION, '$1$2');
  return `${url.protocol}//${url.host.replace(/^www\./, '')}${path}${query === '' ? '' : `?${query}`}`;
}
