// Where the refused sentences of a reply stand, as one sentence of the repair (repair.ts; S§5.7 "Chat
// run", P2-8d-f23): "The faults are in the first and the last sentence." Told which rules it broke and
// not where, a model wrote a refused sentence again in some of its rewrites.
//
// It says a place and no character of the reply. A wrong place is worse than none, so a place is told
// only where every sentence of the reply is a plain one (`isPlain`); anything else gives none.
//
// Known gaps. A stop that ends no sentence, before a capital letter or a placeholder, is counted as an
// end, and a later place is then too high: in a name ("Yahoo! Shop"), after a short form that split.ts
// does not list ("Prof. Snape", "ca. {price:1}"), after a number ("Step 1. Open it"), at the end of a
// heading. And a full stop with no space after it, before a small letter ("It is good.it is new"), is
// read as one of a shop's address, and between two figures ("It is the ZX100.2 shops have it") as one
// of a number, so a later place is too low.
import { type KnownIds, type ReplyFaults, replyFaults } from './reply.ts';
import { endsInShortForm, sentencesIn } from './split.ts';

const TO_NINETEENTH = [
  ...['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth'],
  ...['tenth', 'eleventh', 'twelfth', 'thirteenth', 'fourteenth', 'fifteenth', 'sixteenth'],
  ...['seventeenth', 'eighteenth', 'nineteenth'],
];
const TENS = [
  ['twentieth', 'twenty'],
  ['thirtieth', 'thirty'],
  ['fortieth', 'forty'],
  ['fiftieth', 'fifty'],
] as const;
/** First to fifty-ninth. */
const ORDINALS = [
  ...TO_NINETEENTH,
  ...TENS.flatMap(([th, ty]) => [th, ...TO_NINETEENTH.slice(0, 9).map((unit) => `${ty}-${unit}`)]),
];

/**
 * What a plain sentence is written with: letters, figures, blanks on one line, placeholders and these
 * marks; an apostrophe after one of the first three; a full stop inside a word, before a small letter
 * ("shop.example") or between figures ("7.5"), and so none in "It is new.2 shops have it".
 */
const WRITTEN = String.raw`(?:[\p{L}\p{N}\p{Zs}\p{Sc}\p{Sm}\p{Pd}{},;:/%&@*_"“”()[\]]|(?<=[\p{L}\p{N}}])['’]|(?<=[\p{L}\p{N}])\.(?=\p{Ll})|(?<=\p{N})\.(?=\p{N}))*`;
/**
 * Its end: one stop, after a letter, a figure or its sign, a placeholder, or what closes a bracket or a
 * quotation. The end of a line alone is none.
 */
const ENDED = new RegExp(`^${WRITTEN}(?<=[\\p{L}\\p{N}\\p{Sc}%})"”])[.!?]$`, 'u');
/** The last one may lack its stop. */
const LAST = new RegExp(`^${WRITTEN}[.!?]?$`, 'u');
/** A letter of another script than Latin: its sentences may end in other marks, or in none. */
const NOT_LATIN = /(?!\p{Script=Latin})\p{L}/u;
/** A bracket or a quotation closed where it was opened. */
const CLOSED = /\([^()]*\)|\[[^[\]]*\]|“[^“”]*”|"[^"]*"|\{[^{}]*\}/gu;

/** Whether nobody would read this sentence as two, as none or as a part of one. */
function isPlain(sentence: string, i: number, { length }: readonly string[]): boolean {
  const isLast = i === length - 1;
  return (
    // The first may begin with a figure or a small letter; a later one that does may be a part.
    (i === 0 ? /^[\p{L}\p{N}{]/u : /^[\p{Lu}{]/u).test(sentence) &&
    // A number alone is a list's.
    /[\p{L}{]/u.test(sentence) &&
    (isLast ? LAST : ENDED).test(sentence) &&
    !NOT_LATIN.test(sentence) &&
    !/[()[\]“”"{]/u.test(sentence.replace(CLOSED, '')) &&
    (isLast || !endsInShortForm(sentence))
  );
}

export interface PlainSentence {
  readonly sentence: string;
  /** Where it begins in the text. */
  readonly at: number;
}
/** The sentences of a text, or null where one of them is not a plain one. */
export function plainSentences(text: string): PlainSentence[] | null {
  const found = Array.from(sentencesIn(text), ({ 0: sentence, index: at }) => ({ sentence, at }));
  return found.map(({ sentence }) => sentence).every(isPlain) ? found : null;
}

/** The sentence that says where these faults of the text stand, or null where no place is told. */
export function placeOf(
  text: string,
  faults: ReplyFaults['faults'],
  known: KnownIds,
): string | null {
  // Too many placeholders are the whole reply's.
  if (faults.length === 0 || faults.includes('too_many_references')) return null;
  const sentences = (plainSentences(text) ?? []).map(({ sentence }) => sentence);
  if (sentences.length < 2) return null;
  // Between plain sentences stand a stop and white space, over which no fault reaches: each fault of
  // the whole is one of a sentence.
  const each = sentences.map((sentence) => replyFaults(sentence, known).faults);
  const at = each.flatMap((of, i) => (of.length > 0 ? [i] : []));
  const names = at.map((i) => (i === sentences.length - 1 ? 'last' : ORDINALS[i]));
  if (names.includes(undefined)) return null;
  const the = names.map((name) => `the ${name}`);
  const where = [the.slice(0, -1).join(', '), ...the.slice(-1)].filter(Boolean).join(' and ');
  const one = each.flat().length === 1;
  return `The ${one ? 'fault is' : 'faults are'} in ${where} sentence.`;
}
