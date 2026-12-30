// URL comparison for variant coupling (S§5.2). URLs from the page are only parsed and compared:
// nothing here fetches or follows one (S§2.7). Parsing and keying a URL charges the read's budget
// (work.ts) for its length.
import { spend } from './work.ts';

/**
 * Query parameters that name a variant on the platforms we read (Shopify `variant`, `id`, `sku`…),
 * lower case: the only ones the URL rule of variant coupling reads.
 */
export const VARIANT_PARAMS: ReadonlySet<string> = new Set([
  'variant',
  'variant_id',
  'variantid',
  'id',
  'sku',
  'skuid',
  'sku_id',
  'pid',
]);

export function parseUrl(raw: string, base: string): URL | null {
  if (typeof raw !== 'string' || raw.length > 4096) return null;
  spend(50 + (raw.length >> 1));
  try {
    const url = base === '' ? new URL(raw.trim()) : new URL(raw.trim(), base);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

function hostKey(url: URL): string {
  const h = url.hostname.toLowerCase();
  return h.startsWith('www.') ? h.slice(4) : h;
}

function pathKey(url: URL): string {
  const p = url.pathname;
  let end = p.length;
  while (end > 0 && p[end - 1] === '/') end -= 1;
  return end === 0 ? '/' : p.slice(0, end);
}

/** Same storefront page: host (without www.) and path (without a trailing slash). Query ignored. */
export function samePage(a: URL, b: string | URL): boolean {
  const other = typeof b === 'string' ? parseUrl(b, '') : b;
  return other !== null && hostKey(a) === hostKey(other) && pathKey(a) === pathKey(other);
}

/** A comparable form of a URL: host, path and sorted query, no fragment. */
export function urlKey(url: URL): string {
  spend(url.href.length);
  const params = [...url.searchParams].map(([k, v]) => `${k}=${v}`).sort();
  return `${hostKey(url)}${pathKey(url)}?${params.join('&')}`;
}

/** The values of the variant-naming parameters of a URL ("?variant=42" → ["42"]). */
export function variantHints(url: URL | null): string[] {
  if (url === null) return [];
  const out = new Set<string>();
  for (const [k, v] of url.searchParams) {
    const value = v.trim();
    if (VARIANT_PARAMS.has(k.toLowerCase()) && value !== '') out.add(value);
  }
  return [...out];
}

/**
 * True when the URL itself asks for a variant, so no variant may be taken by default (S§5.2: the
 * cheapest is only for a URL and a selector that name none): a variant-naming parameter
 * (`VARIANT_PARAMS`), WooCommerce's `variation_id` or `attribute_<name>`, or a parameter named like
 * one of the product's options (`?color=Red` beside a `Color` option), whatever its value. Such a
 * URL either selects its variant by a reader's own URL rule or ends `variant_not_found`.
 */
export function urlNamesVariant(url: URL | null, optionNames: readonly string[]): boolean {
  if (url === null) return false;
  if (variantHints(url).length > 0) return true;
  const options = new Set(optionNames.map((n) => n.trim().toLowerCase()));
  for (const [k, v] of url.searchParams) {
    if (v.trim() === '') continue;
    const name = k.trim().toLowerCase();
    if (name === 'variation_id' || (name.startsWith('attribute_') && name.length > 10)) return true;
    if (options.has(name)) return true;
  }
  return false;
}

/** True when `unit` is the same page as `target` and every query parameter of `unit` is in `target`. */
export function within(unit: URL, target: URL): boolean {
  return withinPage(target)(unit);
}

/** `within` for one target and many units: the target's parameters are read once. */
export function withinPage(target: URL): (unit: URL) => boolean {
  const asked = new Map<string, Set<string>>();
  for (const [k, v] of target.searchParams) {
    const values = asked.get(k);
    if (values === undefined) asked.set(k, new Set([v]));
    else values.add(v);
  }
  return (unit) => {
    if (!samePage(unit, target)) return false;
    for (const [k, v] of unit.searchParams) if (asked.get(k)?.has(v) !== true) return false;
    return true;
  };
}
