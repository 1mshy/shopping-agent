// S§5.5 "Title signal": the class of condition word a listing's title carries, or nothing. It is
// a signal beside the condition the page states, never that condition: rank.ts lets it only
// restrict. Pure, and one pass over the text whatever it holds.
import { TITLE_CONDITION_PHRASES, TITLE_NEGATIONS } from '../matching/vocabulary.ts';

/** The classes, in the order that decides when a title carries several. */
export const TITLE_CONDITIONS = ['for_parts', 'used', 'refurbished', 'open_box'] as const;
/** Not a `Condition`: `used` has no grade, since a title states none that can be relied on. */
export type TitleCondition = (typeof TITLE_CONDITIONS)[number];

const CLASS_OF: ReadonlyMap<string, TitleCondition> = new Map(
  TITLE_CONDITIONS.flatMap((c) => TITLE_CONDITION_PHRASES[c].map((p) => [p, c] as const)),
);

/** A character of a word, and the hyphens NFKC leaves (it folds U+2011 into U+2010). */
const WORD = '[\\p{L}\\p{N}\\p{M}]';
const HYPHEN = '[-\\u2010\\u2212]';
const GAP = `(?: |${HYPHEN})`;
/**
 * A phrase as whole words, with the negation directly before it when there is one (group 1). A
 * hyphen that joins it to a further word makes it part of another ("Openbox-style"). Every part
 * has a fixed length, so a match attempt costs the same wherever it starts.
 */
const PHRASE_RE = new RegExp(
  `(?<!${WORD})((?:${TITLE_NEGATIONS.join('|')})${GAP}|un${HYPHEN})?` +
    `(${[...CLASS_OF.keys()].map((p) => p.replaceAll(' ', GAP)).join('|')})` +
    `(?!${WORD}|${HYPHEN}${WORD})`,
  'gu',
);

/** The phrases of the vocabulary a text holds, and those it holds with no negation before one. */
function phrasesIn(text: string): { readonly held: Set<string>; readonly affirmed: Set<string> } {
  const held = new Set<string>();
  const affirmed = new Set<string>();
  const folded = text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
  for (const [, negation, written = ''] of folded.matchAll(PHRASE_RE)) {
    const phrase = written.replace(/[^\p{L}]/gu, ' ');
    held.add(phrase);
    if (negation === undefined) affirmed.add(phrase);
  }
  return { held, affirmed };
}

/**
 * The class of condition word in `title`, or null. `new` is never read. A word directly after a
 * negation does not count, nor one `askedText` (what the search is for) holds too: a person who
 * asked for a refurbished phone is not surprised by the word. Where the word stands does not
 * matter, so one that describes another thing counts as well ("Battery for refurbished MacBook"):
 * the error keeps a row out of the headline, the safe side.
 */
export function titleConditionOf(title: string, askedText: string): TitleCondition | null {
  const { affirmed } = phrasesIn(title);
  if (affirmed.size === 0) return null;
  const { held: asked } = phrasesIn(askedText);
  const classes = new Set([...affirmed].filter((p) => !asked.has(p)).map((p) => CLASS_OF.get(p)));
  return TITLE_CONDITIONS.find((c) => classes.has(c)) ?? null;
}
