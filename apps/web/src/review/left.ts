// A price or a first offer left blank on purpose (S§5.16): the rule of format 6 leaves cases open and
// asks for a note there. What is drafted here says why only as far as the file does.
import type { ReviewListing, ReviewPair, ReviewRead, ReviewSheet } from '@agentic-dasher/shared';
import { exponentOf, minorToDecimal } from '../money.ts';
import { asksVerdict, type Step } from './steps.ts';
import { w } from './words.ts';

/** A note being written for a question that is left blank with it. */
export interface Leaving {
  /** What the page wrote into it; null when the person had words of their own there. */
  readonly draft: string | null;
  /** Whether the draft says why. One that does not is no note yet. */
  readonly saysWhy: boolean;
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

/** The note a question that is left blank starts with; null when the pair has no such question. */
export function draftOf(pair: ReviewPair, at: Step): Leaving | null {
  const asked = askedOf(pair, at);
  if (asked === undefined) return null;
  const { amountMinor, currency } = asked.price;
  const why = reasonOf(asked.read);
  const amount = `${minorToDecimal(amountMinor, exponentOf(currency) ?? 0)} ${currency}`;
  return { draft: w.leftDraft(amount, why), saysWhy: why !== '' };
}
