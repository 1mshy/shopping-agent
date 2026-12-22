// What the confirmation door says to the person (S§5.7 "Chat tools"): one plain sentence for each
// way a proposal can stand, all of them here. A refusal's own `hint` was written for a model and is
// never sent; its code is, and this file has the words for it.
import type { ChatProposalAnswer } from '@agentic-dasher/shared';
import type { WatchErrorCode } from '../watches/service.ts';
import type { ProposalOutcome, StoredProposal } from './store.ts';

/** The change may or may not have been made, and is never tried again. */
export const MAYBE_MADE = 'This may have been made. Check your watches.';

const NOT_DONE = 'This could not be done. Nothing was changed.';

/** Every code `applyProposal` refuses with: the watch service's, and those of the chat's checks. */
export const REFUSED_WORDS: Readonly<
  Record<
    WatchErrorCode | 'watch_changed' | 'listing_not_watchable' | 'watch_lookup_pending',
    string
  >
> = {
  watch_changed: 'The watch was changed after this was suggested, so it was left as it is.',
  archived: 'This watch was deleted. Nothing was changed.',
  not_found: 'What this was about is no longer among your watches or searches.',
  currency_mismatch: 'The target price is not in the currency used there now. Nothing was changed.',
  no_currency_yet: 'No price has been read yet, so a target price cannot be set.',
  listing_not_watchable: 'This listing cannot be watched from the chat. Paste its link in Watches.',
  watch_lookup_pending: 'A watch on this is still being set up. Try again shortly.',
  market_not_set: 'Set your country in Settings first. Nothing was changed.',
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

type Done = Extract<ProposalOutcome, { watchId: number }>;

function appliedWords(kind: 'create_watch' | 'update_watch' | undefined, done: Done | null) {
  if (kind === undefined || done === null) return 'This was done.';
  if (kind === 'update_watch') return 'The watch was changed.';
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

/** What a stored proposal's state means to the person, for its card and for an answer. */
export function saidOf(p: StoredProposal): Omit<ChatProposalAnswer, 'result'> {
  const { id, state, outcome } = p;
  const applied = outcome !== null && 'watchId' in outcome ? outcome : null;
  const refusalCode = outcome !== null && 'refusalCode' in outcome ? outcome.refusalCode : null;
  const message =
    state === 'applied'
      ? appliedWords(p.proposal?.kind, applied)
      : state === 'refused'
        ? refusedWords(refusalCode)
        : STATE_WORDS[state];
  return { id, message, applied, refusalCode };
}
