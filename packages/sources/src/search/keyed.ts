// Shared by the providers that take a user-supplied key (Tavily, Exa): the endpoint rule and the
// mapping of an HTTP failure to the report's fixed vocabulary. No response text is ever kept, so a
// service that echoes the key back in an error cannot get it into a report.
import type { SecretKey } from './secret.ts';
import {
  isLoopbackHost,
  parseServiceUrl,
  retryAfterMs,
  type ServiceResponse,
  serviceEndpoint,
} from './service.ts';
import type { EngineAnswer, ProviderAnswer, ProviderReason } from './types.ts';

export interface KeyedConfig {
  readonly key: SecretKey;
  /**
   * Overrides the documented endpoint (tests): a path on the provider's documented https origin,
   * or on a literal loopback address (127.0.0.1, [::1]).
   */
  readonly endpoint?: string;
}

/**
 * The endpoint a key may be sent to: `text` when its origin is the provider's documented one
 * (`documented`, an https URL), or a literal loopback address for a scripted test server. Anything
 * else is refused, so a user's key never goes to another host.
 */
export function keyedEndpoint(text: string, name: string, documented: string): URL {
  const url = parseServiceUrl(text);
  const home = new URL(documented).origin;
  if (url === null || (url.origin !== home && !isLoopbackHost(url))) {
    throw new RangeError(
      `the ${name} endpoint must be on ${home} (or a loopback address, for tests)`,
    );
  }
  return serviceEndpoint(url, '');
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
