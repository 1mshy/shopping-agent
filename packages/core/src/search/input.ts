// S§5.6 step 1: "Skipped for exact URLs and clear names" (S§5.4: "An exact URL or a clear product
// name takes a deterministic path with no planning call"). Watch intake already tells a link from
// a name (normaliseWatchInput); this adds only what makes a name clear. A wrongly skipped call
// loses what the person typed, which is worse than paying for the call, so a clear name is narrow:
// - a barcode alone (GTIN-8/12/13/14 whose check digit holds), or
// - at most 4 words, exactly one of them a model code (letters and digits mixed, written with a
//   hyphen or slash or at least 6 long: "WH-1000XM5", "DCD793D1", not "ps5", "usb3" or "32GB"),
//   and none a condition word ("used", "refurbished", "open box", "gebraucht", ...), a price or
//   comparison word or symbol ("under", "max", "cheap", "$", "CAD", a bare number) or a
//   connector ("or", "vs", "and", "with", "for", "without", ...).
// Anything else goes to the interpret call.
import { ISO_MINOR_UNITS } from '@agentic-dasher/shared';
import { compactKey } from '../matching/codes.ts';
import { normaliseGtin } from '../matching/gtin.ts';
import { type NormalisedInput, normaliseWatchInput } from '../watches/intake.ts';

export type SearchInputDecision =
  | {
      readonly ok: true;
      readonly path: 'deterministic';
      readonly input:
        | { readonly kind: 'url'; readonly url: string }
        | { readonly kind: 'gtin'; readonly name: string; readonly gtin: string }
        | { readonly kind: 'model_name'; readonly name: string; readonly code: string };
      /** As watch intake keys it (`url:` or `query:`). */
      readonly key: string;
    }
  | { readonly ok: true; readonly path: 'interpret'; readonly name: string; readonly key: string }
  | Extract<NormalisedInput, { readonly ok: false }>;

/** The most words a clear name has. */
const MAX_WORDS = 4;
/** A code without a hyphen or slash needs this many letters and digits. */
const MIN_PLAIN_CODE = 6;

/** Conditions (S§4.1 listing.condition) as people type them, in English, French, German, Spanish, Italian and Dutch. */
const CONDITION_WORDS = new Set([
  'used',
  'new',
  'brand-new',
  'refurbished',
  'refurb',
  'renewed',
  'reconditioned',
  'recertified',
  'pre-owned',
  'preowned',
  'second-hand',
  'secondhand',
  'openbox',
  'open-box',
  'like-new',
  'occasion',
  'neuf',
  'neuve',
  'reconditionné',
  'reconditionnée',
  'usagé',
  'usagée',
  'gebraucht',
  'neu',
  'generalüberholt',
  'usado',
  'usada',
  'nuevo',
  'nueva',
  'reacondicionado',
  'reacondicionada',
  'usato',
  'usata',
  'nuovo',
  'nuova',
  'ricondizionato',
  'ricondizionata',
  'gebruikt',
  'nieuw',
  'tweedehands',
]);
const PRICE_WORDS = new Set([
  'under',
  'below',
  'over',
  'above',
  'max',
  'maximum',
  'min',
  'minimum',
  'less',
  'cheap',
  'cheaper',
  'cheapest',
  'budget',
  'price',
  'unter',
  'moins',
  'sous',
  'menos',
  'sotto',
  'onder',
  '<',
  '>',
  '<=',
  '>=',
  '≤',
  '≥',
  '~',
]);
const CONNECTORS = new Set([
  'or',
  'vs',
  'vs.',
  'versus',
  'and',
  'with',
  'for',
  'without',
  'w/',
  'w/o',
  '&',
  '+',
  '/',
  '-',
  'oder',
  'und',
  'mit',
  'ohne',
  'für',
  'ou',
  'et',
  'avec',
  'sans',
  'pour',
  'o',
  'y',
  'con',
  'sin',
  'para',
  'e',
  'senza',
  'per',
  'of',
  'en',
  'met',
  'zonder',
  'voor',
]);

const isCurrencyCode = (text: string) =>
  text.length === 3 && Object.hasOwn(ISO_MINOR_UNITS, text.toUpperCase());

/** A word that says something a deterministic search would lose. */
function forbidden(word: string): boolean {
  const w = word.toLowerCase();
  if (CONDITION_WORDS.has(w) || PRICE_WORDS.has(w) || CONNECTORS.has(w)) return true;
  if (/\p{Sc}/u.test(w) || isCurrencyCode(w)) return true;
  if (/^[+-]?\p{Nd}[\p{Nd}.,]*$/u.test(w)) return true; // a bare number
  const amount = /^\p{Nd}[\p{Nd}.,]*(\p{L}{3})$|^(\p{L}{3})\p{Nd}[\p{Nd}.,]*$/u.exec(w);
  return amount !== null && isCurrencyCode(amount[1] ?? amount[2] ?? '');
}

function isCode(word: string): boolean {
  if (!/^[\p{L}\p{N}]+(?:[-/][\p{L}\p{N}]+)*$/u.test(word)) return false;
  if (!/\p{L}/u.test(word) || !/\p{Nd}/u.test(word)) return false;
  return /[-/]/.test(word) || compactKey(word).length >= MIN_PLAIN_CODE;
}

export function searchInputPath(raw: string): SearchInputDecision {
  const n = normaliseWatchInput(raw);
  if (!n.ok) return n;
  if (n.kind === 'product') {
    return { ok: true, path: 'deterministic', input: { kind: 'url', url: n.value }, key: n.key };
  }
  const name = n.value;
  const gtin = /^[0-9][0-9 -]*$/.test(name) ? normaliseGtin(name) : null;
  if (gtin !== null) {
    return { ok: true, path: 'deterministic', input: { kind: 'gtin', name, gtin }, key: n.key };
  }
  const interpret = { ok: true, path: 'interpret', name, key: n.key } as const;
  const words = name.split(' ');
  if (words.length > MAX_WORDS || /\bopen[\s-]?box\b/i.test(name)) return interpret;
  if (words.some(forbidden)) return interpret;
  const codes = words.filter(isCode);
  const code = codes.length === 1 ? compactKey(codes[0] ?? '') : '';
  if (code === '') return interpret;
  return { ok: true, path: 'deterministic', input: { kind: 'model_name', name, code }, key: n.key };
}
