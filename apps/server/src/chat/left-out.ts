// The last writing without the sentences that the check refuses (S§5.7 "Chat run", P2-8d-f28), where the
// rest still tells the person what was searched. A reply that named every search was left out whole for
// one more sentence ("The last two were alike.", "Both came from two shops.").
//
// A sentence goes only where all of this holds; else the writing is refused as it was:
// - every sentence of the reply is a plain one (place.ts), so that none is a part of another;
// - its only faults are a digit or a number word, and it holds no placeholder but `{asked:ID}`;
// - it denies and limits nothing, by a closed list of English words (`DENIES`);
// - what is left passes the whole check and names every search this conversation's answers have started,
//   of at least two. So no placeholder is lost: a sentence that goes can hold those of these searches only.
//
// Code puts no word in and does not know what the sentence said. Known gaps: what denies in other words
// ("Both gave a grinder from two shops.") or in another language goes too, and so can the answer itself.
// The run's record says that it was done; the person is not told yet.
import { type PlainSentence, plainSentences } from './place.ts';
import { partsOf, type ReplyFault } from './reply.ts';

type Judged = { readonly reply: string; readonly fault: ReplyFault | null };
export interface Leaving {
  /** The judge of what is left: one that takes nothing else out. */
  readonly judge: (text: string) => Judged;
  /** The searches this conversation's answers have started, this one's included. */
  readonly started: ReadonlySet<number>;
  /** All that is wrong with a text, as it is checked. */
  readonly faultsOf: (text: string) => readonly ReplyFault[];
}

const slotsOf = (text: string) => partsOf(text).flatMap((part) => ('ref' in part ? [part] : []));
const NUMBERS: ReadonlySet<ReplyFault> = new Set(['number', 'number_word']);

/**
 * English words that deny or limit what is said. A closed list, on the safe side: an honest sentence with
 * one of them is refused as before. Without such a sentence the rest can read as its opposite ("Neither
 * search found its exact pen ... The match was decided by rules.").
 */
const DENYING = `no not none non nor neither nothing nobody nowhere never cannot dont didnt cant without except
  excluding besides only just merely solely simply hardly barely scarcely rarely few fewer less least
  little limited partly almost nearly most but however though although yet still unless until instead
  rather fail fails failed lack lacks lacked lacking missing missed absent wrong wrongly mistake
  mistaken mistakenly incorrect invalid false different differ differs differed unlike unrelated
  mismatch unable unverified unknown unclear unsure uncertain unavailable unconfirmed unchecked
  unfortunately impossible doubtful incomplete refuse refused reject rejected deny denied may might
  maybe perhaps possibly probably if sorry`;
const DENIES = new RegExp(
  `(?<!\\p{L})(?:${DENYING.split(/\s+/).join('|')}|\\p{L}+n't|other than|(?:ruled|sold) out|out of stock)(?!\\p{L})`,
  'iu',
);
/** As it is read: "ｎｏｔ" is "not", and a curly apostrophe a straight one. A plain sentence has no unseen marks. */
const folded = (text: string) => text.normalize('NFKC').replace(/[\u2018\u2019\u02BC]/g, "'");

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
  <T extends Judged>(whole: (text: string) => T, { judge, started, faultsOf }: Leaving) =>
  (text: string): T & { readonly refusedSentence?: true } => {
    const judged = whole(text);
    if (judged.fault === null || started.size < 2) return judged;
    const gone = (plainSentences(text) ?? []).filter(({ sentence }) => {
      const faults = faultsOf(sentence);
      return (
        faults.length > 0 &&
        faults.every((fault) => NUMBERS.has(fault)) &&
        !DENIES.test(folded(sentence)) &&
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
