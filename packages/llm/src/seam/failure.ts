// Typed failure (S§5.7): everything a wire can do wrong comes back as a value, never as an
// exception. The kind fixes whether the harness may retry within the run's deadline and whether
// the failure counts against the endpoint's circuit breaker (3 consecutive, 300 s), so adapters
// cannot disagree. A refusal is not a failure: it is a stop outcome of a reply (seam.ts).
import type { EndpointKey } from './key.ts';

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

interface FailurePolicy {
  readonly retryable: boolean;
  readonly countsForBreaker: boolean;
}

/**
 * - `rate_limited` (429) and `overloaded` (529, 503): retried within the deadline, honouring
 *   `retryAfterMs`. `server_error` (500, 502, 504, 408, any other 5xx): retried.
 * - `auth` (401, 402, 403) and `not_found` (404: an unknown model or a wrong base URL): fail at
 *   once and count, since the endpoint is unusable until the owner fixes it.
 * - `bad_request` (400, 413, 422, any other 4xx): fails at once; the request was wrong, not the
 *   endpoint.
 * - `timeout`: the request's deadline passed. Nothing is left to retry in; a slow endpoint counts.
 * - `aborted`: the caller's AbortSignal fired. Not the endpoint's doing.
 * - `network`: DNS, refused or reset connection. Retried.
 * - `invalid_response`: a 2xx whose body is empty, unparseable, cut short or a bare `[]`. Retried.
 * - `unsupported`: the request asks for what this wire or endpoint cannot do (a `json_object`
 *   rung where there is none); nothing was sent. The ladder steps down instead.
 */
export const WIRE_FAILURE_POLICY: { readonly [K in WireFailureKind]: FailurePolicy } = {
  rate_limited: { retryable: true, countsForBreaker: true },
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

/** A failed call, with what the run step records (S§5.7 "Errors"). */
export interface WireFailure extends FailurePolicy {
  readonly kind: WireFailureKind;
  /** The HTTP status; null when no response came (timeout, network, aborted, unsupported). */
  readonly status: number | null;
  /** The provider's error type (`overloaded_error`, `rate_limit_exceeded`), as sent. */
  readonly providerErrorType: string | null;
  /** The provider's message, or the adapter's own; never contains the key. */
  readonly message: string | null;
  /** The provider's request id (a response header or the error body). */
  readonly requestId: string | null;
  /** How long the provider asked the caller to wait (`retry-after`), in milliseconds. */
  readonly retryAfterMs: number | null;
}

export interface WireFailureDetails {
  readonly status?: number | null;
  readonly providerErrorType?: string | null;
  readonly message?: string | null;
  readonly requestId?: string | null;
  readonly retryAfterMs?: number | null;
}

/**
 * Builds a failure with its kind's policy. With a key, the message and error type are scrubbed of
 * it, so a provider that echoes the key cannot put it into a run record.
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
    message: scrub(details.message),
    requestId: details.requestId ?? null,
    retryAfterMs: details.retryAfterMs ?? null,
  };
}

/** The failure kind of an HTTP error status, for both wires. */
export function failureKindForStatus(status: number): WireFailureKind {
  if (status === 429) return 'rate_limited';
  if (status === 529 || status === 503) return 'overloaded';
  if (status === 401 || status === 402 || status === 403) return 'auth';
  if (status === 404) return 'not_found';
  if (status === 408 || status >= 500) return 'server_error';
  return 'bad_request';
}

/**
 * A `retry-after` header in milliseconds: delay-seconds or an HTTP date (RFC 9110 §10.2.3).
 * Null when absent or unreadable; a date in the past is 0.
 */
export function parseRetryAfter(value: string | null, nowMs: number): number | null {
  if (value === null) return null;
  const text = value.trim();
  if (/^[0-9]+$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  return Number.isNaN(at) ? null : Math.max(0, at - nowMs);
}
