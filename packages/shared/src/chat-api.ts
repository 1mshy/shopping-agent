// The chat's confirmation door (S§5.7 "Chat tools", S§5.15): what /api/chat/proposals… answers about
// a watch change the assistant proposed. Everything here is built by code from stored rows; a title
// and a host are text a store wrote, to be shown as text.
//
//   GET  /chat/proposals/:id           ChatProposalCard     200 | 404 | 503
//   POST /chat/proposals/:id/confirm   ChatProposalAnswer   200 | 400 | 404 | 503
//   POST /chat/proposals/:id/dismiss   ChatProposalAnswer   200 | 400 | 404 | 503
//
// A refusal of the request answers `{ error: { code, message } }`.
import { z } from 'zod';
import { Id, Timestamp } from './common.ts';
import { ListingCurrency, MinorUnitCurrency } from './currency.ts';
import { Money } from './money.ts';
import { DropBasisPoints } from './watch-api.ts';

/** The body of a dismissal: an empty object. The path names the proposal. */
export const DecideProposalBody = z.strictObject({});

/**
 * The body of a confirmation. `targetPrice` is the person's answer, and is there exactly when the
 * card asks for one (`asks`): the amount they typed, in the currency asked in, or null for the
 * card's other choice (no target price on a new watch, the present one kept on a change). Asked and
 * not answered, answered and not asked, or in another currency, is a 400 that does nothing.
 */
export const ConfirmProposalBody = z.strictObject({
  targetPrice: Money.extend({ amountMinor: z.int().positive() }).nullable().optional(),
});
export type ConfirmProposalBody = z.infer<typeof ConfirmProposalBody>;

/** The states of a stored proposal. Only `pending` can be confirmed or dismissed. */
export const CHAT_PROPOSAL_STATES = [
  'pending',
  'applying',
  'applied',
  'refused',
  'dismissed',
  'expired',
  'interrupted',
] as const;
export type ChatProposalState = (typeof CHAT_PROPOSAL_STATES)[number];

const said = {
  id: Id,
  /** One plain sentence for the person. */
  message: z.string(),
  /**
   * Set once applied (null too when the record of it is no longer readable). `created`: this
   * proposal made the watch; false for an update, and for a listing already watched.
   * `targetPriceStored`: whether the watch held the target price the person gave once this was
   * done, stored by it or there already; null when they gave none. `target`: the target price the
   * watch held once this was done, null in it for none; null itself when that was not recorded.
   */
  applied: z
    .strictObject({
      watchId: Id,
      created: z.boolean(),
      targetPriceStored: z.boolean().nullable(),
      target: z.strictObject({ price: Money.nullable() }).nullable(),
    })
    .nullable(),
  /** Why it was refused, with nothing written; null unless `refused`. */
  refusalCode: z.string().nullable(),
};

/**
 * What the proposal now is. `applying`: another confirmation is making the change now. `interrupted`
 * and `outcome_unknown`: the change may or may not have been made; it is never tried again. The
 * second is also the answer while the row still says `applying` and the server is not making it.
 */
export const ChatProposalAnswer = z.strictObject({
  ...said,
  result: z.enum([...CHAT_PROPOSAL_STATES, 'outcome_unknown']),
});
export type ChatProposalAnswer = z.infer<typeof ChatProposalAnswer>;

/** What a watch holds that a proposal can change or its card shows. */
const Held = z.strictObject({
  paused: z.boolean(),
  targetPrice: Money.nullable(),
  dropBasisPoints: DropBasisPoints.nullable(),
  restock: z.boolean(),
});

/**
 * Set exactly while a confirmation would apply and needs the person's answer about a target price:
 * the currency an amount is asked in, and what else the watch would hold with one. What it would hold
 * without one is `wouldStore`. No amount is ever suggested.
 */
const Asks = z
  .strictObject({ currency: MinorUnitCurrency, holds: Held.omit({ targetPrice: true }) })
  .nullable();

const CardListing = z.strictObject({
  listingId: Id,
  host: z.string(),
  /** As the store writes it; null until a read names it. */
  title: z.string().nullable(),
  /** The variant followed, as the store names it; null when none is known. */
  variant: z.string().nullable(),
  currency: ListingCurrency,
  /** Its page was confirmed gone. It still counts as followed. */
  gone: z.boolean(),
});
export type ChatCardListing = z.infer<typeof CardListing>;

export const ChatProposalCard = z.strictObject({
  ...said,
  /**
   * As stored. An `applying` that the server is not making any more reads `interrupted` within
   * minutes; `message` already says that it may have been made.
   */
  state: z.enum(CHAT_PROPOSAL_STATES),
  createdAt: Timestamp,
  expiresAt: Timestamp,
  decidedAt: Timestamp.nullable(),
  /**
   * Pending, and a confirmation now would be refused with this code; `message` says why. Null when
   * it would be applied, and once it is not pending. Another moment can give another answer.
   */
  wouldRefuse: z.string().nullable(),
  /** `wouldRefuse` is `watch_changed`: the watch was changed since. */
  stale: z.boolean(),
  /**
   * What was suggested and what would be stored, beside the rows as they are now; null when the
   * proposal is no longer readable. `wouldStore` is set exactly while a confirmation would apply;
   * where the card asks for a target price, it is what the other choice would leave.
   */
  change: z
    .discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('create_watch'),
        /** Whether a target price was suggested: the person is asked for the amount (`asks`). */
        targetPrice: z.enum(['none', 'ask']),
        /**
         * What the watch would hold once this is confirmed now: a watch that already follows the
         * listing at its address stays as it is. Null when it is not pending or would be refused.
         */
        wouldStore: Held.nullable(),
        /** Null too for a listing already watched, whose watch keeps its own target. */
        asks: Asks,
        /** Null when it is no longer a listing of this person's searches or watches. */
        listing: CardListing.nullable(),
        /**
         * The person's watch already at the listing's address, null when there is none: confirming
         * then makes no second one. `tracksListing`: false when it follows another listing there,
         * or has not looked its own up yet.
         */
        watchThere: z
          .strictObject({
            watchId: Id,
            status: z.enum(['active', 'paused', 'archived']),
            tracksListing: z.boolean(),
          })
          .nullable(),
        /** The person's watches that track the listing now, one on a name included. */
        followedBy: z.array(Id),
      }),
      z.strictObject({
        kind: z.literal('update_watch'),
        watchId: Id,
        /** What was suggested, whether or not it can be stored now. */
        suggested: z.strictObject({
          /** True to pause, false to resume, null to leave it. */
          paused: z.boolean().nullable(),
          /** `ask`: another target price, whose amount the person is asked for (`asks`). */
          targetPrice: z.enum(['keep', 'ask', 'clear']),
        }),
        /**
         * What the watch would hold once this is confirmed now. Null when it is not pending or
         * would be refused.
         */
        wouldStore: Held.nullable(),
        asks: Asks,
        /** What the watch held when this was proposed. */
        before: Held,
        /** The watch now; null when there is none. */
        now: Held.extend({
          status: z.enum(['active', 'paused', 'archived']),
          /** What the person called it; null for a watch on a link, which its listings name. */
          name: z.string().nullable(),
          /** The listings it tracks. */
          listings: z.array(CardListing),
        }).nullable(),
      }),
    ])
    .nullable(),
});
export type ChatProposalCard = z.infer<typeof ChatProposalCard>;

/** `busy`: the database was locked, nothing was done, and the request can be sent again. */
export type ChatApiErrorCode = 'invalid' | 'not_found' | 'busy';
export interface ChatApiError {
  readonly error: { readonly code: ChatApiErrorCode; readonly message: string };
}
