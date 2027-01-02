// The page a listing is counted under. Row ids are of one search's database, so they cannot say that
// two trials showed one page; the link can. The engine's own key for a link without a SKU
// (`listingKey`, which is also the link it stores) drops a few tracking parameters and the fragment,
// and sorts the parameters. On top of it every parameter the product knows to track a visit goes
// (`isTrackingParameter`, the project's one list), and the forms of a path below, which are the
// eval's own. Every other parameter stays: `variant` is another item.
import { isTrackingParameter, listingKey } from '@agentic-dasher/core';

/**
 * Bumped when what `pageKey` folds changes, a name added to `isTrackingParameter` included: labels
 * are of units, and the units are named by this key. The report prints it.
 */
export const PAGE_KEY_VERSION = 3;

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
    .filter((part) => {
      const [name = '', value = ''] = part.split('=');
      return part !== '' && !isTrackingParameter(name, value);
    })
    .join('&');
  const path = url.pathname.replace(/\/$/, '').replace(IN_COLLECTION, '$1$2');
  return `${url.protocol}//${url.host.replace(/^www\./, '')}${path}${query === '' ? '' : `?${query}`}`;
}
