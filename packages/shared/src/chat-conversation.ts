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
// a store wrote, and what a search looked for (`ConversationSearch`) is the model's, checked for no
// figure. Everything here is shown as plain text.
import { z } from 'zod';
import { Id, type Timestamp } from './common.ts';
import type { Money } from './money.ts';
import type { Availability, Condition, MatchRelation, SearchRunStatus } from './vocab.ts';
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
  // Of a search of the conversation's: what it looked for, and its counts.
  'asked',
  'shops',
  'qualified',
  'found',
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
   * As the search that made the read stored it: what this read stated, or, where it stated none, what
   * a read of the page had stated last by then, `unknown` when none had (in a result stored before
   * P2-C3, the first the listing had adopted). Null when it is not recorded, as for a watch's own read.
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
  /**
   * What other searches of the person's had said otherwise of the listing when the reply was checked,
   * newest first: `judged` is one search's word, and that may have looked for another product than the
   * words speak of. Absent where none had, and where this was not kept.
   */
  readonly alsoJudged?: readonly ChatJudged[];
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
  /**
   * The query a search ran with, as the model wrote it. A word in it that holds a digit, or is a
   * number word, is one the person typed in this conversation (S§5.7).
   */
  | { readonly kind: 'asked'; readonly searchId: number; readonly name: string }
  | {
      /** A count of a search's, from its stored rows. It is shown with its noun, never bare. */
      readonly kind: 'count';
      readonly searchId: number;
      /**
       * `shops`: stores whose pages the search finished reading; `qualified`: those with an offer
       * that qualified for its headline; `found`: listings in its result, those set apart too.
       */
      readonly of: 'shops' | 'qualified' | 'found';
      readonly count: number;
    }
  /** It is no longer among the person's own (a deleted watch's listing). */
  | { readonly kind: 'missing'; readonly of: ChatReferenceKind; readonly id: number };

/** A search that an answer's run started, as its stored row has it now. */
export interface ConversationSearch {
  readonly id: number;
  /** What it searched for, as the model wrote it: any words. Null where the row has none. */
  readonly query: string | null;
  /**
   * Whose wording that is: the person's, where it stands so in one message typed before the search;
   * the assistant's, where a word of it was not typed. Null where neither is certain.
   */
  readonly wording: 'person' | 'assistant' | null;
  readonly status: SearchRunStatus;
  /** It ended with a result in which no listing stands. */
  readonly foundNone: boolean;
}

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

/**
 * Every way an answer can end without a reply of the model's to show: the app then says so in a fixed
 * sentence of its own.
 */
export const CHAT_ENDINGS = [
  /** No model is switched on for the chat. */
  'no_endpoint',
  'key_unreadable',
  /** The model takes no tools, which the chat needs. */
  'no_tools',
  /** At the model's prices one answer could cost more than it may, so it was not asked. */
  'too_dear',
  /** The model failed several times in a row and is not asked for a few minutes. */
  'breaker_open',
  'model_failed',
  /** The model declined. */
  'refused',
  /** It gave no usable reply: empty, cut short, or none after calls that could not be run. */
  'no_answer',
  /** These four: there was a reply, and the check left it out whole. */
  'figures',
  'price_touched',
  'malformed',
  'too_many',
  'deadline',
  /** Another limit of one answer: its turns, tokens or money. */
  'budget',
  /** The person stopped it. */
  'cancelled',
  'server_stopped',
  /** An error of the server's own. */
  'crashed',
] as const;
export type ChatEnding = (typeof CHAT_ENDINGS)[number];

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
      /**
       * Whose words the segments are. Null, and only null: the model's own, in a reply that passed
       * the check. A code: the app's fixed sentence for that ending. `not_recorded`: not known, as on
       * a message stored before this was kept.
       */
      readonly ending: ChatEnding | 'not_recorded' | null;
      /** The searches its run started and the changes it proposed, from the tools' own records. */
      readonly refs: {
        readonly searchRunIds: readonly number[];
        readonly proposalIds: readonly number[];
      };
      /** Those of `refs.searchRunIds` that are still the profile's, in that order. */
      readonly searches: readonly ConversationSearch[];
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
 * so, whatever the model still answered (none is stored when the conversation was deleted, the
 * database stayed locked or failed, or the server stopped first). False when its message is stored
 * already, or no answer of this conversation has that id; nothing was stopped.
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
  /** 409 on a message: an answer of the profile's is in progress. Nothing was saved. */
  'answering',
  /** 503: the database was locked, or the server is stopping. Nothing was saved. */
  'busy',
  'too_many_streams',
] as const;
export interface ConversationError {
  readonly error:
    | {
        readonly code: Exclude<(typeof CONVERSATION_ERROR_CODES)[number], 'answering'>;
        readonly message: string;
      }
    | {
        readonly code: 'answering';
        readonly message: string;
        /**
         * The profile's conversation being answered, which may be another than the one written to. A
         * read of it is 404 when it was deleted and its answer is still ending.
         */
        readonly conversationId: number;
      };
}
