// What every reader shares for the default variant (S§5.2 "Variant coupling", the owner's ruling
// of 2026-11-29: "a plain product URL means the plain product, the one with no addons and usually
// lowest price"): naming a variant so a later read selects exactly it, and taking the cheapest.
//
// The default, precisely: only when neither the selector nor the URL names a variant (the readers
// check that first), and only when every variant states one price, all in one currency, compared
// as exact integers. The cheapest wins; between equal prices, the store's own default variant when
// the store states one and it is among them, else the first in the store's order. Availability
// plays no part. A range, a variant with no price, prices in several currencies, or a cheapest
// variant with nothing to name it by give no default: the read stays `variant_not_found`.
import type { SeenVariant, VariantSelector } from './contract.ts';

const MAX_LABEL = 200;
const MAX_KEY = 600;

function clean(text: string | null | undefined, max: number): string | null {
  if (typeof text !== 'string') return null;
  const t = text.replace(/\s+/g, ' ').trim();
  if (t === '') return null;
  return t.length > max ? t.slice(0, max).trimEnd() : t;
}

/**
 * The selector as stable text: `id:<variant id>`, `sku:<sku>`, `code:<code>`, or `options:` and
 * the options sorted by name (`name=value` pairs, each part percent-encoded, joined by `&`).
 * Exactly one kind is written: the first the selector has, in that order. Null for an empty one.
 */
export function selectorKey(selector: VariantSelector): string | null {
  const id = clean(selector.variantId, 200);
  if (id !== null) return `id:${id}`;
  const sku = clean(selector.sku, 256);
  if (sku !== null) return `sku:${sku}`;
  const code = clean(selector.code, 256);
  if (code !== null) return `code:${code}`;
  const entries = Object.entries(selector.options ?? {})
    .filter(([name, value]) => name.trim() !== '' && value.trim() !== '')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (entries.length === 0) return null;
  const pairs = entries.map(
    ([name, value]) => `${encodeURIComponent(name.trim())}=${encodeURIComponent(value.trim())}`,
  );
  const key = `options:${pairs.join('&')}`;
  return key.length > MAX_KEY ? null : key;
}

/**
 * A variant as a read reports it: the selector that names it and how the store names it. Null when
 * the selector is empty. With no label, the selector's own value stands in for one.
 */
export function seenVariant(
  selector: VariantSelector,
  label: string | null | undefined,
): SeenVariant | null {
  const key = selectorKey(selector);
  if (key === null) return null;
  const text = clean(label, MAX_LABEL) ?? clean(key.slice(key.indexOf(':') + 1), MAX_LABEL) ?? key;
  return { key, label: text, selector };
}

export type CheapestChoice =
  | { readonly ok: true; readonly index: number }
  | { readonly ok: false; readonly detail: string };

/**
 * The cheapest of the variants (see the header). `amounts[i]` is variant i's price as an exact
 * integer in one unit common to all of them, or null when it has none that compares (no price, a
 * placeholder, a figure that does not read, another currency). `storeDefault` is the index of the
 * variant the store states as its own default, or null when it states none.
 */
export function cheapestVariant(
  amounts: readonly (bigint | null)[],
  storeDefault: number | null,
): CheapestChoice {
  if (amounts.length < 2) return { ok: false, detail: 'fewer than two variants' };
  const missing = amounts.findIndex((a) => a === null);
  if (missing >= 0) {
    return {
      ok: false,
      detail: `variant ${missing + 1} of ${amounts.length} has no price to compare, so the cheapest cannot be told`,
    };
  }
  let low: bigint | null = null;
  for (const a of amounts) if (a !== null && (low === null || a < low)) low = a;
  const tied = amounts.flatMap((a, i) => (a === low ? [i] : []));
  if (storeDefault !== null && tied.includes(storeDefault))
    return { ok: true, index: storeDefault };
  return { ok: true, index: tied[0] as number };
}
