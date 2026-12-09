// The door for operator-configured service URLs: the SearXNG add-on (`http://searxng:8080` on the
// compose network), an external SearXNG URL from settings, and the fixed Tavily and Exa endpoints.
//
// Why not the fetch guard (S§5.1 "Guard first", packages/fetch/src/guard)? The guard exists for URLs
// that came from the web, and refuses private, loopback and own-network addresses so a page cannot
// make this process reach the LAN or the machine. A SearXNG URL is the opposite case: the operator
// configures it, through a human-only settings door (S§5.15), and the add-on is normally a private
// address. Pushed through the guard it would be refused; loosening the guard for it would weaken the
// protection every page-derived URL relies on. So these URLs get this small client instead, which
// takes only an http or https URL without user-info, query, fragment, empty path segment or
// backslash; builds the endpoint by setting the path of a copy of that URL, never by resolving a
// string against it, and checks the origin did not move; follows no redirect (a 3xx is a failure,
// so no response can send the request elsewhere); stops at the caller's deadline and AbortSignal;
// and reads the body under a size cap (readCapped, the guard's own reader; it counts the decoded
// bytes, so a compressed answer is capped after decompression).
//
// The rule that keeps it a narrow door: it is called only by the providers in this directory, with
// a base URL from configuration or a constant endpoint, and the package index does not export it.
// No URL that came from a page or a search result is ever passed to it: search hits go to the
// candidate filter and are read through the guarded fetch ladder like any page.
import { readCapped } from '@agentic-dasher/fetch';

/**
 * An operator-configured base URL: http or https, a host, no user-info (a credential in a URL ends
 * up in logs), no query, no fragment, no empty path segment (`//`, which a resolver reads as a new
 * host) and no backslash (which the URL parser turns into `/`). Null for anything else. The input
 * is never echoed.
 */
export function parseServiceUrl(text: string): URL | null {
  if (typeof text !== 'string' || text.length > 2_048) return null;
  if (text.includes('\\')) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.hostname === '' || url.username !== '' || url.password !== '') return null;
  if (url.search !== '' || url.hash !== '' || text.includes('?') || text.includes('#')) return null;
  if (url.pathname.includes('//')) return null;
  return url;
}

/** A fixed path segment appended to a base: `search`; never a `/`, `\`, `.` or `..` of its own. */
const SEGMENT = /^[a-z0-9_-]*$/;

/**
 * The endpoint `segment` under `base` (`http://searxng:8080/searx` and `search` give
 * `/searx/search`; an empty segment keeps the base's path). Built on a copy of the base by setting
 * its path, never by resolving a string, and refused (RangeError) unless the origin is the base's.
 */
export function serviceEndpoint(base: URL, segment: string): URL {
  if (!SEGMENT.test(segment) || base.pathname.includes('//') || base.pathname.includes('\\')) {
    throw new RangeError('not a service endpoint');
  }
  const endpoint = new URL(base.href);
  if (segment !== '') {
    const path = base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`;
    endpoint.pathname = `${path}${segment}`;
  }
  endpoint.search = '';
  endpoint.hash = '';
  if (endpoint.origin !== base.origin || endpoint.pathname.includes('//')) {
    throw new RangeError('not a service endpoint');
  }
  return endpoint;
}

/** True for a literal loopback address (tests run their scripted servers there): no name. */
export function isLoopbackHost(url: URL): boolean {
  return url.hostname === '127.0.0.1' || url.hostname === '[::1]';
}

/** setTimeout fires at once for a delay over this (2^31-1 ms, about 24.8 days). */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * Calls `fire` once `ms` have passed: one timer, re-armed in steps of at most 2^31-1 ms, so a far
 * deadline does not fire at once. Returns the function that cancels it. Throws a RangeError for a
 * delay that is not a finite number (NaN would re-arm for ever, Infinity never fire).
 */
export function afterMs(ms: number, fire: () => void): () => void {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) {
    throw new RangeError('a timer delay is a finite number of milliseconds');
  }
  let left = Math.max(0, Math.ceil(ms));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const step = (): void => {
    if (left <= 0) {
      timer = undefined;
      fire();
      return;
    }
    const wait = Math.min(MAX_TIMER_MS, left);
    left -= wait;
    timer = setTimeout(step, wait);
  };
  step();
  return () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
}

export interface ServiceRequest {
  readonly url: URL;
  readonly method: 'GET' | 'POST';
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  /** Epoch ms on the caller's clock (`now`); a finite number, or nothing is sent. */
  readonly deadline: number;
  readonly signal: AbortSignal;
  readonly now: () => number;
  readonly maxBytes: number;
}

export type ServiceFailure = 'timed_out' | 'cancelled' | 'network_error' | 'redirect' | 'too_large';

export type ServiceResponse =
  | {
      readonly kind: 'ok';
      readonly status: number;
      readonly headers: Headers;
      readonly body: Uint8Array;
    }
  | { readonly kind: 'failed'; readonly reason: ServiceFailure; readonly status?: number };

/** One exchange with an operator-configured service. Never throws. */
export async function serviceRequest(request: ServiceRequest): Promise<ServiceResponse> {
  if (request.signal.aborted) return { kind: 'failed', reason: 'cancelled' };
  if (!Number.isFinite(request.deadline)) return { kind: 'failed', reason: 'timed_out' };
  const remaining = request.deadline - request.now();
  if (!(remaining > 0)) return { kind: 'failed', reason: 'timed_out' };

  const deadline = new AbortController();
  const cancelTimer = afterMs(remaining, () => deadline.abort());
  const signal = AbortSignal.any([request.signal, deadline.signal]);
  const cut = (): ServiceResponse => ({
    kind: 'failed',
    reason: request.signal.aborted ? 'cancelled' : 'timed_out',
  });
  try {
    let response: Response;
    try {
      response = await fetch(request.url, {
        method: request.method,
        headers: request.headers,
        ...(request.body === undefined ? {} : { body: request.body }),
        redirect: 'manual',
        credentials: 'omit',
        signal,
      });
    } catch {
      return signal.aborted ? cut() : { kind: 'failed', reason: 'network_error' };
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      return { kind: 'failed', reason: 'redirect', status: response.status };
    }
    const read = await readCapped(
      response.body as AsyncIterable<Uint8Array> | null,
      request.maxBytes,
      response.headers.get('content-length'),
    );
    if (signal.aborted) return cut();
    if (read.kind === 'too_large') return { kind: 'failed', reason: 'too_large' };
    if (read.kind === 'failed') return { kind: 'failed', reason: 'network_error' };
    return { kind: 'ok', status: response.status, headers: response.headers, body: read.bytes };
  } catch {
    return signal.aborted ? cut() : { kind: 'failed', reason: 'network_error' };
  } finally {
    cancelTimer();
  }
}

/** A Retry-After in whole seconds as milliseconds; null for a date or anything else. */
export function retryAfterMs(headers: Headers): number | null {
  const value = headers.get('retry-after')?.trim();
  if (value === undefined || !/^\d{1,9}$/.test(value)) return null;
  return Number(value) * 1_000;
}

/** The body parsed as JSON, or undefined when it is not JSON. */
export function parseJson(body: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    return undefined;
  }
}
