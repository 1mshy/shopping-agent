// The last writing without the sentences that the check refuses (S§5.7 "Chat run", P2-8d-f28), where the
// rest still tells the person what was searched. A reply that named every search was left out whole for
// one more sentence ("The last two were alike.", "Both came from two shops.").
//
// A sentence goes only where all of this holds; else the writing is refused as it was:
// - every sentence of the reply is a plain one (place.ts), so that none is a part of another;
// - its only faults are a digit or a number word, and it holds no placeholder but `{asked:ID}`;
// - what is left passes the whole check and names every search this conversation's answers have started,
//   of at least two. So no placeholder is lost: a sentence that goes can hold those of these searches only.
//
// Code puts no word in. It does not know what the sentence said: a remark that nothing was found, or
// the answer itself, can go with it. The run's record says that it was done.
import { type PlainSentence, plainSentences } from './place.ts';
import { partsOf, type ReplyFault } from './reply.ts';

type Judged = { readonly reply: string; readonly fault: ReplyFault | null };
export interface Leaving {
  /** The judge of what is left: one that takes nothing else out. */
  readonly judge: (text: string) => Judged;
  /** The text as the check reads it (own-count.ts), each sentence where it was. */
  readonly read: (text: string) => string;
  /** The searches this conversation's answers have started, this one's included. */
  readonly started: ReadonlySet<number>;
  /** All that is wrong with a text, as it is checked. */
  readonly faultsOf: (text: string) => readonly ReplyFault[];
}

const slotsOf = (text: string) => partsOf(text).flatMap((part) => ('ref' in part ? [part] : []));
const NUMBERS: ReadonlySet<ReplyFault> = new Set(['number', 'number_word']);

/** The text without those sentences. Of the white space on their two sides the line's end stays. */
function without(text: string, gone: readonly PlainSentence[]): string {
  let left = text;
  for (const { at, sentence } of gone.toReversed()) {
    const before = left.slice(0, at).trimEnd();
    const after = left.slice(at + sentence.length).trimStart();
    const [was, next] = [left.slice(before.length, at), left.slice(at + sentence.length)];
    const gap = was.includes('\n') ? was : next.slice(0, next.length - after.length);
    left = before === '' || after === '' ? before + after : before + gap + after;
  }
  return left;
}

/** The judge of a last writing, which also reads one it refuses without its refused sentences. */
export const withoutRefused =
  <T extends Judged>(whole: (text: string) => T, { judge, read, started, faultsOf }: Leaving) =>
  (text: string): T & { readonly refusedSentence?: true } => {
    const judged = whole(text);
    if (judged.fault === null || started.size < 2) return judged;
    const gone = (plainSentences(read(text)) ?? []).filter(({ sentence }) => {
      const faults = faultsOf(sentence);
      return (
        faults.length > 0 &&
        faults.every((fault) => NUMBERS.has(fault)) &&
        slotsOf(sentence).every(({ ref }) => ref === 'asked')
      );
    });
    if (gone.length === 0) return judged;
    const left = without(text, gone);
    // `<` or `>` may be the repair's own marks (repair.ts).
    if (/[<>]/.test(left)) return judged;
    const named = new Set(slotsOf(left).flatMap(({ ref, id }) => (ref === 'asked' ? [id] : [])));
    if (![...started].every((id) => named.has(id))) return judged;
    const again = judge(left);
    return again.fault === null ? { ...judged, ...again, refusedSentence: true } : judged;
  };
