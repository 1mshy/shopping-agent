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
import { ListingCurrency } from './currency.ts';
import { Money } from './money.ts';
import { DropBasisPoints } from './watch-api.ts';

/** The body of a confirmation and of a dismissal: an empty object. The path names the proposal. */
export const DecideProposalBody = z.strictObject({});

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
   * `targetPriceStored`: whether its target price is what the watch holds; null when it set none.
   */
  applied: z
    .strictObject({ watchId: Id, created: z.boolean(), targetPriceStored: z.boolean().nullable() })
    .nullable(),
  /** Why it was refused, with nothing written; null unless `refused`. */
  refusalCode: z.string().nullable(),
};

/**
 * What the proposal now is. `applying`: another confirmation is making the change. `interrupted`
 * and `outcome_unknown`: the change may or may not have been made; it is never tried again.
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

const CardListing = z.strictObject({
  listingId: Id,
  host: z.string(),
  /** As the store writes it; null until a read names it. */
  title: z.string().nullable(),
  /** The variant followed, as the store names it; null when none is known. */
  variant: z.string().nullable(),
  currency: ListingCurrency,
});
export type ChatCardListing = z.infer<typeof CardListing>;

export const ChatProposalCard = z.strictObject({
  ...said,
  state: z.enum(CHAT_PROPOSAL_STATES),
  createdAt: Timestamp,
  expiresAt: Timestamp,
  decidedAt: Timestamp.nullable(),
  /** Pending, and a confirmation now would be refused: the watch was changed since. */
  stale: z.boolean(),
  /** What would be stored, beside the rows as they are now; null when it is no longer readable. */
  change: z
    .discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('create_watch'),
        wouldStore: Held,
        /** Null when it is no longer a listing of this person's searches or watches. */
        listing: CardListing.nullable(),
        /** The person's watches that track the listing now. */
        followedBy: z.array(Id),
      }),
      z.strictObject({
        kind: z.literal('update_watch'),
        watchId: Id,
        wouldStore: Held,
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
