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

/** POST …/messages: what the person typed, 1 to 8,000 characters, not all white space, no NUL. */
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

/** A price as last read; both null when no price in a known currency is stored. */
export interface ChatPriceRead {
  readonly price: Money | null;
  readonly readAt: Timestamp | null;
}

/**
 * What a price is a price of, from stored rows, so that a view never shows a price without it: the
 * words around a price are the model's and may name another product. "The search" below is the
 * newest one that found the listing; for a headline, the search it heads. What it says is of that
 * search, also where a watch has read the price since.
 */
export interface ChatPriced extends ChatListingName, ChatPriceRead {
  /**
   * The first condition a read of its page stated, not what the page says now: a later one is not
   * stored. `unknown` when none did.
   */
  readonly condition: Condition;
  /**
   * The class of condition word its title carried in the search, else the one in `title`, whatever
   * its page states. `title` is the first a read gave, so this can say what `title` does not.
   */
  readonly titleCondition: 'for_parts' | 'used' | 'refurbished' | 'open_box' | null;
  /**
   * What it is to the product the search looked for, which may be another than the words name;
   * `unknown` when that was not decided, null when only a watch knows the listing.
   */
  readonly relation: MatchRelation | null;
  /** As the search read it; null when it read none, or when only a watch knows the listing. */
  readonly availability: Availability | null;
  /**
   * Why the search set it apart; null when it did not, or when only a watch knows the listing. A
   * newer search that did not set it apart clears it, also one with too few offers to judge by.
   */
  readonly apart:
    | 'invalid_listing'
    | 'blocked_store'
    | 'not_the_product'
    | 'other_currency'
    | 'over_budget'
    | 'condition_not_asked'
    | 'outlier'
    | null;
  /** Its page is gone: the price is the last one read, not one that can be had. */
  readonly gone: boolean;
}

export type ChatSegment =
  /** The model's words. They hold no figure; a claim made in words is not checked. */
  | { readonly kind: 'text'; readonly text: string }
  | ({ readonly kind: 'listing' } & ChatListingName)
  | { readonly kind: 'store'; readonly listingId: number; readonly host: string }
  /** The price last read for that listing: not the lowest, nor of the product the words name. */
  | ({ readonly kind: 'price' } & ChatPriced)
  | {
      /** The offer the search core put first. */
      readonly kind: 'headline';
      readonly searchId: number;
      readonly offer: ChatPriced | null;
      /** Set exactly when there is no offer; `no_result`: the search stored no ranked result. */
      readonly noneBecause: 'no_listings' | 'none_qualifies' | 'no_result' | null;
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
 * `ok`: the answer named is in progress and was asked to stop, now or before. False when it is not:
 * it is over, or no answer of this conversation has that id; nothing was stopped.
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
