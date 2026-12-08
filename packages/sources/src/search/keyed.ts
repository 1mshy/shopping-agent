// Shared by the providers that take a user-supplied key (Tavily, Exa): the endpoint rule and the
// mapping of an HTTP failure to the report's fixed vocabulary. No response text is ever kept, so a
// service that echoes the key back in an error cannot get it into a report.
import type { SecretKey } from './secret.ts';
import { isLoopbackHost, parseServiceUrl, retryAfterMs, type ServiceResponse } from './service.ts';
import type { EngineAnswer, ProviderAnswer, ProviderReason } from './types.ts';

export interface KeyedConfig {
  readonly key: SecretKey;
  /** Overrides the documented endpoint (tests). https, or http on a loopback host only. */
  readonly endpoint?: string;
}

/** The endpoint a key may be sent to: https, or plain http to a loopback test server. */
export function keyedEndpoint(text: string, name: string): URL {
  const url = parseServiceUrl(text);
  if (url === null || (url.protocol !== 'https:' && !isLoopbackHost(url))) {
    throw new RangeError(`the ${name} endpoint must be https (http only on a loopback host)`);
  }
  return url;
}

export type HttpFailure = { reason: ProviderReason; engine: Omit<EngineAnswer, 'engine' | 'hits'> };

/** The one engine of a keyed provider, failed. */
export function keyedFailure(
  engine: string,
  failure: HttpFailure,
  httpStatus?: number,
): ProviderAnswer {
  return {
    ok: false,
    reason: failure.reason,
    ...(httpStatus === undefined ? {} : { httpStatus }),
    hits: [],
    engines: [{ engine, ...failure.engine, hits: 0 }],
  };
}

/** A transport failure of the service client. */
export function transportFailure(
  response: Extract<ServiceResponse, { kind: 'failed' }>,
): HttpFailure {
  switch (response.reason) {
    case 'timed_out':
      return { reason: 'timed_out', engine: { status: 'timed_out', reason: 'deadline' } };
    case 'cancelled':
      return { reason: 'cancelled', engine: { status: 'timed_out', reason: 'cancelled' } };
    default:
      return { reason: response.reason, engine: { status: 'errored', reason: response.reason } };
  }
}

/** A 429, with its Retry-After when it gave one. */
export function throttled(headers: Headers): HttpFailure {
  const wait = retryAfterMs(headers);
  return {
    reason: 'throttled',
    engine: {
      status: 'throttled',
      reason: 'too_many_requests',
      ...(wait === null ? {} : { retryAfterMs: wait }),
    },
  };
}

export const UNAUTHORIZED: HttpFailure = {
  reason: 'unauthorized',
  engine: { status: 'errored', reason: 'unauthorized' },
};
export const QUOTA: HttpFailure = {
  reason: 'quota',
  engine: { status: 'errored', reason: 'quota' },
};
export const HTTP_ERROR: HttpFailure = {
  reason: 'http_error',
  engine: { status: 'errored', reason: 'http_error' },
};
export const BAD_RESPONSE: HttpFailure = {
  reason: 'bad_response',
  engine: { status: 'errored', reason: 'bad_response' },
};

/** The largest answer read from a keyed service. */
export const KEYED_MAX_BYTES = 2_000_000;
/** Hits asked of a keyed service per query. */
export const KEYED_MAX_RESULTS = 10;
