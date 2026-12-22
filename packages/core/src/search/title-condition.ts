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
/** Between the words of a phrase. `folded` leaves one kind of space, of hyphen and of dash. */
const GAP = '[ \u2013-]';
/** Between a phrase and what unmakes it: a dash there is punctuation ("New? No\u2014Refurbished"). */
const JOIN = '[ -]';
/**
 * A phrase as whole words, with what directly before it unmakes it when there is any (group 1): a
 * negation, "un-", and before "used" alone "re-" or a form of "be". A hyphen after the phrase
 * leaves it whole ("Used-Like New"). Every part has a bounded length, so a match attempt costs the
 * same wherever it starts.
 */
const PHRASE_RE = new RegExp(
  `(?<!${WORD})` +
    `((?:${TITLE_NEGATIONS.join('|')})${JOIN}|un-` +
    `|(?:re-|(?:${TITLE_USED_AS_VERB.join('|')})${JOIN})(?=used))?` +
    `(${[...CLASS_OF.keys()].map((p) => p.replaceAll(' ', GAP)).join('|')})` +
    `(?!${WORD})`,
  'gu',
);

/**
 * A title as the phrases are written: `unseen` for each character that shows nothing (a soft hyphen,
 * a zero-width space, an emoji's variation selector); a stop, which joins nothing, for a trade or
 * service mark and for a number that is no plain digit (a footnote's), before NFKC writes it as
 * letters or digits of the word beside it; compatibility forms and case folded (the dot that
 * lower-casing leaves of a "\u0130" too); hyphens and the minus one hyphen, the longer dashes one
 * dash; white space one space.
 */
function folded(title: string, unseen: '' | ' '): string {
  return title
    .replace(/\p{Default_Ignorable_Code_Point}/gu, unseen)
    .replace(/[\p{No}\u2120\u2122]/gu, '.')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/i\u0307/g, 'i')
    .replace(/[\u2010\u2212]/g, '-') // NFKC made a U+2011 a U+2010.
    .replace(/[\u2012-\u2015]/g, '\u2013')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, ' ');
}

/**
 * The class of condition word in `title`, or null. `new` is never read, nor a word a negation
 * denies. Where the word stands does not matter, so one that describes another thing counts as
 * well ("Battery for refurbished MacBook"): the error keeps a row out of the headline, the safe
 * side. For the same reason a character that shows nothing is read both as nothing
 * ("Refur\u00adbished") and as a space ("XM5\u200bRefurbished"), and a word in either reading
 * counts. It takes the title alone: what was searched for can be a model's or a page's text, and no
 * such text may switch the signal off. Who wants a refurbished one asks by the intent's conditions.
 */
export function titleConditionOf(title: string): TitleCondition | null {
  const classes = new Set<TitleCondition | undefined>();
  // One text, read once, when the title holds no such character.
  for (const text of new Set([folded(title, ''), folded(title, ' ')])) {
    for (const [, unmade, written = ''] of text.matchAll(PHRASE_RE)) {
      if (unmade === undefined) classes.add(CLASS_OF.get(written.replace(/[\u2013-]/g, ' ')));
    }
  }
  return TITLE_CONDITIONS.find((c) => classes.has(c)) ?? null;
}
