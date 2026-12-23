// What the confirmation door says to the person (S§5.7 "Chat tools"): one plain sentence for each
// way a proposal can stand, all of them here. A refusal's own `hint` was written for a model and is
// never sent; its code is, and this file has the words for it.
import type { ChatProposalAnswer } from '@agentic-dasher/shared';
import type { WatchErrorCode } from '../watches/service.ts';
import { changesWatch, type WatchProposal } from './proposals.ts';
import type { ProposalOutcome, StoredProposal } from './store.ts';

/** The change may or may not have been made, and is never tried again. */
export const MAYBE_MADE = 'This may have been made. Check your watches.';

const NOT_DONE = 'This could not be done. Nothing was changed.';
const CANNOT_CONFIRM = 'This can no longer be confirmed.';

/**
 * Every code `applyProposal` refuses with: the watch service's, and those of the chat's checks. A
 * refusal is final, and is read later too: each says what was so then, and never to try again.
 */
export const REFUSED_WORDS: Readonly<
  Record<
    WatchErrorCode | 'watch_changed' | 'listing_not_watchable' | 'watch_lookup_pending',
    string
  >
> = {
  watch_changed:
    'The watch, or what it follows, changed after this was suggested, so nothing was done.',
  archived: 'This watch was deleted. Nothing was changed.',
  not_found: 'What this was about is no longer among your watches or searches.',
  currency_mismatch:
    'The prices there were not all in one currency, or the target price was in another. Nothing was changed.',
  no_currency_yet: 'It was not clear which currency its prices are in. Nothing was changed.',
  listing_not_watchable:
    'This exact listing could not be watched, so this suggestion is used up. If you already watch its page, open that watch to choose what it follows.',
  watch_lookup_pending:
    'A watch on this was still being set up, so this suggestion is used up. Once that watch is ready, ask the assistant again.',
  market_not_set:
    'Your country was not set, so this suggestion is used up. Set it in Settings, then ask the assistant again.',
  target_not_positive: 'A target price must be greater than zero. Nothing was changed.',
  drop_out_of_range: NOT_DONE,
  cooldown_too_short: NOT_DONE,
  not_one_link_or_name: NOT_DONE,
  not_an_http_link: NOT_DONE,
  invalid: NOT_DONE,
};

export function refusedWords(code: string | null): string {
  return code !== null && Object.hasOwn(REFUSED_WORDS, code)
    ? REFUSED_WORDS[code as keyof typeof REFUSED_WORDS]
    : NOT_DONE;
}

/**
 * What the card of a pending suggestion says while confirming it could only be refused, for the same
 * codes: why, in the present, since nothing was tried yet.
 */
export const CANNOT_CONFIRM_WORDS: Readonly<Record<keyof typeof REFUSED_WORDS, string>> = {
  watch_changed:
    'This can no longer be confirmed: the watch, or what it follows, changed after this was suggested.',
  archived: 'This can no longer be confirmed: the watch was deleted.',
  not_found:
    'This can no longer be confirmed: what it was about is not among your watches or searches.',
  currency_mismatch:
    'This cannot be confirmed now: a price there was last seen in another currency, so it is not clear which one a target price would be in.',
  no_currency_yet:
    'This can no longer be confirmed: it is not clear which currency the prices there are in.',
  listing_not_watchable:
    'This can no longer be confirmed: this exact listing cannot be watched from here. If you already watch its page, open that watch to choose what it follows.',
  watch_lookup_pending:
    'This cannot be confirmed yet: a watch on this is still being set up. Look again once that watch is ready.',
  market_not_set:
    'This cannot be confirmed yet: your country is not set. Set it in Settings first.',
  target_not_positive: 'This cannot be confirmed: a target price must be greater than zero.',
  drop_out_of_range: CANNOT_CONFIRM,
  cooldown_too_short: CANNOT_CONFIRM,
  not_one_link_or_name: CANNOT_CONFIRM,
  not_an_http_link: CANNOT_CONFIRM,
  invalid: CANNOT_CONFIRM,
};

export function cannotConfirmWords(code: string): string {
  return Object.hasOwn(CANNOT_CONFIRM_WORDS, code)
    ? CANNOT_CONFIRM_WORDS[code as keyof typeof CANNOT_CONFIRM_WORDS]
    : CANNOT_CONFIRM;
}

type Done = Extract<ProposalOutcome, { watchId: number }>;
const DONE = 'This was done.';

function appliedWords(p: WatchProposal | null, done: Done | null) {
  if (p === null || done === null) return DONE;
  if (p.kind === 'update_watch') {
    // Asked for a target price by a version that did not record what the watch then held.
    if (p.targetPrice.change === 'ask' && done.target === undefined) return DONE;
    return changesWatch(p, done.target?.price ?? null)
      ? 'The watch was changed.'
      : 'The watch was already set this way.';
  }
  if (done.created) return 'The watch was added.';
  return done.targetPriceStored === false
    ? 'You already watch this. Its settings were kept, and the target price was not stored.'
    : 'You already watch this. It was left as it was.';
}

const STATE_WORDS = {
  pending: 'Nothing has changed yet: confirm this or dismiss it.',
  applying: 'This is being done now.',
  dismissed: 'You dismissed this. Nothing was changed.',
  expired: 'This can no longer be confirmed. Nothing was changed.',
  interrupted: MAYBE_MADE,
} as const;

/**
 * Whether the row says a change is being made that this process is not making: it gave up on it, or
 * another process claimed it (one that is gone, after a restart). How it ends cannot be said.
 */
const inDoubt = (p: StoredProposal, held: boolean) => p.state === 'applying' && !held;

/**
 * What a stored proposal's state means to the person; `held`: this process is applying it.
 * `wouldRefuse`: for a pending one only, the code a confirmation would be refused with now.
 */
export function saidOf(
  p: StoredProposal,
  held: boolean,
  wouldRefuse: string | null = null,
): Omit<ChatProposalAnswer, 'result'> {
  const { id, state, outcome } = p;
  const done = outcome !== null && 'watchId' in outcome ? outcome : null;
  const applied = done && { ...done, target: done.target ?? null };
  const refusalCode = outcome !== null && 'refusalCode' in outcome ? outcome.refusalCode : null;
  const message =
    state === 'applied'
      ? appliedWords(p.proposal, done)
      : state === 'refused'
        ? refusedWords(refusalCode)
        : inDoubt(p, held)
          ? MAYBE_MADE
          : wouldRefuse !== null
            ? cannotConfirmWords(wouldRefuse)
            : STATE_WORDS[state];
  return { id, message, applied, refusalCode };
}

/** The answer to a confirmation or a dismissal: what the proposal now is. */
export const answerOf = (p: StoredProposal, held: boolean): ChatProposalAnswer => ({
  ...saidOf(p, held),
  result: inDoubt(p, held) ? 'outcome_unknown' : p.state,
});
