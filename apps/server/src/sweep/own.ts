// Whose answer is this? (S§5.8 "Another product at the listing's address"; the orchestrator's rule
// of 2026-12-24; the owner's yes of 2026-12-25.) A shop's product endpoint, or the page its product address
// leads to, can state another product than the listing's: the handle was given to another one, or the
// address was redirected. Its price is not the listing's, and it does not bring a gone listing back.
//
// One principle: only the platform's own product id can refuse. A SKU, a barcode or a title changes
// for reasons that have nothing to do with which product it is (a template that states a related
// item's SKU, a translation, a price in the title), so they can accept and never refuse.
//
// The id that refuses is the product's: Shopify's product id, a WooCommerce product's post id (the
// parent's, for a variation), a Magento product's entity id (the configurable one's, for a variant).
// The endpoint readers state it (`StatedProduct`). A variant's id accepts and does not refuse by
// itself: a shop that deletes a variant and makes it again gives the same product a new one, and a
// page that names only a variant does not say which product it is. No page states a product id, so a
// page is refused only by where the request ended: at no product's page (`endedAtListingPage`,
// gone.ts), or at one the endpoint calls another product's, in the same check or by its last word of
// that page in an earlier one (`elsewhereAfter`, `strangerAt`; P2-S31). A shop that leads the address
// to another product and whose endpoint is silent now and then would else have that product's price
// stored as the listing's. A product made again at a new address has a new id too, so that word is kept
// only where nothing leaves a doubt: both sides state a SKU and the two differ (`skusTellApart`), and
// the titles are not one, nor mostly the same words (`mayBeRenamed`). And it is kept for a week in
// which the shop shows nothing else (`ELSEWHERE_HOLD_MS`): a shop that leads there for good may have
// made the product again under another name.
//
// A shop that makes a product again gives it a new product id, so at the listing's own address its
// SKU accepts, and so does any title the listing has had. The price of that: another product put
// there under the same title is taken for the listing's, as it was before the rule. Each time a title
// alone decides, the check logs it (`product_id_by_title`).
//
// `listing.platform_product_id` (migration 0018) holds the listing's. It is written only from an
// answer at the listing's own address that is known to be the listing's (`productIdToKeep`), so a
// listing whose first answer came from another address has none, as has every row written before the
// migration until such an answer. While it is null nothing is judged: the read is taken as it was
// before the rule.
import { MAX_OTHER_PRODUCT_PAGES, OtherProductPage } from '@agentic-dasher/shared';
import { parseShopifyProductUrl, type StatedProduct } from '@agentic-dasher/sources';
import { pageUrlOf, sameSite } from './gone.ts';
import { type ListingRow, selectorOf, variantsSeenOf } from './rows.ts';

/**
 * `unknown`: one side states no product id, so nothing is judged. An own product is known `by` its
 * product id, a variant's id, its SKU or a title it has had, the first of them that agrees.
 */
export type Whose =
  | { readonly whose: 'own'; readonly by: 'product' | 'variant' | 'sku' | 'title' }
  | { readonly whose: 'other' }
  | { readonly whose: 'unknown' };

type Known = Pick<
  ListingRow,
  | 'platformProductId'
  | 'urlCanonical'
  | 'externalId'
  | 'sku'
  | 'title'
  | 'variant'
  | 'variantPin'
  | 'variantsSeen'
>;

const plain = (text: string | null | undefined): string =>
  (text ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');

/**
 * A title as it is compared: without case, accents, spacing, quotes, dashes, commas and full stops,
 * which a shop changes without changing the product ("Widget 500 ml", "Widget 500ml"). Every other
 * sign stays, since it can tell two products apart ("S24+", "S24"), and so does a number's decimal
 * mark ("1.5 L", "15 L"). Cut where a stored title is (rows.ts `statedBy`).
 */
export function titleKey(title: string | null | undefined): string {
  return (title ?? '')
    .trim()
    .slice(0, 500)
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/(\d)[.,](?=\d)/g, '$1\u0000')
    .replace(/[\s.,、。'"`‘’‚‛“”„‟′«»‹›\p{Pd}−]/gu, '')
    .replaceAll('\u0000', '.');
}

/**
 * Whether the listing has had this title: the one it holds, or one of `titles`, those the sweep's
 * stored reads of it gave (rows.ts `titlesOf`). No title is none it has had.
 */
export function hasHadTitle(
  listing: Pick<ListingRow, 'title'>,
  title: string | null | undefined,
  titles: () => readonly string[],
): boolean {
  const key = titleKey(title);
  return key !== '' && [listing.title, ...titles()].some((t) => titleKey(t) === key);
}

/** The variant ids the listing knows: the one it adopted, its pin's, its URL's, the last read's. */
function variantIdsOf(listing: Known): Set<string> {
  const ids = [
    listing.externalId,
    selectorOf(listing)?.variantId,
    parseShopifyProductUrl(listing.urlCanonical)?.urlVariant,
    ...(variantsSeenOf(listing)?.seen ?? []).map((v) => v.selector.variantId),
  ];
  return new Set(ids.map((id) => id?.trim() ?? '').filter((id) => id !== ''));
}

/** Two addresses of one product page: the same Shopify handle on the site, else the same path. */
export function sameProductPage(a: string, b: string): boolean {
  const x = URL.parse(pageUrlOf(a));
  const y = URL.parse(pageUrlOf(b));
  if (x === null || y === null || !sameSite(x.hostname, y.hostname)) return false;
  const p = parseShopifyProductUrl(a);
  const q = parseShopifyProductUrl(b);
  if (p !== null && q !== null) return p.handle.toLowerCase() === q.handle.toLowerCase();
  const path = (url: URL) => url.pathname.toLowerCase().replace(/\/+$/, '');
  return path(x) === path(y);
}

/** What the listing's SKU and the answer's say of each other; `missing`: one side states none. */
export function skusOf(listing: Known, stated: StatedProduct): 'agree' | 'differ' | 'missing' {
  const sku = plain(listing.sku);
  const theirs = stated.skus.map(plain).filter((s) => s !== '');
  if (sku === '' || theirs.length === 0) return 'missing';
  return theirs.includes(sku) ? 'agree' : 'differ';
}

/**
 * Whether a product endpoint's answer is the listing's own product (see the header). `titles` gives
 * the titles the sweep's stored reads of it gave (rows.ts `titlesOf`): ask before the read is stored,
 * for that puts the answer's own title among them.
 */
export function whoseAnswer(
  listing: Known,
  stated: StatedProduct,
  titles: () => readonly string[],
): Whose {
  const known = listing.platformProductId;
  if (known === null || stated.id === null) return { whose: 'unknown' };
  if (stated.id === known) return { whose: 'own', by: 'product' };
  const variants = variantIdsOf(listing);
  if (stated.variantIds.some((id) => variants.has(id))) return { whose: 'own', by: 'variant' };
  if (!sameProductPage(listing.urlCanonical, stated.url)) return { whose: 'other' };
  if (skusOf(listing, stated) === 'agree') return { whose: 'own', by: 'sku' };
  return hasHadTitle(listing, stated.title, titles)
    ? { whose: 'own', by: 'title' }
    : { whose: 'other' };
}

/** Whether a title is the adopted one, or that without what follows it: "Widget | The Shop". */
function isAdoptedTitle(adopted: string, stated: string | null): boolean {
  const title = titleKey(stated);
  if (title === '') return false;
  const ends = [...adopted.matchAll(/ ?[|·•:–—-]/g)].map((m) => m.index);
  return [adopted.length, ...ends].some((end) => titleKey(adopted.slice(0, end)) === title);
}

/**
 * Whether the SKUs say that the product answered with is another one: the listing has one, each variant
 * of the answer states one, and none is the listing's. In doubt they do not, for then the page is read
 * as before: they are compared as loosely as titles are (case, spaces and dashes aside), and one
 * variant without a SKU may be the listing's.
 */
function skusTellApart(listing: Pick<ListingRow, 'sku'>, stated: StatedProduct): boolean {
  const sku = titleKey(listing.sku);
  const theirs = stated.skus.map(titleKey).filter((s) => s !== '');
  if (sku === '' || theirs.length === 0 || theirs.length < stated.variantIds.length) return false;
  return !theirs.includes(sku);
}

/** Scripts written without spaces between the words. */
const UNSPACED =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/** The words and the numbers of a title, each once; of a run without spaces, each two signs in a row. */
function wordsOf(title: string | null): ReadonlySet<string> {
  const words = (title ?? '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[\u0300-\u036f]/g, '')
    .match(/\d+(?:[.,]\d+)*|[\p{L}\p{M}]+/gu);
  return new Set(
    (words ?? []).flatMap((word) => {
      const signs = [...word];
      if (signs.length < 3 || !UNSPACED.test(word)) return [word];
      return signs.slice(1).map((sign, i) => `${signs[i]}${sign}`);
    }),
  );
}

/**
 * Whether two titles share more than half the words of the shorter one: then the second may be the
 * first, edited ("Widget 500 ml", "New Widget 500 ml (2027)"). Another size or colour, a part or a
 * case for it pass as well, and a title without a word. That is the side to err on: in doubt a page is
 * read as before.
 */
function mayBeRenamed(adopted: string, stated: string | null): boolean {
  const [a, b] = [wordsOf(adopted), wordsOf(stated)];
  if (a.size === 0 || b.size === 0) return true;
  const shared = [...a].filter((word) => b.has(word)).length;
  return shared * 2 > Math.min(a.size, b.size);
}

/**
 * How long a page kept as another product's is refused while the endpoint is silent, if the shop does
 * not show the listing's own product in between.
 */
export const ELSEWHERE_HOLD_MS = 7 * 24 * 60 * 60_000;

/**
 * The pages known to be another product's (`ListingOtherProduct.elsewhere`) after what the endpoint
 * answered in one check, `own` and `other` as judged above; `listing.sku` is its own product's
 * (other-product.ts `ownSkuOf`). It speaks of the page it answered for and of no other: an own answer
 * at the listing's own address leaves the rest as they are. A page named again under a SKU or a title
 * that leaves a doubt is known no longer. An own answer under the id a person took for the listing's
 * leaves its page too: that is the same word of the shop's as before, and the page is another product's
 * again when the person takes theirs back.
 *
 * `shown`: this check, at `at`, had the listing's own product at its own address, by the endpoint or by
 * the page. The pages hold anew from then; to be named again starts nothing anew.
 */
export function elsewhereAfter(
  listing: Pick<ListingRow, 'urlCanonical' | 'platformProductId' | 'sku' | 'title'>,
  elsewhere: readonly OtherProductPage[],
  {
    own,
    other,
    shown,
    at,
  }: {
    readonly own: StatedProduct | null;
    readonly other: StatedProduct | null;
    readonly shown: boolean;
    readonly at: string;
  },
): readonly OtherProductPage[] {
  const pages = elsewhere.map((p) => (shown || p.since > at ? { ...p, since: at } : p));
  const answer = other ?? own;
  if (answer === null) return pages;
  const said = (page: OtherProductPage) => other === null && page.id === listing.platformProductId;
  const there = (page: OtherProductPage) => sameProductPage(page.url, answer.url);
  const rest = pages.filter((page) => said(page) || !there(page));
  if (other === null || sameProductPage(listing.urlCanonical, other.url)) return rest;
  if (!skusTellApart(listing, other)) return rest;
  if (isAdoptedTitle(listing.title, other.title) || mayBeRenamed(listing.title, other.title))
    return rest;
  const since = pages.find(there)?.since ?? at;
  const page = OtherProductPage.safeParse({ id: other.id, url: other.url, since });
  return page.success ? [page.data, ...rest].slice(0, MAX_OTHER_PRODUCT_PAGES) : rest;
}

/**
 * The page of `elsewhere` that a page request ended at, or null. None where the page shows the title
 * the listing adopted: a title can accept, and a shop that makes a product again gives it a new id,
 * often at a new address. Not a title a later read gave, which can be the other product's, read before
 * the endpoint named it. None where the page has held for its time. A product a person took for the
 * listing's (other-product.ts) is no other one.
 */
export function strangerAt(
  listing: Pick<ListingRow, 'platformProductId' | 'title'>,
  elsewhere: readonly OtherProductPage[],
  endedAt: string,
  title: string | null,
  at: string,
): OtherProductPage | null {
  if (isAdoptedTitle(listing.title, title)) return null;
  const holds = (page: OtherProductPage) =>
    Date.parse(at) - Date.parse(page.since) < ELSEWHERE_HOLD_MS;
  const strangers = elsewhere.filter((p) => p.id !== listing.platformProductId && holds(p));
  return strangers.find((page) => sameProductPage(page.url, endedAt)) ?? null;
}

/**
 * The product id to keep with a stored read, or null to leave the column as it is: only from an
 * answer at the listing's own address, and only when it is known to be the listing's. Once an id is
 * kept, that is an answer judged own (`judged`, from before the read was stored): a shop that made
 * the product again changed it. Before, it is the listing's first answer ever, or one that states the
 * title the listing adopted at its first read, not a later one's, and no variant id that contradicts
 * what it knows. A person's pasted link that leads elsewhere, and an endpoint that first answers with
 * a stranger after the page was read, give none: the wrong id kept would refuse the right product.
 */
export function productIdToKeep(
  listing: Known,
  stated: StatedProduct,
  judged: Whose,
  firstAnswer: boolean,
): string | null {
  const known = listing.platformProductId;
  if (stated.id === null || stated.id === known) return null;
  if (!sameProductPage(listing.urlCanonical, stated.url)) return null;
  if (known !== null) return judged.whose === 'own' ? stated.id : null;
  if (firstAnswer) return stated.id;
  const variants = variantIdsOf(listing);
  const contradicts =
    variants.size > 0 &&
    !stated.variantIds.some((id) => variants.has(id)) &&
    !variants.has(stated.id);
  return !contradicts && isAdoptedTitle(listing.title, stated.title) ? stated.id : null;
}
