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

/** Every written form of every phrase, its words one space apart, and its class. */
const CLASS_OF: ReadonlyMap<string, TitleCondition> = new Map(
  TITLE_CONDITIONS.flatMap((c) =>
    TITLE_CONDITION_PHRASES[c].flatMap((p) =>
      ['', ...(TITLE_INFLECTED.has(p) ? TITLE_ENDINGS : [])].map((e) => [p + e, c] as const),
    ),
  ),
);

/** A character of a word: a combining mark belongs to the letter before it. */
const WORD = '[\\p{L}\\p{N}\\p{M}]';
/** Between the words of a phrase. `folded` leaves one kind of space and one kind of hyphen. */
const GAP = '[ -]';
/**
 * A phrase as whole words, with what directly before it unmakes it when there is any (group 1): a
 * negation, "un-", and before "used" alone "re-" or a form of "be". A hyphen after the phrase
 * leaves it whole ("Used-Like New"). Every part has a bounded length, so a match attempt costs the
 * same wherever it starts.
 */
const PHRASE_RE = new RegExp(
  `(?<!${WORD})` +
    `((?:${TITLE_NEGATIONS.join('|')})${GAP}|un-` +
    `|(?:re-|(?:${TITLE_USED_AS_VERB.join('|')})${GAP})(?=used))?` +
    `(${[...CLASS_OF.keys()].map((p) => p.replaceAll(' ', GAP)).join('|')})` +
    `(?!${WORD})`,
  'gu',
);

/**
 * A title as the phrases are written: characters that show nothing removed (a soft hyphen, a
 * zero-width space, an emoji's variation selector), compatibility forms and case folded (the dot
 * that lower-casing leaves of a "\u0130" too), every dash a hyphen, white space one space.
 */
function folded(title: string): string {
  return title
    .replace(/\p{Default_Ignorable_Code_Point}/gu, '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/i\u0307/g, 'i')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, ' ');
}

/**
 * The class of condition word in `title`, or null. `new` is never read, nor a word a negation
 * denies. Where the word stands does not matter, so one that describes another thing counts as
 * well ("Battery for refurbished MacBook"): the error keeps a row out of the headline, the safe
 * side. It takes the title alone: what was searched for can be a model's or a page's text, and no
 * such text may switch the signal off. Who wants a refurbished one asks by the intent's conditions.
 */
export function titleConditionOf(title: string): TitleCondition | null {
  const classes = new Set<TitleCondition | undefined>();
  for (const [, unmade, written = ''] of folded(title).matchAll(PHRASE_RE)) {
    if (unmade === undefined) classes.add(CLASS_OF.get(written.replaceAll('-', ' ')));
  }
  return TITLE_CONDITIONS.find((c) => classes.has(c)) ?? null;
}
