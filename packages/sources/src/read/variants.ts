// What every reader shares for the default variant (S§5.2 "Variant coupling", the owner's rulings
// of 2026-11-29: "a plain product URL means the plain product, the one with no addons and usually
// lowest price", and "in-stock variants win, unless a sold-out variant states an ETA for coming back
// in stock"): naming a variant so a later read selects exactly it, and taking the cheapest.
//
// The default, precisely: only when neither the selector nor the URL names a variant (the readers
// check that first). The candidates are the variants that are in stock and the sold-out ones that
// state a date of return after the read (a reader that sees no such date treats a sold-out variant
// as having none); unknown availability is not in stock. With no candidate at all, every variant
// competes (the orchestrator's reading of the ruling, open to the owner). Among those that compete,
// every one must state one price, all in one currency, compared as exact integers. The cheapest
// wins; between equal prices, an in-stock variant over one only due back, then the store's own
// default variant when the store states one and it is among them, else the first in the store's
// order. A range, a competing variant with no price, prices in
// several currencies, or a cheapest variant with nothing to name it by give no default: the read
// stays `variant_not_found`.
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
 * the selector is empty. With no label, the selector's own value stands in for one and the variant
 * is not `named`. The caller marks as not named a label that its siblings share (`distinctNames`).
 */
export function seenVariant(
  selector: VariantSelector,
  label: string | null | undefined,
): SeenVariant | null {
  const key = selectorKey(selector);
  if (key === null) return null;
  const own = clean(label, MAX_LABEL);
  const text = own ?? clean(key.slice(key.indexOf(':') + 1), MAX_LABEL) ?? key;
  return { key, label: text, named: own !== null, selector };
}

/**
 * The variants with `named` cleared on every label that more than one of `all` carries (case and
 * spacing ignored): such a name does not tell one variant from another. `all` are the labels of
 * every variant of the product, including those not listed.
 */
export function distinctNames<T extends SeenVariant | null>(
  variants: readonly T[],
  all: readonly (string | null)[],
): T[] {
  const count = new Map<string, number>();
  for (const label of all) {
    const k = clean(label, MAX_LABEL)?.toLowerCase();
    if (k !== undefined) count.set(k, (count.get(k) ?? 0) + 1);
  }
  return variants.map((v) =>
    v === null || !v.named || (count.get(v.label.toLowerCase()) ?? 0) <= 1
      ? v
      : ({ ...v, named: false } as T),
  );
}

export type CheapestChoice =
  | { readonly ok: true; readonly index: number }
  | { readonly ok: false; readonly detail: string };

/**
 * A variant's stock for the default: `in` stock, sold out with a stated date of return after the
 * read (`eta`), or neither (`no`: sold out with no date, or unknown).
 */
export type Readiness = 'in' | 'eta' | 'no';

/**
 * The cheapest of the variants (see the header). `amounts[i]` is variant i's price as an exact
 * integer in one unit common to all of them, or null when it has none that compares (no price, a
 * placeholder, a figure that does not read, another currency). `ready[i]` is variant i's stock;
 * while any variant is `in` or `eta`, only those compete. Between equal prices an `in` variant
 * beats an `eta` one, then `storeDefault` (the index of the variant the store states as its own
 * default, or null) wins, then the store's order.
 */
export function cheapestVariant(
  amounts: readonly (bigint | null)[],
  storeDefault: number | null,
  ready: readonly Readiness[] = [],
): CheapestChoice {
  if (amounts.length === 0) return { ok: false, detail: 'no variant to choose from' };
  const all = amounts.map((_, i) => i);
  const preferred = all.filter((i) => ready[i] === 'in' || ready[i] === 'eta');
  const pool = preferred.length > 0 ? preferred : all;
  const missing = pool.find((i) => amounts[i] === null || amounts[i] === undefined);
  if (missing !== undefined) {
    return {
      ok: false,
      detail: `variant ${missing + 1} of ${amounts.length} has no price to compare, so the cheapest cannot be told`,
    };
  }
  let low: bigint | null = null;
  for (const i of pool) {
    const a = amounts[i] as bigint;
    if (low === null || a < low) low = a;
  }
  const cheapest = pool.filter((i) => amounts[i] === low);
  const inStock = cheapest.filter((i) => ready[i] === 'in');
  const tied = inStock.length > 0 ? inStock : cheapest;
  if (storeDefault !== null && tied.includes(storeDefault)) {
    return { ok: true, index: storeDefault };
  }
  return { ok: true, index: tied[0] as number };
}
