// S§5.5 "Title signal": the class of condition word a listing's title carries, or nothing. It is
// a signal beside the condition the page states, never that condition: rank.ts lets it only
// restrict. Pure, and one pass over the text whatever it holds.
import {
  TITLE_CONDITION_PHRASES,
  TITLE_ENDINGS,
  TITLE_INFLECTED,
  TITLE_NEGATIONS,
  TITLE_USED_AS_VERB,
} from '../matching/vocabulary.ts';

/** The classes, in the order that decides when a title carries several. */
export const TITLE_CONDITIONS = ['for_parts', 'used', 'refurbished', 'open_box'] as const;
/** Not a `Condition`: `used` has no grade, since a title states none that can be relied on. */
export type TitleCondition = (typeof TITLE_CONDITIONS)[number];

/** What is left of a phrase without its gaps: "open box", "open-box" and "openbox" are one. */
const lettersOf = (written: string): string => written.replace(/[^\p{L}]/gu, '');

/** Every written form of every phrase, with the phrase it is a spelling of and its class. */
const FORMS = TITLE_CONDITIONS.flatMap((titleClass) =>
  TITLE_CONDITION_PHRASES[titleClass].flatMap((p) =>
    ['', ...(TITLE_INFLECTED.has(p) ? TITLE_ENDINGS : [])].map((ending) => ({
      written: p + ending,
      phrase: lettersOf(p),
      titleClass,
    })),
  ),
);
const PHRASE_OF: ReadonlyMap<string, string> = new Map(
  FORMS.map((f) => [lettersOf(f.written), f.phrase]),
);
const CLASS_OF: ReadonlyMap<string, TitleCondition> = new Map(
  FORMS.map((f) => [f.phrase, f.titleClass]),
);

/** A character of a word, and the hyphens NFKC leaves (it folds U+2011 into U+2010). */
const WORD = '[\\p{L}\\p{N}\\p{M}]';
const HYPHEN = '[-\\u2010\\u2212]';
const GAP = `(?: |${HYPHEN})`;
/**
 * A phrase as whole words, with what directly before it unmakes it when there is any (group 1): a
 * negation, "un-", and before "used" alone "re-" or a form of "be". A hyphen after the phrase
 * leaves it whole ("Used-Like New"). Every part has a bounded length, so a match attempt costs the
 * same wherever it starts.
 */
const PHRASE_RE = new RegExp(
  `(?<!${WORD})` +
    `((?:${TITLE_NEGATIONS.join('|')})${GAP}|un${HYPHEN}` +
    `|(?:re${HYPHEN}|(?:${TITLE_USED_AS_VERB.join('|')})${GAP})(?=used))?` +
    `(${FORMS.map((f) => f.written.replaceAll(' ', GAP)).join('|')})` +
    `(?!${WORD})`,
  'gu',
);

/** The phrases of the vocabulary a text affirms, each named once whatever its spelling. */
function phrasesIn(text: string): Set<string> {
  const affirmed = new Set<string>();
  const folded = text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
  for (const [, unmade, written = ''] of folded.matchAll(PHRASE_RE)) {
    const phrase = PHRASE_OF.get(lettersOf(written));
    if (unmade === undefined && phrase !== undefined) affirmed.add(phrase);
  }
  return affirmed;
}

/**
 * The class of condition word in `title`, or null. `new` is never read. A word a negation denies
 * does not count, nor one `askedText` (what the search is for) affirms too, in any spelling: a
 * person who asked for a refurbished phone is not surprised by the word, one who asked for a phone
 * "not refurbished" is. Where the word stands does not matter, so one that describes another thing
 * counts as well ("Battery for refurbished MacBook"): the error keeps a row out of the headline,
 * the safe side.
 */
export function titleConditionOf(title: string, askedText: string): TitleCondition | null {
  const stated = phrasesIn(title);
  if (stated.size === 0) return null;
  const asked = phrasesIn(askedText);
  const classes = new Set([...stated].filter((p) => !asked.has(p)).map((p) => CLASS_OF.get(p)));
  return TITLE_CONDITIONS.find((c) => classes.has(c)) ?? null;
}
