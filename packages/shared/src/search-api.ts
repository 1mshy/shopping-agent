// The search API (S§5.6, S§5.12): what /api/search… takes and answers, and how a client reads one
// message of the progress stream back into a StreamEvent. The server validates every body,
// parameter and query with these schemas, and the web client imports the same ones. A refusal
// answers `{ error: { code, message } }`: a code and a fixed sentence, never an error's text.
import { z } from 'zod';
import { Id, type Timestamp } from './common.ts';
import type { CoverageRecord } from './coverage.ts';
import type { SearchIntent } from './intent.ts';
import type { Money } from './money.ts';
import {
  CLARIFY_CHIP_FIELDS,
  ONE_CURRENCY_ISSUE,
  oneMedianCurrency,
  StreamEvent,
} from './stream.ts';
import { type SearchOrigin, SearchRunStatus } from './vocab.ts';

/** The longest input in code points: what the search's input decision takes (core intake). */
export const SEARCH_INPUT_MAX_CHARACTERS = 1_000;

/** POST /search: what the person typed, a name, a link or a barcode. */
export const StartSearchBody = z.strictObject({
  input: z
    .string()
    .max(4 * SEARCH_INPUT_MAX_CHARACTERS)
    .refine((s) => [...s].length <= SEARCH_INPUT_MAX_CHARACTERS, 'at most 1,000 characters'),
});
export type StartSearchBody = z.infer<typeof StartSearchBody>;

/** 201 of POST /search and of POST /search/:id/refine. */
export const StartSearchResponse = z.strictObject({
  searchRunId: Id,
  status: z.enum(['running', 'queued']),
});
export type StartSearchResponse = z.infer<typeof StartSearchResponse>;

/** POST /search/:id/refine: an attribute and a value exactly as the run's chip offered them. */
export const RefineSearchBody = z.strictObject({
  attribute: z.string().min(1).max(200),
  value: z.string().min(1).max(200),
});
export type RefineSearchBody = z.infer<typeof RefineSearchBody>;

/** POST /search/:id/cancel: `ok` when this asked the run to stop; the run's status either way. */
export const CancelSearchResponse = z.strictObject({
  ok: z.boolean(),
  status: SearchRunStatus.nullable(),
});
export type CancelSearchResponse = z.infer<typeof CancelSearchResponse>;

const decimal = (max: number) => z.string().regex(new RegExp(`^(0|[1-9][0-9]{0,${max}})$`));

/** GET /search: at most `limit` runs (default 20) older than the run id `before`. */
export const SearchListQuery = z.strictObject({
  limit: decimal(2)
    .transform(Number)
    .refine((n) => n >= 1 && n <= 100, 'from 1 to 100')
    .optional(),
  before: decimal(15)
    .transform(Number)
    .refine((n) => n >= 1 && Number.isSafeInteger(n), 'a run id')
    .optional(),
});
export type SearchListQuery = z.infer<typeof SearchListQuery>;

/** `Last-Event-ID`, or `?after=`: the last seq the client holds, a non-negative integer. */
export const EventCursor = decimal(15)
  .transform(Number)
  .refine((n) => Number.isSafeInteger(n), 'a safe integer');

/**
 * Why the chip asked nothing; the last two are `clarifyChip`'s refusals (logged). The chip decides
 * over the options a refine can take (P2-F5): `options_too_long`, fewer than two of the chosen
 * attribute's values can be a must-have of the stored intent (by SearchIntent's must-have schema:
 * at most 64 characters, no currency or percent sign, not empty), and a value is never cut;
 * `not_refinable`, no value of it could be one, as the attribute's name is refused as a must-have
 * or the intent holds no room for another.
 */
export const CLARIFY_SILENT_REASONS = [
  'no_open_split',
  'spread_under_threshold',
  'attribute_names_differ',
  'step_too_large',
  'options_too_long',
  'not_refinable',
  'invalid_intent',
  'invalid_input',
] as const;

/** The chip's decision as the stored result keeps it (S§5.4): what it offered, or why none. */
export const ClarifyRecord = z.discriminatedUnion('ask', [
  z
    .strictObject({ ask: z.literal(true), ...CLARIFY_CHIP_FIELDS })
    .refine(oneMedianCurrency, ONE_CURRENCY_ISSUE),
  z.strictObject({ ask: z.literal(false), reason: z.enum(CLARIFY_SILENT_REASONS) }),
]);
export type ClarifyRecord = z.infer<typeof ClarifyRecord>;

/**
 * A run's stored result as GET /search/:id shows it. `result` is packages/core's SearchResult,
 * as stored (rows this run's reads wrote; no Catalog-derived field). A failure is its code and a
 * fixed sentence.
 */
export type StoredResultView =
  | {
      readonly kind: 'ranked';
      readonly result: unknown;
      readonly rulesOnly: boolean;
      readonly clarify: ClarifyRecord | null;
    }
  | { readonly kind: 'not_started' }
  | {
      readonly kind: 'failed';
      readonly code: 'crashed' | 'interrupted';
      readonly message: string;
    };

/** GET /search/:id. `refines`: the run whose chip this run answered, or null. */
export interface SearchRunResponse {
  readonly id: number;
  readonly status: SearchRunStatus;
  readonly input: string | null;
  readonly market: { country: string; currency: string; language: string } | null;
  readonly intent: SearchIntent | null;
  readonly coverage: CoverageRecord | null;
  readonly result: StoredResultView | null;
  readonly createdAt: Timestamp | null;
  readonly endedAt: Timestamp | null;
  readonly cancelRequestedAt: Timestamp | null;
  readonly refines: number | null;
  /**
   * Whose words `input` is: the person's, or a chat's assistant's. A refined run keeps the input
   * and so the origin of the run it refines, whoever asked for it. Null when what is stored is no
   * origin this version knows.
   */
  readonly origin: SearchOrigin | null;
}

/** One run of GET /search, newest first; `headline` when its result has one. */
export interface SearchListItem {
  readonly id: number;
  readonly input: string | null;
  readonly status: SearchRunStatus;
  readonly createdAt: Timestamp | null;
  readonly endedAt: Timestamp | null;
  readonly headline: { readonly price: Money; readonly host: string } | null;
  /** Whose words `input` is, as `SearchRunResponse` has it. */
  readonly origin: SearchOrigin | null;
}

export interface SearchListPage {
  readonly items: readonly SearchListItem[];
  /** Pass as `before` for the next page; null on the last page. */
  readonly next: number | null;
}

export const SEARCH_API_ERROR_CODES = [
  'invalid',
  'invalid_input',
  'not_found',
  'not_offered',
  'market_not_set',
  'market_changed',
  'too_many_streams',
  'busy',
  'storage_failed',
] as const;
export type SearchApiErrorCode = (typeof SEARCH_API_ERROR_CODES)[number];

export interface SearchApiError {
  readonly error: { readonly code: SearchApiErrorCode; readonly message: string };
}

/**
 * One SSE message of GET /search/:id/events as a StreamEvent, or null when it is not one: `id:`
 * is its seq, `event:` its kind, and `data:` the rest of it (no `event` or `seq` of its own).
 */
export function streamEventOf(event: string, id: string, data: string): StreamEvent | null {
  const seq = EventCursor.safeParse(id);
  let payload: unknown;
  try {
    payload = JSON.parse(data);
  } catch {
    return null;
  }
  if (!seq.success || typeof payload !== 'object' || payload === null) return null;
  if ('event' in payload || 'seq' in payload) return null;
  const parsed = StreamEvent.safeParse({ event, seq: seq.data, ...payload });
  return parsed.success ? parsed.data : null;
}
