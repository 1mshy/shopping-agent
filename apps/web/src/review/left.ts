// A price or a first offer left blank on purpose (S§5.16): the rule of format 6 leaves cases open and
// asks for a note there. What is drafted here says why only as far as the file does.
//
// The file that is given back has the same blank for a price that was left and for one nobody answered,
// and one note for all prices of a listing. So each blank has a line of its own there, which opens with
// its amount and currency. No two prices of a listing have both the same: an offer of the file is a
// listing at one price (evals/search/lib/review.ts).
import type { ReviewListing, ReviewPair, ReviewRead, ReviewSheet } from '@agentic-dasher/shared';
import { exponentOf, minorToDecimal } from '../money.ts';
import { asksVerdict, type Step } from './steps.ts';
import { w } from './words.ts';

/** A note being written for a question that is left blank with it. */
export interface Leaving {
  /** What the line of this question opens with. */
  readonly opening: string;
  /** The whole note as the page put it there; null when the line stood in it already. */
  readonly draft: string | null;
  /** What was typed and not saved before that; undefined for nothing. */
  readonly before: string | undefined;
}

/** Whether this question may be left blank: format 5 answers "unclear" there. */
export const canBeLeft = (sheet: Pick<ReviewSheet, 'formatVersion'>, at: Step | null): boolean =>
  sheet.formatVersion === 6 && asksVerdict(at);

function reasonOf(read: ReviewRead | null): string {
  if (read?.state === 'unreadable') return w.leftWhy.unreadable;
  // Without a piece of an answer, that no visible text held the price says nothing of the shop.
  if (read?.state !== 'kept' || read.excerpts.length === 0) return '';
  // Not "only product data": a page may have been there, too large to parse or not kept.
  if (read.inVisibleText === null) return w.leftWhy.noText;
  return read.inVisibleText ? '' : w.leftWhy.notInText;
}

type Asked = Pick<NonNullable<ReviewListing['prices']>[number], 'price' | 'read'>;
function askedOf(pair: ReviewPair, at: Step): Asked | undefined {
  if (at.question !== 'headline') {
    return pair.listings.flatMap((l) => l.prices ?? []).find((o) => o.id === at.id);
  }
  return pair.headline.state === 'shown' ? pair.headline : undefined;
}

/** The line of a question that is left blank, as drafted; null when the pair has no such question. */
export function lineOf(
  pair: ReviewPair,
  at: Step,
): { readonly opening: string; readonly why: string } | null {
  const asked = askedOf(pair, at);
  if (asked === undefined) return null;
  const { amountMinor, currency } = asked.price;
  const amount = minorToDecimal(amountMinor, exponentOf(currency) ?? 0);
  return { opening: w.leftOpening(`${amount} ${currency}`), why: reasonOf(asked.read) };
}

const ANY_OPENING = new RegExp(`^[\\d.]+ [A-Z]{3}${w.leftOpening('')}`);
/**
 * What a note says after this opening, down to the line of another price: empty when nothing, null
 * when no line opens so. Inside a line it is not looked for: 188.25 ends as 88.25 does.
 */
export function whyIn(note: string, opening: string): string | null {
  const lines = note.split('\n');
  const at = lines.findIndex((line) => line.startsWith(opening));
  if (at === -1) return null;
  const after = lines.slice(at + 1);
  const next = after.findIndex((line) => ANY_OPENING.test(line));
  const said = [
    lines[at]?.slice(opening.length),
    ...after.slice(0, next === -1 ? undefined : next),
  ];
  return said.join('\n').trim();
}
