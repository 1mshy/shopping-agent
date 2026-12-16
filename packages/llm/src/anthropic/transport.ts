// The one module that imports `@anthropic-ai/sdk` (S§3.3, S§5.7 "Transport"). The SDK is used for
// the HTTP request, the SSE stream and its typed errors, nothing else: no tool runner, no
// server-side tools, no beta helpers, no retries (`maxRetries: 0`; the harness owns retries), no
// logging and no telemetry. Swapping it for raw `fetch` (the fallback S§3.3 names) means
// rewriting this file only.
//
// Authentication. SDK 1.12.0 sends its `apiKey` option as `Authorization: Bearer` (client.ts,
// `apiKeyAuth`), while S§5.7 and the recordings send the key as `x-api-key`. So the client gets no
// credential option at all (`apiKey: null`, `authToken: null`, which also keeps it from reading
// ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN), its default credential chain (profiles on disk,
// workload identity) is switched off, and the key goes in `x-api-key` as a default header, which
// the SDK's header check accepts as authentication (client.ts, `validateHeaders`).
//
// What goes on the wire is not left to the SDK (S§5.7 "Transport", S§5.15). The fetch it is handed
// (`wireFetch`) rebuilds every request's headers from an allow-list, whatever the SDK put there:
// the SDK's constructor always merges ANTHROPIC_CUSTOM_HEADERS from the environment (a second
// credential, a beta flag), and it adds `x-stainless-*` platform headers. The same fetch never
// follows a redirect: undici keeps `x-api-key` across origins and a 307 or 308 sends the prompt
// again, so a redirect answer is a failure (`RedirectRefused`), same-origin included.
import Anthropic from '@anthropic-ai/sdk';
import { CHAT_COMPLETIONS_LIMITS } from '../chat-completions/adapter.ts';

/**
 * The API version the recordings in evals/wire were made on (their request headers), and the one
 * SDK 1.12.0 sends. Pinned here so an SDK upgrade cannot move it.
 */
export const MESSAGES_API_VERSION = '2026-10-21';

/** The user agent of every request: fixed and generic, naming no SDK, runtime or platform. */
export const MESSAGES_USER_AGENT = 'agentic-dasher';

/** A fetch function, as the SDK's `fetch` option takes it. */
export type MessagesFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/**
 * The SDK's base URL for an endpoint's stored base URL. The stored form is the API base
 * (`https://api.anthropic.com/v1`); the SDK appends `/v1/messages` itself, so a trailing `/v1`
 * (and any trailing slash) is taken off.
 */
export function messagesSdkBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
}

type ClientOptions = NonNullable<ConstructorParameters<typeof Anthropic>[0]>;

/**
 * The SDK client with its credential chain switched off (only the key given is ever sent), and
 * with no header from the environment. SDK 1.12.0's constructor always merges
 * ANTHROPIC_CUSTOM_HEADERS into its options' `defaultHeaders`, and its per-request header building
 * (private `buildHeaders`, which cannot be overridden from TypeScript) reads them from `_options`
 * and throws on a line it cannot build, before the fetch is ever called. So right after `super()`
 * the default headers are set back to the adapter's own. `_options` is not in the SDK's types; if
 * a later SDK moves it, this throws rather than let the environment back in, and the tests in
 * test/anthropic/environment.test.ts fail.
 */
class KeyOnlyClient extends Anthropic {
  constructor(options: ClientOptions, ownHeaders: Readonly<Record<string, string>>) {
    super(options);
    const self = this as unknown as { _options?: unknown };
    if (typeof self._options !== 'object' || self._options === null) {
      throw new Error('the SDK client keeps no _options: its default headers cannot be reset');
    }
    self._options = { ...self._options, defaultHeaders: { ...ownHeaders } };
  }

  protected override _shouldResolveDefaultCredentials(): boolean {
    return false;
  }
}

export interface TransportTarget {
  readonly baseUrl: string;
  /** The key itself (`EndpointKey.reveal()`); it goes into `x-api-key` and nowhere else. */
  readonly key: string;
  readonly fetch: MessagesFetch | undefined;
}

export interface CallLimits {
  readonly signal: AbortSignal;
  /** The SDK's timeout, around the fetch until the headers arrive: the time left to the deadline. */
  readonly timeoutMs: number;
}

/** Every 3xx is refused as a redirect: none is a reply, and a 300 or 305 names another place too. */
const isRedirect = (status: number) => status >= 300 && status <= 399;

/** The most of a non-2xx body that is read: an error body is short, a hostile one need not be. */
export const MAX_ERROR_BODY_BYTES = 64 * 1024;

/**
 * The most of a 2xx JSON body (a model record, a page of the model list, a token count, a reply to
 * `POST /v1/messages` that is not an event stream) that is read; a longer one is cut there and
 * fails as `invalid_response`.
 */
export const MAX_JSON_BODY_BYTES = 4 * 1024 * 1024;

/**
 * The most of a 2xx event stream that is read: a 128,000-token reply at one delta event per token
 * is well under it.
 */
export const MAX_STREAM_BODY_BYTES = 64 * 1024 * 1024;

/**
 * The longest event-stream line, in bytes: the Chat Completions decoder's line bound
 * (`CHAT_COMPLETIONS_LIMITS.maxLineChars`, 4 Mi characters), counted here in bytes, which a line
 * reaches no later than its characters.
 */
export const MAX_STREAM_LINE_BYTES = CHAT_COMPLETIONS_LIMITS.maxLineChars;

/** A 2xx body cut at its bound; the adapter reads it as `invalid_response`. */
export class BodyTooLong extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BodyTooLong';
  }
}

/**
 * Whether a key can be sent as a header value unchanged: printable ASCII, no leading or trailing
 * space (which a header would lose), no control character, CR and LF above all.
 */
export const isHeaderSafeKey = (key: string) =>
  /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(key);

/**
 * A redirect answer (any 3xx), which this wire never follows. Its message names the status only:
 * the `Location` can carry a query (a signed URL, a token) and is never read.
 */
export class RedirectRefused extends Error {
  readonly status: number | null;

  constructor(status: number | null) {
    super(
      `the endpoint answered ${status === null ? 'with a redirect' : `${status}, a redirect`}, which is never followed; check the base URL`,
    );
    this.name = 'RedirectRefused';
    this.status = status;
  }
}

/** What a request accepts: an event stream for a call, JSON for everything else. */
type Accept = 'text/event-stream' | 'application/json';

/**
 * The fetch the SDK is handed. The headers sent are exactly these, rebuilt for each request from
 * the adapter's own values, and every header the SDK built is dropped: `x-api-key`,
 * `anthropic-version`, `accept`, `content-type` (with a body), and a fixed `user-agent`. No
 * `anthropic-beta` is sent: the adapter asks for none, and one it asks for later is added here by
 * name. The redirect mode is `manual`, so a redirect answer comes back here and is refused. The
 * body of any other non-2xx answer is cut at MAX_ERROR_BODY_BYTES before the SDK reads it. Every
 * 2xx body is counted as it is read: a JSON body (asked for, or sent as the reply's media type)
 * past MAX_JSON_BODY_BYTES, and an event stream past MAX_STREAM_BODY_BYTES in all or past
 * MAX_STREAM_LINE_BYTES without a line break, ends in BodyTooLong, and the connection is cancelled.
 *
 * The HTTP client adds headers of its own on the wire, which no fetch caller can drop: `host`,
 * `connection`, `content-length`, `accept-encoding`, `accept-language` and `sec-fetch-mode`.
 */
function wireFetch(base: MessagesFetch, key: string, accept: Accept): MessagesFetch {
  return async (input, init) => {
    const headers = new Headers({
      accept,
      'anthropic-version': MESSAGES_API_VERSION,
      'user-agent': MESSAGES_USER_AGENT,
      'x-api-key': key,
    });
    if (init?.body !== undefined && init.body !== null) {
      headers.set('content-type', 'application/json');
    }
    const response = await base(input, { ...init, headers, redirect: 'manual' });
    if (response.type === 'opaqueredirect' || isRedirect(response.status)) {
      await response.body?.cancel().catch(() => {});
      throw new RedirectRefused(isRedirect(response.status) ? response.status : null);
    }
    if (!response.ok) return boundedBody(response, MAX_ERROR_BODY_BYTES);
    const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? '';
    const json =
      accept === 'application/json' || type === 'application/json' || type.endsWith('+json');
    return bodyCount.wrap(
      response,
      json
        ? { total: MAX_JSON_BODY_BYTES, line: null }
        : { total: MAX_STREAM_BODY_BYTES, line: MAX_STREAM_LINE_BYTES },
    );
  };
}

const LF = 10;
const CR = 13;

/** The bounds of one 2xx body: `total` bytes in all, and `line` bytes without a break (or none). */
export interface BodyLimits {
  readonly total: number;
  readonly line: number | null;
}

/**
 * A byte counter for one body: each chunk is passed to it in order, and it answers why that chunk
 * takes the body past a bound, or null. One forward pass over each chunk's bytes, no rescans, and
 * nothing held but two numbers: the bytes so far and the bytes since the last line break (CR or
 * LF). A line of exactly `line` bytes, and a body of exactly `total`, pass; one byte more is cut.
 */
export function bodyCounter(limits: BodyLimits): (chunk: Uint8Array) => string | null {
  let total = 0;
  let line = 0;
  return (chunk) => {
    total += chunk.byteLength;
    if (total > limits.total) return `the response body is longer than ${limits.total} bytes`;
    const max = limits.line;
    if (max === null) return null;
    for (let i = 0; i < chunk.length; i++) {
      const b = chunk[i];
      if (b === LF || b === CR) line = 0;
      else if (++line > max) return `an event-stream line is longer than ${max} bytes`;
    }
    return null;
  };
}

/**
 * The 2xx response with every body byte counted as it is read (`bodyCounter`): past a bound, the
 * body errors with BodyTooLong and the source is cancelled, which closes the connection. Nothing
 * past the bound is handed on. Reached through `bodyCount.wrap`, so a test can compare a call with
 * and without it.
 */
function countedBody(response: Response, limits: BodyLimits): Response {
  const source = response.body;
  if (source === null) return response;
  const reader = source.getReader();
  const over = bodyCounter(limits);
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) return controller.close();
        const problem = over(value);
        if (problem === null) return controller.enqueue(value);
        reader.cancel().catch(() => {});
        controller.error(new BodyTooLong(problem));
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** The counting wrapper every 2xx body goes through (a test seam: tests may spy on `wrap`). */
export const bodyCount = { wrap: countedBody };

/** The response with its body cut at `limit` bytes; the rest is never read. */
async function boundedBody(response: Response, limit: number): Promise<Response> {
  const source = response.body;
  if (source === null) return response;
  const reader = source.getReader();
  let left = limit;
  const finish = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    controller.close();
    reader.cancel().catch(() => {});
  };
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) return controller.close();
        const chunk = value.byteLength > left ? value.subarray(0, left) : value;
        left -= chunk.byteLength;
        if (chunk.byteLength > 0) controller.enqueue(chunk);
        if (left <= 0) finish(controller);
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
  try {
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } catch {
    // A status the Response constructor refuses (600 and up): not an HTTP error status at all.
    await reader.cancel().catch(() => {});
    throw new Error(`the endpoint answered status ${response.status}, which is not an HTTP status`);
  }
}

function client(target: TransportTarget, limits: CallLimits, accept: Accept): Anthropic {
  const base: MessagesFetch = target.fetch ?? ((input, init) => globalThis.fetch(input, init));
  // For the SDK's own header check only: `wireFetch` decides what is sent.
  const ownHeaders = { 'x-api-key': target.key, 'anthropic-version': MESSAGES_API_VERSION };
  return new KeyOnlyClient(
    {
      apiKey: null,
      authToken: null,
      baseURL: messagesSdkBaseUrl(target.baseUrl),
      fetch: wireFetch(base, target.key, accept),
      maxRetries: 0,
      timeout: limits.timeoutMs,
      logLevel: 'off',
      openTelemetry: false,
      defaultHeaders: ownHeaders,
    },
    ownHeaders,
  );
}

const options = (limits: CallLimits) => ({
  signal: limits.signal,
  timeout: limits.timeoutMs,
  maxRetries: 0,
});

/** A 2xx reply to `POST /v1/messages`, its body not yet read. */
export interface OpenedReply {
  readonly requestId: string | null;
  readonly contentType: string | null;
  /** The SSE events, parsed as JSON (pings dropped). An `error` event throws. */
  readonly events: AsyncIterable<unknown>;
  /** The whole body as text, for a reply that is not an event stream. */
  text(): Promise<string>;
}

/**
 * Sends one streamed Messages request. An HTTP error status rejects (see `classifyError`). The
 * body is the one the adapter built and checked; it is passed through as JSON.
 */
export async function openMessages(
  target: TransportTarget,
  body: object,
  limits: CallLimits,
): Promise<OpenedReply> {
  const params = { ...body, stream: true } as unknown as Anthropic.MessageCreateParamsStreaming;
  const { data, response } = await client(target, limits, 'text/event-stream')
    .messages.create(params, options(limits))
    .withResponse();
  return {
    requestId: response.headers.get('request-id'),
    contentType: response.headers.get('content-type'),
    events: data,
    text: () => response.text(),
  };
}

/** `POST /v1/messages/count_tokens`: the input tokens of a prompt. */
export async function countTokens(
  target: TransportTarget,
  body: object,
  limits: CallLimits,
): Promise<unknown> {
  const params = body as unknown as Anthropic.MessageCountTokensParams;
  return client(target, limits, 'application/json').messages.countTokens(params, options(limits));
}

/** `GET /v1/models/{id}`: the model record, as JSON. */
export async function retrieveModel(
  target: TransportTarget,
  model: string,
  limits: CallLimits,
): Promise<unknown> {
  return client(target, limits, 'application/json').models.retrieve(model, {}, options(limits));
}

/** At most this many pages of `GET /v1/models` (20 models each) are read. */
const MAX_MODEL_PAGES = 10;

/**
 * `GET /v1/models`, every page up to MAX_MODEL_PAGES: the model records, as JSON. Each next page
 * is requested with the first page's options, so the call's signal ends the paging.
 */
export async function listModels(target: TransportTarget, limits: CallLimits): Promise<unknown[]> {
  let page = await client(target, limits, 'application/json').models.list({}, options(limits));
  const out: unknown[] = [...page.data];
  for (let n = 1; n < MAX_MODEL_PAGES && page.hasNextPage(); n++) {
    page = await page.getNextPage();
    out.push(...page.data);
  }
  return out;
}

/**
 * What went wrong, read from whatever the SDK (or the fetch under it) threw. Messages are as the
 * provider or the runtime gave them, uncapped: the adapter scrubs them of the key, then caps them.
 */
export type TransportError =
  /** An HTTP error status. */
  | {
      readonly kind: 'http';
      readonly status: number;
      readonly errorType: string | null;
      readonly errorCode: string | null;
      readonly message: string | null;
      readonly requestId: string | null;
      readonly retryAfter: string | null;
    }
  /** An `error` event inside a 2xx event stream. */
  | {
      readonly kind: 'stream_error';
      readonly errorType: string | null;
      readonly errorCode: string | null;
      readonly message: string | null;
      readonly requestId: string | null;
    }
  /** A redirect answer, refused (`RedirectRefused`). */
  | { readonly kind: 'redirect'; readonly status: number | null; readonly message: string }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'connection'; readonly message: string }
  /** SSE data that is not JSON. */
  | { readonly kind: 'unparseable'; readonly message: string }
  | { readonly kind: 'other'; readonly message: string };

const str = (x: unknown): string | null => (typeof x === 'string' ? x : null);

function bodyRequestId(body: unknown): string | null {
  return typeof body === 'object' && body !== null && 'request_id' in body
    ? str((body as { request_id: unknown }).request_id)
    : null;
}

/**
 * The error of a class behind an error, if any: the SDK wraps what the fetch threw (a refused
 * redirect) or what reading the body threw (a body past its bound) as its cause.
 */
function behind<T>(err: unknown, type: new (...args: never[]) => T): T | null {
  let e: unknown = err;
  for (let depth = 0; depth < 5 && typeof e === 'object' && e !== null; depth++) {
    if (e instanceof type) return e;
    e = (e as { cause?: unknown }).cause;
  }
  return null;
}

export function classifyError(err: unknown): TransportError {
  const redirect = behind(err, RedirectRefused);
  if (redirect !== null) {
    return { kind: 'redirect', status: redirect.status, message: redirect.message };
  }
  const tooLong = behind(err, BodyTooLong);
  if (tooLong !== null) return { kind: 'other', message: tooLong.message };
  if (err instanceof Anthropic.APIUserAbortError) return { kind: 'aborted' };
  if (err instanceof Anthropic.APIConnectionTimeoutError) return { kind: 'timeout' };
  if (err instanceof Anthropic.APIConnectionError) {
    return { kind: 'connection', message: err.message };
  }
  if (err instanceof Anthropic.APIError) {
    const requestId = str(err.requestID) ?? bodyRequestId(err.error);
    const common = {
      errorType: str(err.type),
      errorCode: err.errorCode,
      message: err.apiMessage ?? err.message,
      requestId,
    };
    if (typeof err.status === 'number') {
      return {
        kind: 'http',
        status: err.status,
        ...common,
        retryAfter: err.headers?.get('retry-after') ?? null,
      };
    }
    return { kind: 'stream_error', ...common };
  }
  if (err instanceof Error && err.name === 'AbortError') return { kind: 'aborted' };
  if (err instanceof SyntaxError) return { kind: 'unparseable', message: err.message };
  return { kind: 'other', message: err instanceof Error ? err.message : String(err) };
}
