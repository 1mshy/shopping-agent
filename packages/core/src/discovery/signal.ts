// Whether a search hit's URL looks like one product's page (S§5.3 "product-shaped paths"; ported
// from the predecessor's web_discovery.product_signal, corpus area `candidate-filter`). Only the
// path is read, never the page, the title or the snippet.
import { prepare, type Token, tokenise } from '../matching/text.ts';

/**
 * Why a URL looks like one product's page: `path` a product segment before the last one; `sku` a
 * run of five or more digits in the path (an item number), unless the path names something the
 * query does not; `slug` a last segment of three or more words that names the product asked for.
 */
export type ProductSignal = 'path' | 'sku' | 'slug';

/** Segments naming one product on most storefronts: /products/<handle> (Shopify), /p/<id>,
 * /dp/<asin>, /ip/<id> (Walmart), /pdp/ (Canadian Tire), /item/, /itm/ (eBay), /sku/, /produit/. */
const PRODUCT_SEGMENTS: ReadonlySet<string> = new Set([
  'p',
  'pd',
  'pdp',
  'product',
  'products',
  'produit',
  'produits',
  'prod',
  'item',
  'items',
  'itm',
  'dp',
  'ip',
  'sku',
]);

/** Segments that mark a listing, search, brand, editorial, support or account page. */
const LISTING_SEGMENTS: ReadonlySet<string> = new Set([
  'search',
  's',
  'searchresults',
  'search-results',
  'collections',
  'collection',
  'category',
  'categories',
  'c',
  'cat',
  'brand',
  'brands',
  'all-brands',
  'brand-pages',
  'stores',
  'store-locator',
  'blog',
  'blogs',
  'news',
  'compare',
  'reviews',
  'review',
  'support',
  'manuals',
  'manual',
  'download',
  'downloads',
  'forum',
  'forums',
  'questions',
  'help',
  'cart',
  'account',
  'login',
  'wishlist',
  'deals',
  'flyer',
  'shop-all',
  'tag',
  'tags',
]);

/** Words that make a last segment an article about the product, not its sale page. */
const EDITORIAL_WORDS: ReadonlySet<string> = new Set([
  'review',
  'reviews',
  'vs',
  'versus',
  'unboxing',
  'guide',
  'comparison',
  'compared',
  'alternatives',
  'tested',
]);
/** An editorial phrase written with a hyphen of its own. */
const EDITORIAL_PHRASE = /(?:^|-)hands-on(?:-|$)/;

/** /2024/01/31/…: a dated path is a blog post or a news story. */
const DATED_PATH = /\/(?:19|20)\d\d\/\d{1,2}\//;

/** Files a search engine indexes that are never a product page. */
const NOT_PAGES = /\.(?:pdf|jpe?g|png|webp|gif|zip|docx?|xlsx?|txt|xml)$/;

/** A run of digits long enough to be an item number rather than a year. */
const ITEM_NUMBER = /\d{5,}/;

/** Words that say nothing about which product a page is ("kit", "printer", "the"). */
const NOISE: ReadonlySet<string> = new Set([
  'the',
  'a',
  'an',
  'for',
  'with',
  'and',
  'or',
  'of',
  'in',
  'to',
  'new',
  'genuine',
  'official',
  'original',
  'authentic',
  'brand',
  'free',
  'shipping',
  'sale',
  'deal',
  'pack',
  'set',
  'kit',
  'bundle',
  'combo',
  'version',
  'edition',
  'series',
  'model',
  'printer',
  '3d',
  'filament',
  'spool',
  'roll',
]);

interface QueryWords {
  /** Every telling token of the query. */
  readonly words: ReadonlySet<string>;
  /** Its model codes (letters and digits together: p1s, dcd793d1). */
  readonly codes: ReadonlySet<string>;
}

function telling(tokens: readonly Token[]): Token[] {
  return tokens.filter((t) => !NOISE.has(t.key));
}

function queryWords(query: string): QueryWords {
  const tokens = telling(tokenise(prepare(query)));
  return {
    words: new Set(tokens.map((t) => t.key)),
    codes: new Set(tokens.filter((t) => t.kind === 'code').map((t) => t.key)),
  };
}

/** The tokens of path text, its punctuation read as spaces. */
function pathTokens(text: string): Set<string> {
  const spaced = text.replace(/[^a-z0-9äöüß.]+/g, ' ');
  return new Set(telling(tokenise(prepare(spaced))).map((t) => t.key));
}

/** The segment without its file extension ("0548723p.html" → "0548723p"). */
function stem(segment: string): string {
  const dot = segment.lastIndexOf('.');
  return dot > 0 ? segment.slice(0, dot) : segment;
}

function decoded(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** The descriptive words of a segment: its letter-bearing runs, numbers left out. */
function descriptive(segment: string): string[] {
  return stem(segment)
    .split(/[^a-z0-9äöüß]+/)
    .filter((w) => w !== '' && !/^\d+$/.test(w));
}

/**
 * A path with an item number whose end is a name sharing nothing with the query: the number is
 * that other thing's id (/funeral-homes/qc/montreal/paperman-sons-41287 for a filament query). A
 * bare /0548723p.html or /laptops/12345678 names nothing, so it stays.
 */
function namesSomethingElse(segments: readonly string[], query: QueryWords): boolean {
  const last = segments.at(-1) ?? '';
  let words = descriptive(last);
  if (words.length < 2 && segments.length > 1)
    words = [...words, ...descriptive(segments.at(-2) ?? '')];
  if (words.length < 2) return false;
  const named = pathTokens(segments.map(stem).join(' '));
  for (const w of query.words) if (named.has(w)) return false;
  return true;
}

/** A descriptive last segment that names the product: one of its model codes, or two of its words. */
function slugNames(last: string, query: QueryWords): boolean {
  const words = stem(last)
    .split(/[-_]+/)
    .filter((w) => w !== '');
  if (words.length < 3) return false;
  const named = pathTokens(words.join(' '));
  for (const code of query.codes) if (named.has(code)) return true;
  let shared = 0;
  for (const w of query.words) if (named.has(w)) shared++;
  return shared >= 2;
}

/**
 * Why a URL looks like one product's page, or null when it looks like anything else: a home,
 * category, search, brand, review, article, support page or file. Only http(s) URLs are read. The
 * query is what was searched for; without one a slug never counts and an item number is never
 * doubted.
 */
export function productSignal(url: string, query = ''): ProductSignal | null {
  const parsed = typeof url === 'string' ? URL.parse(url) : null;
  if (parsed === null || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return null;
  const segments = parsed.pathname
    .split('/')
    .filter((s) => s !== '')
    .map((s) => decoded(s).toLowerCase());
  const last = segments.at(-1);
  if (last === undefined || LISTING_SEGMENTS.has(last)) return null;
  const path = `/${segments.join('/')}${parsed.pathname.endsWith('/') ? '/' : ''}`;
  if (NOT_PAGES.test(last)) return null;
  const lastWords = stem(last).replace(/_/g, '-');
  if (
    lastWords.split('-').some((w) => EDITORIAL_WORDS.has(w)) ||
    EDITORIAL_PHRASE.test(lastWords) ||
    DATED_PATH.test(path)
  ) {
    return null;
  }
  if (segments.slice(0, -1).some((s) => PRODUCT_SEGMENTS.has(s))) return 'path';
  if (segments.some((s) => LISTING_SEGMENTS.has(s))) return null;
  const text = typeof query === 'string' ? query : '';
  const wanted = text.trim() === '' ? null : queryWords(text);
  if (ITEM_NUMBER.test(path)) {
    return wanted !== null && namesSomethingElse(segments, wanted) ? null : 'sku';
  }
  return wanted !== null && slugNames(last, wanted) ? 'slug' : null;
}
