// The questions of a sheet in the order they are asked (S§5.16), read from the sheet alone. A question
// it holds back has no step here, and nothing says that one is still to come: a listing without a price
// question is one the engine called exact (packages/shared review-api.ts).
import type { ReviewAnswer, ReviewPair, ReviewProgress, ReviewSheet } from '@agentic-dasher/shared';
import { exponentOf } from '../money.ts';

export type Question = ReviewAnswer['question'];
export type Value = ReviewAnswer['value'];

/** One question put to the person. A note is none: it hangs on the listing's or the pair's. */
export interface Step {
  readonly question: 'relation' | 'price' | 'best' | 'headline';
  /** A listing's, an offer's (`price`) or the pair's. */
  readonly id: string;
  readonly pairId: string;
  /** The listing a relation or a price is of. */
  readonly listingId: string | null;
}

export const sameStep = (a: Step | null, b: Step | null): boolean =>
  a?.question === b?.question && a?.id === b?.id;

const stepsOfPair = (p: ReviewPair): Step[] => {
  const of = { pairId: p.id, listingId: null };
  return [
    ...p.listings.flatMap((l) => {
      const here = { pairId: p.id, listingId: l.id };
      return [
        { question: 'relation', id: l.id, ...here } as const,
        ...(l.prices ?? []).map((o) => ({ question: 'price', id: o.id, ...here }) as const),
      ];
    }),
    { question: 'best', id: p.id, ...of },
    ...(p.headline.state === 'shown' ? [{ question: 'headline', id: p.id, ...of } as const] : []),
  ];
};
export const stepsOf = (sheet: Pick<ReviewSheet, 'pairs'>): Step[] =>
  sheet.pairs.flatMap(stepsOfPair);

/** What a question of this pair is answered with, null for a blank; undefined when it is not shown. */
export function answerIn(pair: ReviewPair, question: Question, id: string): Value | undefined {
  switch (question) {
    case 'relation':
      return pair.listings.find((l) => l.id === id)?.relation;
    case 'listing_note':
      return pair.listings.find((l) => l.id === id)?.note;
    case 'price':
      return pair.listings.flatMap((l) => l.prices ?? []).find((o) => o.id === id)?.answer;
    case 'best':
      return pair.id === id ? pair.bestOffer : undefined;
    case 'pair_note':
      return pair.id === id ? pair.note : undefined;
    case 'headline':
      return pair.id === id && pair.headline.state === 'shown' ? pair.headline.answer : undefined;
  }
}

export const pairOf = (sheet: Pick<ReviewSheet, 'pairs'>, id: string): ReviewPair | undefined =>
  sheet.pairs.find((p) => p.id === id);

export function valueAt(sheet: Pick<ReviewSheet, 'pairs'>, step: Step): Value | undefined {
  const pair = pairOf(sheet, step.pairId);
  return pair === undefined ? undefined : answerIn(pair, step.question, step.id);
}

/** Whether two answers say the same. */
export function sameAnswer(a: Value | undefined, b: Value | undefined): boolean {
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return a === b;
  if (!a.found || !b.found) return a.found === b.found;
  return a.url === b.url && a.decimal === b.decimal && a.currency === b.currency;
}

/** The next question with this answer after this one, those before it last; null when there is none. */
function nextWith(value: Value, sheet: ReviewSheet, after: Step | null): Step | null {
  const steps = stepsOf(sheet);
  const at = steps.findIndex((s) => sameStep(s, after)) + 1;
  const ahead = [...steps.slice(at), ...steps.slice(0, at)];
  return ahead.find((s) => valueAt(sheet, s) === value) ?? null;
}
/** The next one without an answer. One left blank on purpose is none of them. */
export const nextOpen = (sheet: ReviewSheet, after: Step | null) => nextWith(null, sheet, after);
export const nextLeft = (sheet: ReviewSheet, after: Step | null) => nextWith('left', sheet, after);

/** Whether this question is answered yes, no or unclear: of a price or of a first offer. */
export const asksVerdict = (step: Step | null): boolean =>
  step?.question === 'price' || step?.question === 'headline';

/** The same question in a sheet read anew, or the one it hung on when that is not shown now. */
export function placeIn(sheet: ReviewSheet, at: Step | null): Step | null {
  if (at === null) return null;
  const steps = stepsOf(sheet);
  return (
    steps.find((s) => sameStep(s, at)) ??
    steps.find((s) => s.question === 'relation' && s.id === at.listingId) ??
    steps.find((s) => s.question === 'best' && s.id === at.pairId) ??
    nextOpen(sheet, null)
  );
}

/**
 * Whether what this answer opens has been shown: a listing's prices, or that it has none asked about;
 * a pair's headline, or that it has none. It is changed only on purpose then.
 */
export function isSettled(sheet: ReviewSheet, step: Step): boolean {
  const pair = pairOf(sheet, step.pairId);
  if (step.question === 'relation') return (valueAt(sheet, step) ?? null) !== null;
  return step.question === 'best' && pair !== undefined && pair.headline.state !== 'later';
}

/** Nobody sells it, and yet the headline is right: recall would leave such a pair out unsaid. */
export const contradicts = ({ bestOffer, headline }: ReviewPair): boolean =>
  bestOffer?.found === false && headline.state === 'shown' && headline.answer === 'yes';

/** Once every relation and best offer is answered, every price and headline there is, is shown. */
export const isFinished = ({ relations, bestOffers, prices, headlines }: ReviewProgress): boolean =>
  relations.answered === relations.total &&
  bestOffers.answered === bestOffers.total &&
  prices.answered === prices.shown &&
  headlines.answered === headlines.shown;

/** How many are left blank on purpose. */
export const leftIn = ({ prices, headlines }: ReviewProgress): number =>
  prices.left + headlines.left;
/** Whether nothing keeps the file unfinished but what was left blank on purpose. */
export const isAllGiven = (progress: ReviewProgress): boolean => {
  const { prices, headlines } = progress;
  const given = {
    prices: { ...prices, answered: prices.answered + prices.left },
    headlines: { ...headlines, answered: headlines.answered + headlines.left },
  };
  return leftIn(progress) > 0 && isFinished({ ...progress, ...given });
};

/** A best offer as it is typed. */
export interface OfferDraft {
  readonly url: string;
  readonly amount: string;
}
export type OfferProblem =
  | { readonly field: 'url'; readonly why: 'form' | 'long' }
  | { readonly field: 'amount'; readonly why: 'form' | 'decimals' | 'zero' };

/**
 * Why a typed best offer cannot be sent; null when it can. An amount written another way ("1.299,00")
 * is turned down and never turned into one: what it means is the person's to say.
 */
export function offerProblem({ url, amount }: OfferDraft, currency: string): OfferProblem | null {
  const address = url.trim();
  if (address.length > 2_000) return { field: 'url', why: 'long' };
  if (!/^https?:\/\/[^\s/]/.test(address) || !URL.canParse(address)) {
    return { field: 'url', why: 'form' };
  }
  const match = /^(?:0|[1-9]\d*)(?:\.(\d+))?$/.exec(amount.trim());
  if (match === null) return { field: 'amount', why: 'form' };
  const past = (match[1] ?? '').slice(exponentOf(currency) ?? 0);
  if (/[^0]/.test(past)) return { field: 'amount', why: 'decimals' };
  return /[1-9]/.test(amount) ? null : { field: 'amount', why: 'zero' };
}
