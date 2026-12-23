// The chat's conversations and the run that answers in one (S§5.7 "Chat run"): what
// /api/chat/conversations… takes and answers, and the messages of its stream.
//
//   POST   /chat/conversations                 {}            201 CreateConversationResponse | 503
//   GET    /chat/conversations                 SearchListQuery's `limit`, `before`
//                                                            200 ConversationPage | 400
//   GET    /chat/conversations/:id                           200 ConversationResponse | 404 | 503
//   DELETE /chat/conversations/:id                           204 | 404 | 409 | 503
//   POST   /chat/conversations/:id/messages    { text }      201 PostMessageResponse
//                                                            | 400 | 404 | 409 | 503
//   POST   /chat/conversations/:id/cancel      { answers }   200 CancelAnswerResponse | 400 | 404
//   GET    /chat/conversations/:id/events      SSE           200 | 204 | 404 | 429
//
// An assistant's text reaches a client only as segments: the model's words, which code checked for
// figures, and references code filled from stored rows when it answered. A title and a host are text
// a store wrote. Everything here is shown as plain text.
import { z } from 'zod';
import { Id, type Timestamp } from './common.ts';
import type { Money } from './money.ts';
import type { Availability, Condition, MatchRelation } from './vocab.ts';
import type { WatchStatus } from './watch-api.ts';

/** The longest message a person can post, in characters (code points). */
export const CHAT_MESSAGE_MAX_CHARACTERS = 8_000;

/** POST /chat/conversations. */
export const NoFieldsBody = z.strictObject({});

/**
 * POST …/messages: what the person typed, 1 to 8,000 characters, not all white space, no NUL. The
 * route also refuses, with the same 400, one in which no character is visible.
 */
export const PostMessageBody = z.strictObject({
  text: z
    .string()
    .refine((t) => t.trim() !== '', 'only white space')
    .refine((t) => [...t].length <= CHAT_MESSAGE_MAX_CHARACTERS, 'at most 8,000 characters')
    .refine((t) => !t.includes('\0'), 'no NUL'),
});
export type PostMessageBody = z.infer<typeof PostMessageBody>;

/** POST …/cancel: which answer to stop, by the id `AnswerInProgress` gives. */
export const CancelAnswerBody = z.strictObject({ answers: Id });
export type CancelAnswerBody = z.infer<typeof CancelAnswerBody>;

export interface CreateConversationResponse {
  readonly conversationId: number;
}

export interface ConversationListItem {
  readonly id: number;
  readonly createdAt: Timestamp;
  /** The start of the person's first message on one line; null while nothing was said. */
  readonly preview: string | null;
}

export interface ConversationPage {
  readonly items: readonly ConversationListItem[];
  /** Pass as `before` for the next page; null on the last page. */
  readonly next: number | null;
}

/** What a placeholder of a reply can stand for. */
export const CHAT_REFERENCE_KINDS = [
  'listing',
  'store',
  'price',
  'headline',
  'watch',
  'proposal',
] as const;
export type ChatReferenceKind = (typeof CHAT_REFERENCE_KINDS)[number];

/** A stored listing as a reference names it; `title` is null until a read named it. */
export interface ChatListingName {
  readonly listingId: number;
  readonly title: string | null;
  readonly host: string;
}

/** One read of a listing's page, as its row holds it for good. */
export interface ChatRead {
  /** Null when it gave no price, or one in no known currency. */
  readonly price: Money | null;
  readonly readAt: Timestamp;
  readonly availability: Availability;
  /**
   * As the search that made the read stored it: the first condition any read of the page had stated
   * by then, `unknown` when none had. Null when it is not recorded, as for a watch's own read.
   */
  readonly condition: Condition | null;
}

/** What a search made of a listing, as its result held it when the reply was checked. */
export interface ChatJudged {
  readonly searchId: number;
  /** What it is to the product that search looked for; `unknown`: that was not decided. */
  readonly relation: MatchRelation;
  /** Why it was set apart there; null when it was not, which is no sign that nothing is wrong. */
  readonly apart:
    | 'invalid_listing'
    | 'blocked_store'
    | 'not_the_product'
    | 'other_currency'
    | 'over_budget'
    | 'condition_not_asked'
    | 'outlier'
    | null;
  /** The class of condition word its title carried there, whatever its page stated. */
  readonly titleCondition: 'for_parts' | 'used' | 'refurbished' | 'open_box' | null;
  /** Whether that search judged the read shown beside this; false when it judged another. */
  readonly sameRead: boolean;
}

/**
 * What a price is a price of, from stored rows, so that a view never shows a price without it: the
 * words around a price are the model's and may name another product. `read` and `judged` are what the
 * reply was written from and stay so; `now` is so today. `title` is the first a read gave.
 */
export interface ChatPriced extends ChatListingName {
  /** False on a reply stored before this was kept: `read` and `judged` are then not known. */
  readonly kept: boolean;
  /** Null, when kept: the listing was shown with no price. */
  readonly read: ChatRead | null;
  /** Null, when kept: no search of the person's held the listing. */
  readonly judged: ChatJudged | null;
  readonly now: {
    /** Its page is gone: the price is one that can no longer be had. */
    readonly gone: boolean;
  };
}

export type ChatSegment =
  /** The model's words. They hold no figure; a claim made in words is not checked. */
  | { readonly kind: 'text'; readonly text: string }
  | ({ readonly kind: 'listing' } & ChatListingName)
  | { readonly kind: 'store'; readonly listingId: number; readonly host: string }
  /** The price the reply was written from: not the lowest, nor of the product the words name. */
  | ({ readonly kind: 'price' } & ChatPriced)
  | {
      /** The offer the search core put first. */
      readonly kind: 'headline';
      readonly searchId: number;
      readonly offer: ChatPriced | null;
      /**
       * Set exactly when there is no offer. `no_result`: the search had stored no ranked result;
       * `not_kept`: the reply is from before what it was written from was kept.
       */
      readonly noneBecause: 'no_listings' | 'none_qualifies' | 'no_result' | 'not_kept' | null;
    }
  | {
      readonly kind: 'watch';
      readonly watchId: number;
      /** What a name watch looks for; null for a link watch, which its listing names. */
      readonly name: string | null;
      readonly status: WatchStatus;
      /** The first listing it tracks. */
      readonly listing: ChatListingName | null;
    }
  | {
      readonly kind: 'proposal';
      readonly proposalId: number;
      /** Null when what is stored is no longer a proposal this version reads. */
      readonly change: 'create_watch' | 'update_watch' | null;
      readonly state: ConversationProposal['state'];
    }
  /** It is no longer among the person's own (a deleted watch's listing). */
  | { readonly kind: 'missing'; readonly of: ChatReferenceKind; readonly id: number };

export interface ConversationProposal {
  readonly id: number;
  readonly state:
    | 'pending'
    | 'applying'
    | 'applied'
    | 'refused'
    | 'dismissed'
    | 'expired'
    | 'interrupted';
}

interface Said {
  readonly id: number;
  readonly seq: number;
  readonly createdAt: Timestamp;
}

export type ConversationMessage =
  | (Said & {
      readonly author: 'user';
      readonly text: string;
      /**
       * `none`: it was not answered and nothing is answering it (the server stopped, or the reply
       * could not be stored). Why is not known, nor which searches were started for it.
       */
      readonly reply: 'stored' | 'running' | 'none';
    })
  | (Said & {
      readonly author: 'assistant';
      readonly segments: readonly ChatSegment[];
      /** The searches its run started and the changes it proposed, from the tools' own records. */
      readonly refs: {
        readonly searchRunIds: readonly number[];
        readonly proposalIds: readonly number[];
      };
    });

/** The run in progress in a conversation: the id of the person's message it answers. */
export interface AnswerInProgress {
  readonly answers: number;
}

export interface ConversationResponse {
  readonly id: number;
  readonly messages: readonly ConversationMessage[];
  readonly proposals: readonly ConversationProposal[];
  readonly run: AnswerInProgress | null;
}

export interface PostMessageResponse {
  readonly message: Extract<ConversationMessage, { author: 'user' }>;
  /** Follow it on `GET …/events`. */
  readonly run: AnswerInProgress;
}

/**
 * `ok`: the answer named was stopped, now or before: the message stored for it is the one that says
 * so, whatever the model still answered (none is stored when the conversation was deleted, or the
 * database stayed locked). False when its message is stored already, or no answer of this
 * conversation has that id; nothing was stopped.
 */
export interface CancelAnswerResponse {
  readonly ok: boolean;
}

/** The `data:` of a `block` message: all there is to show of the run, never a part of it. */
export const AnswerProgress = z.strictObject({
  answers: Id,
  /** The tools called so far, in order. */
  tools: z.array(
    z.strictObject({
      name: z.string(),
      state: z.enum(['running', 'done', 'refused']),
      /** The search it started, which has a stream of its own. */
      searchRunId: Id.nullable(),
      proposalId: Id.nullable(),
    }),
  ),
});
export type AnswerProgress = z.infer<typeof AnswerProgress>;

/** The `data:` of the `end` message: the stored reply, or null when none could be stored. */
export const AnswerEnd = z.strictObject({ messageId: Id.nullable() });
export type AnswerEnd = z.infer<typeof AnswerEnd>;

export const CONVERSATION_ERROR_CODES = [
  'invalid',
  'not_found',
  /** 409 on a delete: a change proposed in it is being applied. */
  'applying',
  /** 409: an answer is in progress; 503: the database was locked. Nothing was saved. */
  'busy',
  'too_many_streams',
] as const;
export interface ConversationError {
  readonly error: {
    readonly code: (typeof CONVERSATION_ERROR_CODES)[number];
    readonly message: string;
  };
}
