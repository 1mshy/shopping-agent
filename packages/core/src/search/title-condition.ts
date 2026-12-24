// S§5.5 "Title signal": the class of condition word a listing's title or the options read of it
// carry, or nothing. It is a signal beside the condition the page states, never that condition:
// rank.ts lets it only restrict. Pure, and one pass over the text whatever it holds.
import {
  CONDITION_OPTION_NAMES,
  NAME_NEGATIONS,
  NEW_CONDITION,
  NO_CONDITION,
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

/** What a text says: a class, or for a grade in an option only that the listing is not new. */
type Said = TitleCondition | 'graded';

/** Every written form of every phrase, its words one space apart, and its class. */
const PHRASES = TITLE_CONDITIONS.flatMap((c) =>
  TITLE_CONDITION_PHRASES[c].flatMap((p) =>
    ['', ...(TITLE_INFLECTED.has(p) ? TITLE_ENDINGS : [])].map((e) => [p + e, c] as const),
  ),
);
const SAYS: ReadonlyMap<string, Said> = new Map(PHRASES);

/** A character of a word: a combining mark belongs to the letter before it. */
const WORD = '[\\p{L}\\p{N}\\p{M}]';
/** Between the words of a phrase. `folded` leaves one kind of space, of hyphen and of dash. */
const GAP = '[ \u2013-]';
/** Between a phrase and what unmakes it: a dash there is punctuation ("New? No\u2014Refurbished"). */
const JOIN = '[ -]';
/** What ends a piece of a text: a stop, a bracket, a dash. */
const STOP = '[|:;\u00b7\u2022()\\[\\]\u3010\u3011\u2013]';
const oneOf = (phrases: readonly (readonly [string, Said])[]) =>
  `(?:${phrases.map(([p]) => p.replaceAll(' ', GAP)).join('|')})`;
/**
 * A phrase as whole words, with what directly before it unmakes it when there is any (group 1): a
 * negation, "un-", and before "used" alone "re-" or a form of "be". A hyphen after the phrase
 * leaves it whole ("Used-Like New"). Every part has a bounded length, so a match attempt costs the
 * same wherever it starts.
 */
const phraseRe = (negations: readonly string[]) =>
  new RegExp(
    `(?<!${WORD})` +
      `((?:${negations.join('|')})${JOIN}|un-` +
      `|(?:re-|(?:${TITLE_USED_AS_VERB.join('|')})${JOIN})(?=used))?` +
      `(${oneOf(PHRASES)})(?!${WORD})`,
    'gu',
  );
const PHRASE_RE = phraseRe(TITLE_NEGATIONS);
const NAME_RE = phraseRe([...TITLE_NEGATIONS, ...NAME_NEGATIONS]);
/** Between two phrases of a name, where a denial of the first is one of the second: "or", "and", a comma. */
const CARRIES_RE = /^(?: ?,(?: ?(?:or|and) )?| (?:or|and) ) ?$/;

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

/** What the condition words of a text say, one a negation denies left out. */
function saidIn(text: string, isName = false): Set<Said> {
  const said = new Set<Said>();
  // One text, read once, when it holds no character that shows nothing.
  for (const reading of new Set([folded(text, ''), folded(text, ' ')])) {
    // Where the last denied phrase of a name ended, which may deny the next one too.
    let denied: number | null = null;
    for (const match of reading.matchAll(isName ? NAME_RE : PHRASE_RE)) {
      const [whole, unmade, written = ''] = match;
      const carried: boolean =
        denied !== null && CARRIES_RE.test(reading.slice(denied, match.index)) && !unmade;
      const says = SAYS.get(written.replace(/[\u2013-]/g, ' '));
      if (unmade === undefined && !carried && says !== undefined) said.add(says);
      const denies: boolean = carried || (unmade !== undefined && !/^(?:un-|re-|be)/.test(unmade));
      denied = isName && denies ? match.index + whole.length : null;
    }
  }
  return said;
}

/** Of several classes the first of the order; a grade alone is `used`, the stricter. */
function classOf(said: ReadonlySet<Said>): TitleCondition | null {
  return TITLE_CONDITIONS.find((c) => said.has(c)) ?? (said.has('graded') ? 'used' : null);
}

/**
 * The class of condition word in `title`, or null. `new` is never read, nor a word a negation
 * denies. Where a word stands does not matter, so one that describes another thing counts as
 * well ("Battery for refurbished MacBook"): the error keeps a row out of the headline, the safe
 * side. For the same reason a character that shows nothing is read both as nothing
 * ("Refur\u00adbished") and as a space ("XM5\u200bRefurbished"), and a word in either reading
 * counts. It takes the title alone: what was searched for can be a model's or a page's text, and no
 * such text may switch the signal off. Who wants a refurbished one asks by the intent's conditions.
 */
export const titleConditionOf = (title: string): TitleCondition | null => classOf(saidIn(title));

/**
 * The class of condition word that the name of a watch asks for, or null. A person wrote it, so what
 * it refuses is read further than in a shop's title: "without", "except" and "excluding" deny as
 * well, and a denial goes on over "or", "and" and a comma ("not used or refurbished"). Any other word
 * between ends it ("not used but refurbished" asks), and one after the word denies nothing.
 */
export const askedConditionOf = (name: string): TitleCondition | null =>
  classOf(saidIn(name, true));

const { of, names } = CONDITION_OPTION_NAMES;
/** An option name that is a condition's, or a piece of one that is ("Acme X1 (Condition)"). */
const CONDITION_NAME_RE = new RegExp(
  `(?:^|${STOP} ?| - )(?:(?:${of.join('|')}) )?(?:${names.join('|')})(?!${WORD})`,
  'u',
);
const { before, words } = NEW_CONDITION;
/** What may stand before a value's first word: "★ New", "1 - New", and no share ("90% new", "9/10 new"). */
const LEAD = '^[^\\p{L}%/]*';
const NEW_RE = new RegExp(
  `${LEAD}(?:(?:${before.join('|')})${JOIN})?${oneOf(words.map((w) => [w, 'graded']))}(?!${WORD})`,
  'u',
);
const NOTHING_RE = new RegExp(`${LEAD}(?:${NO_CONDITION.join('|')})[^\\p{L}]*$`, 'u');

/**
 * What an option says: its value's condition words, as a title's. Under a name that means condition
 * any other value says that the listing is not new ("Good", "Hervorragender Zustand"), since a shop
 * names its options so because it sells more than new ones; but for one that begins with new, and
 * for the few that say nothing ("N/A").
 */
function saidByOption(name: string, value: string): Set<Said> {
  const said = saidIn(value);
  const written = folded(value, '').trim();
  // A hyphen between two words of a name joins them ("Item-Condition"); a dash with spaces stands.
  const called = folded(name, '')
    .replace(/_|(?<=\S)-(?=\S)/g, ' ')
    .trim();
  const none = !/\p{L}/u.test(written) || NEW_RE.test(written) || NOTHING_RE.test(written);
  if (CONDITION_NAME_RE.test(called) && !none) said.add('graded');
  return said;
}

/**
 * The class of condition a listing's titles and the options read of it state together, or null: any
 * of them gives one, and of several the first of the order counts, as for two words in one title.
 */
export function statedConditionOf(
  titles: readonly string[],
  options: Readonly<Record<string, string>>,
): TitleCondition | null {
  const said = [
    ...titles.map((title) => saidIn(title)),
    ...Object.entries(options).map(([name, value]) => saidByOption(name, value)),
  ];
  return classOf(new Set(said.flatMap((s) => [...s])));
}
