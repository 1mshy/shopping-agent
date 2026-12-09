// The normalised query that keys the 24-hour cache (S§5.3) and is what every provider is given, so
// a cached answer is always the answer to the text that keys it (the SearXNG provider then takes
// SearXNG's query-syntax marks off the start of each word before sending it, searxng.ts); and the
// market a search is asked under.
import type { SearchMarket } from './types.ts';

/** The longest normalised query, in code points (the cache's query_key holds at most 512). */
export const MAX_QUERY_CHARS = 400;

/** Control characters (Cc) and invisible format characters (Cf: zero-width space, BOM, …). */
const INVISIBLE = /[\p{Cc}\p{Cf}]/gu;
const SPACE = /\s+/gu;

/**
 * The cache key of a query: Unicode NFKC (full-width letters, ligatures and decomposed accents meet
 * their plain forms), control and format characters as spaces, lower case (locale-independent,
 * `toLowerCase`), runs of white space as one space, trimmed. Idempotent. Null for a query that is
 * empty after this or longer than MAX_QUERY_CHARS code points.
 */
export function normaliseQuery(text: string): string | null {
  if (typeof text !== 'string') return null;
  const folded = text.normalize('NFKC').replace(INVISIBLE, ' ').toLowerCase().normalize('NFKC');
  const key = folded.replace(SPACE, ' ').trim();
  if (key === '') return null;
  if ([...key].length > MAX_QUERY_CHARS) return null;
  return key;
}

function canonicalLanguage(tag: string): string | null {
  try {
    const [canonical] = Intl.getCanonicalLocales(tag);
    if (canonical === undefined || canonical === 'und' || canonical.length > 35) return null;
    return canonical;
  } catch {
    return null;
  }
}

/** The market with an upper-case two-letter country and a canonical BCP 47 language; or null. */
export function normaliseMarket(market: SearchMarket): SearchMarket | null {
  if (typeof market !== 'object' || market === null) return null;
  const { country, language } = market;
  if (typeof country !== 'string' || !/^[A-Z]{2}$/.test(country)) return null;
  if (typeof language !== 'string') return null;
  const canonical = canonicalLanguage(language);
  if (canonical === null) return null;
  return { country, language: canonical };
}

/** The primary language subtag, lower case (`fr` of `fr-CA`, `zh` of `zh-Hant-TW`). */
export function primaryLanguage(language: string): string {
  return (language.split('-')[0] ?? '').toLowerCase();
}
