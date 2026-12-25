// Where the refused sentences of a reply stand, as one sentence of the repair (repair.ts; S§5.7 "Chat
// run", P2-8d-f23): "The faults are in the first and the last sentence." Told which rules it broke and
// not where, a model often wrote the refused sentence again, the last one of a reply most of all.
//
// It says a place and no character of the reply. A wrong place is worse than none, so it says nothing
// where the split (split.ts) may count otherwise than a reader does, and where the sentences, each read
// alone, do not show the very faults of the whole. Not seen: a line broken inside a sentence before a
// capital letter.
import { type KnownIds, REPLY_FAULTS, type ReplyFaults, replyFaults } from './reply.ts';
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

/** At the start of a line: "- ", "* ", "• ", "1. ", "2) ". Its white space is of that line alone. */
const LIST_ITEM = /^[^\S\r\n\u2028\u2029]*(?:[-*•]|\p{N}+[.)])\s/mu;
/** `It is "new." The ...`, `**New.** The ...`: the split does not end a sentence there. */
const STOP_INSIDE = /[.!?]["'”’»)\]*_`]+(?:\s|$)/u;

/** Whether the split may count these sentences otherwise than a reader does. */
const unsure = (text: string, sentences: readonly string[]): boolean =>
  LIST_ITEM.test(text) ||
  STOP_INSIDE.test(text) ||
  sentences.slice(0, -1).some(endsInShortForm) ||
  sentences.slice(1).some((sentence) => /^\p{Ll}/u.test(sentence));

/** The sentence that says where these faults of the text stand, or null where no place is told. */
export function placeOf(
  text: string,
  faults: ReplyFaults['faults'],
  known: KnownIds,
): string | null {
  // Too many placeholders are the whole reply's.
  if (faults.length === 0 || faults.includes('too_many_references')) return null;
  const sentences = Array.from(sentencesIn(text), ([sentence]) => sentence);
  if (sentences.length < 2 || unsure(text, sentences)) return null;
  const each = sentences.map((sentence) => replyFaults(sentence, known).faults);
  // What stands on both sides of a line's end is of no one sentence ("{price:1}", then "万円").
  const shown = REPLY_FAULTS.filter((fault) => each.some((of) => of.includes(fault)));
  if (shown.join() !== faults.join()) return null;
  const at = each.flatMap((of, i) => (of.length > 0 ? [i] : []));
  const names = at.map((i) => (i === sentences.length - 1 ? 'last' : ORDINALS[i]));
  if (names.includes(undefined)) return null;
  const the = names.map((name) => `the ${name}`);
  const where = [the.slice(0, -1).join(', '), ...the.slice(-1)].filter(Boolean).join(' and ');
  const one = each.flat().length === 1;
  return `The ${one ? 'fault is' : 'faults are'} in ${where} sentence.`;
}
