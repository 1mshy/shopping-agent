// Typed failure (S§5.7): everything a wire can do wrong comes back as a value, never as an
// exception. The kind fixes whether the harness may retry within the run's deadline and whether
// the failure counts against the endpoint's circuit breaker (3 consecutive, 300 s), so adapters
// cannot disagree. A refusal is not a failure: it is a stop outcome of a reply (seam.ts).
import type { EndpointKey } from './key.ts';
import type { Usage } from './seam.ts';

export const WIRE_FAILURE_KINDS = [
  'rate_limited',
  'overloaded',
  'server_error',
  'auth',
  'bad_request',
  'not_found',
  'timeout',
  'aborted',
  'network',
  'invalid_response',
  'unsupported',
] as const;
export type WireFailureKind = (typeof WIRE_FAILURE_KINDS)[number];

/**
 * Whether a failed request made no connection: refused, reset or lost before any answer, or a name
 * that does not resolve. With a status the server was reached, whatever happened to the body after
 * it, and a timeout says that a server is slow or silent, not that there is none.
 */
export const madeNoConnection = (kind: WireFailureKind, status: number | null): boolean =>
  kind === 'network' && status === null;

interface FailurePolicy {
  readonly retryable: boolean;
  readonly countsForBreaker: boolean;
}

/**
 * - `rate_limited` (429): retried within the deadline, honouring `retryAfterMs`. It does not count
 *   for the breaker: its `retry-after` governs it, and a burst of 429s from concurrent calls must
 *   not close a working endpoint for 300 s.
 * - `overloaded` (529, 503): retried, honouring `retryAfterMs`. `server_error` (500, 502, 504,
 *   408, any other 5xx): retried.
 * - `auth` (401, 402, 403) and `not_found` (404: an unknown model or a wrong base URL): fail at
 *   once and count, since the endpoint is unusable until the owner fixes it.
 * - `bad_request` (400, 413, 422, any other 4xx): fails at once; the request was wrong, not the
 *   endpoint.
 * - `timeout`: the request's deadline passed. Nothing is left to retry in; a slow endpoint counts.
 * - `aborted`: the caller's AbortSignal fired. Not the endpoint's doing.
 * - `network`: DNS, refused or reset connection. Retried.
 * - `invalid_response`: a body that is empty, unparseable, cut short or a bare `[]`, a status
 *   below 400 that is not a reply, or an error of an unknown type inside a 2xx stream. Retried.
 * - `unsupported`: the request asks for what this wire or endpoint cannot do (a `json_object`
 *   rung where there is none); nothing was sent. The ladder steps down instead.
 *
 * The breaker counts once per call, not per attempt: a call retried three times and failing is
 * one failure, counted by the kind of its last attempt. The harness honours this.
 */
export const WIRE_FAILURE_POLICY: { readonly [K in WireFailureKind]: FailurePolicy } = {
  rate_limited: { retryable: true, countsForBreaker: false },
  overloaded: { retryable: true, countsForBreaker: true },
  server_error: { retryable: true, countsForBreaker: true },
  auth: { retryable: false, countsForBreaker: true },
  bad_request: { retryable: false, countsForBreaker: false },
  not_found: { retryable: false, countsForBreaker: true },
  timeout: { retryable: false, countsForBreaker: true },
  aborted: { retryable: false, countsForBreaker: false },
  network: { retryable: true, countsForBreaker: true },
  invalid_response: { retryable: true, countsForBreaker: true },
  unsupported: { retryable: false, countsForBreaker: false },
};

/**
 * A failed call, with what the run step records (S§5.7 "Errors"). Every string from the provider
 * is scrubbed of the key.
 */
export interface WireFailure extends FailurePolicy {
  readonly kind: WireFailureKind;
  /** The HTTP status; null when no response came (timeout, network, aborted, unsupported). */
  readonly status: number | null;
  /** The provider's error type (`overloaded_error`, `invalid_request_error`), as sent. */
  readonly providerErrorType: string | null;
  /** The provider's error code where its body has one beside the type (`authentication_error`). */
  readonly providerErrorCode: string | null;
  /** The provider's message, or the adapter's own. */
  readonly message: string | null;
  /** The provider's request id (a response header or the error body). */
  readonly requestId: string | null;
  /** How long the provider asked the caller to wait (`retry-after`), in milliseconds. */
  readonly retryAfterMs: number | null;
  /**
   * The usage the adapter saw before the call failed (a stream cut short, a timeout after
   * `message_start`): tokens that may already be billed, though the output count is then too low,
   * since output generated before the cut is billed and never seen. Null when it saw none. The
   * harness settles a failed call with `failedCallCost`: the reservation with null usage, else this
   * usage with output raised to the request's `maxOutputTokens`, else (cost unknown) the
   * reservation. Never zero.
   */
  readonly usage: Usage | null;
}

export interface WireFailureDetails {
  readonly status?: number | null;
  readonly providerErrorType?: string | null;
  readonly providerErrorCode?: string | null;
  readonly message?: string | null;
  readonly requestId?: string | null;
  readonly retryAfterMs?: number | null;
  readonly usage?: Usage | null;
}

/**
 * Builds a failure with its kind's policy. With a key, every provider string (message, error type
 * and code, request id) is scrubbed of it, so a provider that echoes the key cannot put it into a
 * run record.
 */
export function wireFailure(
  kind: WireFailureKind,
  details: WireFailureDetails = {},
  key: EndpointKey | null = null,
): WireFailure {
  const scrub = (text: string | null | undefined) =>
    text === null || text === undefined ? null : key === null ? text : key.scrub(text);
  return {
    kind,
    ...WIRE_FAILURE_POLICY[kind],
    status: details.status ?? null,
    providerErrorType: scrub(details.providerErrorType),
    providerErrorCode: scrub(details.providerErrorCode),
    message: scrub(details.message),
    requestId: scrub(details.requestId),
    retryAfterMs: details.retryAfterMs ?? null,
    usage: details.usage ?? null,
  };
}

/**
 * The failure kind of an HTTP status alone, for a response with no readable error body. Adapters
 * that have a body call `failureKindForResponse`. A status below 400 is not an error status:
 * reaching here with one means the response was not a reply (`invalid_response`).
 */
export function failureKindForStatus(status: number): WireFailureKind {
  if (status < 400) return 'invalid_response';
  if (status === 429) return 'rate_limited';
  if (status === 529 || status === 503) return 'overloaded';
  if (status === 401 || status === 402 || status === 403) return 'auth';
  if (status === 404) return 'not_found';
  if (status === 408 || status >= 500) return 'server_error';
  return 'bad_request';
}

const KIND_BY_ERROR_TYPE: Readonly<Record<string, WireFailureKind>> = {
  overloaded_error: 'overloaded',
  rate_limit_error: 'rate_limited',
  rate_limit_exceeded: 'rate_limited',
  api_error: 'server_error',
  server_error: 'server_error',
  timeout_error: 'server_error',
  authentication_error: 'auth',
  permission_error: 'auth',
  billing_error: 'auth',
  invalid_api_key: 'auth',
  insufficient_quota: 'auth',
  not_found_error: 'not_found',
  invalid_request_error: 'bad_request',
  request_too_large: 'bad_request',
  context_length_exceeded: 'bad_request',
};

/**
 * The failure kind of a provider's error type or code alone. An unknown or missing one is
 * `invalid_response`.
 */
export function failureKindForErrorType(type: string | null): WireFailureKind {
  if (type === null || !Object.hasOwn(KIND_BY_ERROR_TYPE, type)) return 'invalid_response';
  return KIND_BY_ERROR_TYPE[type] ?? 'invalid_response';
}

/**
 * The failure kind of an error response: what adapters call when they have its body. The status
 * decides, except that a 429 whose type or code means the endpoint is unusable (exhausted quota,
 * `insufficient_quota`) is `auth`, so it counts for the breaker and is not retried to the deadline.
 * An error inside a 2xx (a body or a stream event after the status) is read by its code, then its
 * type, and is `invalid_response` when neither is known.
 */
export function failureKindForResponse(
  status: number,
  errorType: string | null,
  errorCode: string | null,
): WireFailureKind {
  const byCode = failureKindForErrorType(errorCode);
  const byType = failureKindForErrorType(errorType);
  if (status < 400) return byCode !== 'invalid_response' ? byCode : byType;
  if (status === 429 && (byCode === 'auth' || byType === 'auth')) return 'auth';
  return failureKindForStatus(status);
}

/**
 * The longest wait a `retry-after` is read as: 24 hours. A longer one (a misconfigured server's
 * `315360000`) is clamped to it; the harness refuses to wait past its deadline anyway.
 */
export const MAX_RETRY_AFTER_MS = 86_400_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH = `(${MONTHS.join('|')})`;
const TIME = '([0-9]{2}):([0-9]{2}):([0-9]{2})';
/** RFC 9110 §5.6.7: IMF-fixdate, then the obsolete RFC 850 and asctime forms. */
const IMF_FIXDATE = new RegExp(
  `^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), ([0-9]{2}) ${MONTH} ([0-9]{4}) ${TIME} GMT$`,
);
const RFC_850 = new RegExp(
  `^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), ([0-9]{2})-${MONTH}-([0-9]{2}) ${TIME} GMT$`,
);
const ASCTIME = new RegExp(
  `^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) ${MONTH} ([ 0-9][0-9]) ${TIME} ([0-9]{4})$`,
);

/** The instant of a date in GMT, or null when a field is out of range (31 Feb, 24:00). */
function gmt(year: number, month: string, day: number, h: number, m: number, s: number) {
  const index = MONTHS.indexOf(month);
  const at = Date.UTC(year, index, day, h, m, s);
  const d = new Date(at);
  const exact =
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === index &&
    d.getUTCDate() === day &&
    d.getUTCHours() === h &&
    d.getUTCMinutes() === m &&
    d.getUTCSeconds() === s;
  return exact ? at : null;
}

/** An HTTP date (the three forms of RFC 9110 §5.6.7, all GMT) as an instant; null otherwise. */
function httpDate(text: string, nowMs: number): number | null {
  const n = (x: string | undefined) => Number((x ?? '').trim());
  let m = IMF_FIXDATE.exec(text);
  if (m !== null) return gmt(n(m[3]), m[2] ?? '', n(m[1]), n(m[4]), n(m[5]), n(m[6]));
  m = RFC_850.exec(text);
  if (m !== null) {
    // A two-digit year more than 50 years ahead is the most recent past year with those digits.
    const thisYear = new Date(nowMs).getUTCFullYear();
    let year = Math.floor(thisYear / 100) * 100 + n(m[3]);
    if (year > thisYear + 50) year -= 100;
    return gmt(year, m[2] ?? '', n(m[1]), n(m[4]), n(m[5]), n(m[6]));
  }
  m = ASCTIME.exec(text);
  if (m !== null) return gmt(n(m[6]), m[1] ?? '', n(m[2]), n(m[3]), n(m[4]), n(m[5]));
  return null;
}

/**
 * A `retry-after` header in milliseconds: delay-seconds (RFC 9110 §10.2.3), also with a decimal
 * fraction as some servers send, rounded up to the next millisecond; or an HTTP date in one of
 * its three forms, read as GMT whatever the machine's time zone, of which a past one is 0. Either
 * is clamped to MAX_RETRY_AFTER_MS. Null when absent, of no such shape, or not a real date.
 */
export function parseRetryAfter(value: string | null, nowMs: number): number | null {
  if (value === null) return null;
  const text = value.trim();
  const seconds = /^([0-9]+)(?:\.([0-9]+))?$/.exec(text);
  if (seconds !== null) {
    const fraction = seconds[2] ?? '';
    const millis = BigInt(seconds[1] ?? '0') * 1000n + BigInt(fraction.slice(0, 3).padEnd(3, '0'));
    const rest = /[1-9]/.test(fraction.slice(3)) ? 1n : 0n;
    const total = millis + rest;
    return total <= BigInt(MAX_RETRY_AFTER_MS) ? Number(total) : MAX_RETRY_AFTER_MS;
  }
  const at = httpDate(text, nowMs);
  return at === null ? null : Math.min(MAX_RETRY_AFTER_MS, Math.max(0, at - nowMs));
}
