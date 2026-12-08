// The door for operator-configured service URLs: the SearXNG add-on (`http://searxng:8080` on the
// compose network), an external SearXNG URL from settings, and the fixed Tavily and Exa endpoints.
//
// Why not the fetch guard (S§5.1 "Guard first", packages/fetch/src/guard)? The guard exists for URLs
// that came from the web, and refuses private, loopback and own-network addresses so a page cannot
// make this process reach the LAN or the machine. A SearXNG URL is the opposite case: the operator
// configures it, through a human-only settings door (S§5.15), and the add-on is normally a private
// address. Pushed through the guard it would be refused; loosening the guard for it would weaken the
// protection every page-derived URL relies on. So these URLs get this small client instead, which
// takes only an http or https URL without user-info, query or fragment, follows no redirect (a 3xx
// is a failure, so no response can send the request elsewhere), stops at the caller's deadline and
// AbortSignal, and reads the body under a size cap (readCapped, the guard's own reader).
//
// The rule that keeps it a narrow door: it is called only by the providers in this directory, with
// a base URL from configuration or a constant endpoint, and the package index does not export it.
// No URL that came from a page or a search result is ever passed to it: search hits go to the
// candidate filter and are read through the guarded fetch ladder like any page.
import { readCapped } from '@agentic-dasher/fetch';

/**
 * An operator-configured base URL: http or https, a host, no user-info (a credential in a URL ends
 * up in logs), no query and no fragment. Null for anything else. The input is never echoed.
 */
export function parseServiceUrl(text: string): URL | null {
  if (typeof text !== 'string' || text.length > 2_048) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.hostname === '' || url.username !== '' || url.password !== '') return null;
  if (url.search !== '' || url.hash !== '' || text.includes('?') || text.includes('#')) return null;
  return url;
}

/** True for a loopback host (tests run their scripted servers there). */
export function isLoopbackHost(url: URL): boolean {
  return url.hostname === '127.0.0.1' || url.hostname === '[::1]' || url.hostname === 'localhost';
}

export interface ServiceRequest {
  readonly url: URL;
  readonly method: 'GET' | 'POST';
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  /** Epoch ms on the caller's clock (`now`). */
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
  const remaining = request.deadline - request.now();
  if (!(remaining > 0)) return { kind: 'failed', reason: 'timed_out' };

  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), Math.ceil(remaining));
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
    clearTimeout(timer);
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
