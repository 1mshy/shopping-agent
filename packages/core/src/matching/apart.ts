// A model code a store writes together where the asked name writes it apart (S§5.4, P2-V4):
// "GSR18V-65" for "GSR 18V-65". Only the lenient reading asks for this.
import { prepare, tokenise } from './text.ts';
import type { MatchAsked, MatchListing } from './types.ts';
import { FILLER, GENERIC } from './vocabulary.ts';

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The asked names' letters-then-digits pairs ("gsr", "18v-65"): a word of two letters or more, then a
 * code or number of three characters or more that begins with a digit, so that the place where the two
 * meet is plain in the joined form. A quantity ("18V", "500 W") is no such code.
 */
function pairs(asked: MatchAsked): (readonly [string, string])[] {
  const out: (readonly [string, string])[] = [];
  for (const text of [asked.name, asked.model ?? '']) {
    const tokens = tokenise(prepare(text));
    tokens.forEach((t, i) => {
      const next = tokens[i + 1];
      if (next === undefined || (next.kind !== 'code' && next.kind !== 'number')) return;
      if (t.kind !== 'word' || !/^[a-zäöüß]{2,}$/.test(t.key) || t.plus || next.plus) return;
      if (GENERIC.has(t.key) || FILLER.has(t.key)) return;
      if (!/^\d/.test(next.key) || next.key.length < 3) return;
      out.push([t.key, next.parts.join('-')]);
    });
  }
  return out;
}

/**
 * The listing with each such code of the asked name written apart, in its title and in its options'
 * values, so that every rule reads it as it reads a store that writes it so. The whole code only:
 * "GSR18V-65FC" and "GSR18V-65-25" stay as they are.
 */
export function writtenApart(asked: MatchAsked, listing: MatchListing): MatchListing {
  let { title } = listing;
  let options = Object.entries(listing.variant);
  for (const [word, code] of pairs(asked)) {
    const joined = [word, ...code.split('-').map(escaped)].join('[-‐-―−]?');
    const re = new RegExp(
      `(?<![\\p{L}\\p{N}.+/-])${joined}(?![\\p{L}\\p{N}+]|[-‐-―−./][\\p{L}\\p{N}])`,
      'giu',
    );
    title = title.replace(re, `${word} ${code}`);
    options = options.map(([k, v]) => [k, v.replace(re, `${word} ${code}`)]);
  }
  return { ...listing, title, variant: Object.fromEntries(options) };
}
