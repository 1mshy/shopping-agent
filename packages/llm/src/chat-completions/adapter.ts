// The Chat Completions adapter (S§5.7): a WireAdapter for `chat_completions`, the baseline wire to
// any OpenAI-compatible server, over raw `fetch` with no SDK. `call` builds the body (request.ts),
// posts it to `{baseUrl}/chat/completions`, reads the SSE stream (sse.ts) or the whole reply
// (reply.ts), and resolves with the neutral reply or a typed failure. It never rejects.
//
// One attempt per call: it never retries, never sleeps and keeps no breaker state (the harness
// owns them). The caller's AbortSignal and the deadline end the call at any point, body included.
// The base URL is the operator's and may be a LAN or loopback address (Ollama), so it does not go
// through the SSRF guard; the key therefore goes to that origin only: redirects are not followed.
// The key is in the Authorization header and nowhere else (a key a header cannot carry fails `auth`
// before anything is sent), and every provider string in a failure or a reply (ids, the model,
// finish reasons, error type, code and message) is scrubbed of it and capped on a code-point
// boundary; text and tool arguments the model wrote are content and are left as sent. Everything
// read is bounded: a line, the body, the tool calls, and the time by the deadline.
//
// Known limit: with `NODE_USE_ENV_PROXY=1` (or another process-wide dispatcher) Node's fetch sends
// these requests through the environment's proxy, which can read the key of a plain-http LAN
// endpoint. That is the operator's own process setting; the adapter does not override it.
import type { LlmWire } from '@agentic-dasher/shared';
import {
  failureKindForResponse,
  parseRetryAfter,
  type WireFailure,
  type WireFailureDetails,
  type WireFailureKind,
  wireFailure,
} from '../seam/failure.ts';
import type { EndpointKey } from '../seam/key.ts';
import type {
  JsonObject,
  WireAdapter,
  WireEndpoint,
  WireRequest,
  WireResult,
} from '../seam/seam.ts';
import { errorOf, headerCost, type ReplyProblem, ReplyReader, str } from './reply.ts';
import { buildRequest, chatCompletionsBaseUrlProblem } from './request.ts';
import { SseDecoder, SseLimitError } from './sse.ts';

export interface ChatCompletionsLimits {
  /** The longest SSE line, in characters. */
  readonly maxLineChars: number;
  /** The most bytes read from one response body. */
  readonly maxBodyBytes: number;
  /** The most tool calls in one reply. */
  readonly maxToolCalls: number;
  /** The most bytes of an error body read. */
  readonly maxErrorBodyBytes: number;
}

export const CHAT_COMPLETIONS_LIMITS: ChatCompletionsLimits = {
  maxLineChars: 4 * 1024 * 1024,
  maxBodyBytes: 32 * 1024 * 1024,
  maxToolCalls: 128,
  maxErrorBodyBytes: 64 * 1024,
};

/** The most characters kept of a provider's message, and of any other provider string. */
const MAX_MESSAGE_CHARS = 1000;
const MAX_FIELD_CHARS = 200;
/** Printable ASCII with no space at either end: what an Authorization header can carry. */
const HEADER_SAFE_KEY = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/;

export type ChatCompletionsFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/**
 * A probe's side-door request (`fetchJson`): a fixed path joined onto the base URL's path (`base`)
 * or onto its origin (`origin`, for `/props` and `/api/show`), a GET, or a POST of `body`.
 */
export interface JsonRequest {
  readonly path: string;
  readonly from: 'base' | 'origin';
  readonly body?: JsonObject;
  readonly signal: AbortSignal;
  readonly deadlineAt: number;
  /** The most bytes of the 2xx body read; past it the reply is `invalid_response`. */
  readonly maxBytes: number;
  /** Parses the body's text; `JSON.parse` by default. A throw is `invalid_response`. */
  readonly parse?: (text: string) => unknown;
}

export type JsonResult =
  | { readonly ok: true; readonly status: number; readonly value: unknown }
  | { readonly ok: false; readonly failure: WireFailure };

/** A fixed path: segments of URL-safe characters, none of them `.` or `..`. */
const FIXED_PATH = /^(?:\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9._-]+)+$/;

export interface ChatCompletionsAdapterOptions {
  /** The fetch to send with; the global one by default. Tests replay recordings through it. */
  readonly fetch?: ChatCompletionsFetch;
  readonly limits?: Partial<ChatCompletionsLimits>;
}

/** setTimeout's largest delay; a longer one would fire at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;
const ENDED = Symbol('ended');

/** The call's end: the caller's signal or the deadline, as one signal and a promise to race. */
class CallGuard {
  readonly #controller = new AbortController();
  readonly #caller: AbortSignal;
  readonly #onAbort = () => this.#end('aborted');
  #timer: ReturnType<typeof setTimeout> | undefined;
  #resolve: () => void = () => {};
  readonly #ended = new Promise<typeof ENDED>((resolve) => {
    this.#resolve = () => resolve(ENDED);
  });
  cause: 'aborted' | 'timeout' | null = null;

  constructor(caller: AbortSignal, deadlineAt: number) {
    this.#caller = caller;
    caller.addEventListener('abort', this.#onAbort, { once: true });
    const arm = () => {
      const left = deadlineAt - Date.now();
      if (left <= 0) this.#end('timeout');
      else this.#timer = setTimeout(arm, Math.min(left, MAX_TIMER_MS));
    };
    arm();
    if (caller.aborted) this.#end('aborted');
  }

  #end(cause: 'aborted' | 'timeout'): void {
    if (this.cause !== null) return;
    this.cause = cause;
    this.#controller.abort();
    this.#resolve();
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  /** The promise's value, or ENDED when the call ends first. */
  race<T>(promise: Promise<T>): Promise<T | typeof ENDED> {
    promise.catch(() => {});
    return Promise.race([promise, this.#ended]);
  }

  dispose(): void {
    clearTimeout(this.#timer);
    this.#caller.removeEventListener('abort', this.#onAbort);
    if (!this.#controller.signal.aborted) this.#controller.abort();
  }
}

const failed = (
  kind: WireFailureKind,
  details: WireFailureDetails = {},
  key: EndpointKey | null = null,
): { ok: false; failure: WireFailure } => ({ ok: false, failure: wireFailure(kind, details, key) });

const invalid = (message: string): ReplyProblem => ({ kind: 'invalid', message });

/**
 * A provider's string as a failure or reply may carry it: only the first `max` characters plus
 * the key's length are scrubbed (so a key across the cut is still found, and the scrub never runs
 * over a stream-sized string), then the result is cut to `max` on a code-point boundary and any
 * lone surrogate replaced, so it is well-formed.
 */
function providerText(text: string, key: EndpointKey | null, max: number): string {
  const room = key === null ? 0 : key.reveal().length;
  const head = text.length > max + room ? text.slice(0, max + room) : text;
  const clean = key === null ? head : key.scrub(head);
  let cut = clean.length > max ? clean.slice(0, max) : clean;
  if (cut.length < clean.length) {
    const last = cut.charCodeAt(cut.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  }
  return cut.toWellFormed();
}

const message = (text: string | null, key: EndpointKey | null) =>
  text === null ? null : providerText(text, key, MAX_MESSAGE_CHARS);
const field = (text: string | null, key: EndpointKey | null) =>
  text === null ? null : providerText(text, key, MAX_FIELD_CHARS);

function describe(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = err.cause;
  if (cause instanceof Error) return `${err.message}: ${cause.message}`;
  return err.message;
}

const mediaType = (r: Response) =>
  r.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? '';

/** `retry-after-ms` (OpenAI) where sent, else `retry-after`. */
function retryAfterMs(headers: Headers): number | null {
  const ms = headers.get('retry-after-ms')?.trim();
  if (ms !== undefined && /^[0-9]{1,15}(?:\.[0-9]+)?$/.test(ms)) return Math.ceil(Number(ms));
  return parseRetryAfter(headers.get('retry-after'), Date.now());
}

/** The failure of an error status, from whatever its body says. */
function errorFailure(
  status: number,
  text: string,
  headers: Headers,
  requestId: string | null,
  key: EndpointKey | null,
) {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Not JSON (an HTML gateway page, plain text): the text itself is the message.
  }
  const obj = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
  const error = obj ? errorOf(parsed as Record<string, unknown>, true) : null;
  const e = error?.kind === 'provider_error' ? error : null;
  const said = e?.message ?? (text.trim() === '' ? null : text);
  const bodyId = obj ? str((parsed as Record<string, unknown>).request_id) : null;
  return failed(
    failureKindForResponse(status, e?.type ?? null, e?.code ?? null),
    {
      status,
      providerErrorType: field(e?.type ?? null, key),
      providerErrorCode: field(e?.code ?? null, key),
      message: message(said, key),
      requestId: requestId ?? field(bodyId, key),
      retryAfterMs: retryAfterMs(headers),
    },
    key,
  );
}

export class ChatCompletionsAdapter implements WireAdapter {
  readonly wire: LlmWire = 'chat_completions';
  readonly #fetch: ChatCompletionsFetch;
  readonly #limits: ChatCompletionsLimits;

  constructor(options: ChatCompletionsAdapterOptions = {}) {
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    const set = Object.entries(options.limits ?? {}).filter(([, v]) => v !== undefined);
    this.#limits = { ...CHAT_COMPLETIONS_LIMITS, ...Object.fromEntries(set) };
  }

  async call(endpoint: WireEndpoint, request: WireRequest): Promise<WireResult> {
    try {
      const problem = chatCompletionsBaseUrlProblem(endpoint.baseUrl);
      if (problem !== null) return failed('not_found', { message: problem });
      if (endpoint.key !== null && !HEADER_SAFE_KEY.test(endpoint.key.reveal())) {
        return failed('auth', {
          message: 'the endpoint key holds characters a header cannot carry',
        });
      }
      if (request.signal.aborted) return failed('aborted');
      if (!(request.deadlineAt > Date.now())) {
        return failed('timeout', { message: 'the deadline has passed' });
      }
      const built = buildRequest(endpoint, request);
      if (!built.ok) return built;
      const guard = new CallGuard(request.signal, request.deadlineAt);
      try {
        return await this.#send(endpoint, built, guard);
      } finally {
        guard.dispose();
      }
    } catch (err) {
      // Nothing thrown escapes `call`; reaching here is a bug in this adapter.
      return failed(
        'invalid_response',
        { message: `the adapter failed: ${describe(err)}` },
        endpoint.key,
      );
    }
  }

  /**
   * One JSON side-door request for the capability probe (`/models`, `/props`, `/api/show`, a public
   * model list), under the rules of `call`: the endpoint's base URL check, the key in the
   * Authorization header only (none when `endpoint.key` is null) and only to the base URL's own
   * origin, since the path is fixed and joined onto that origin; no redirect followed; the body read
   * within `maxBytes` and the error body within the error bound; the deadline and the signal end it.
   * Never rejects.
   */
  async fetchJson(endpoint: WireEndpoint, req: JsonRequest): Promise<JsonResult> {
    const key = endpoint.key;
    try {
      const problem = chatCompletionsBaseUrlProblem(endpoint.baseUrl);
      if (problem !== null) return failed('not_found', { message: problem });
      if (!FIXED_PATH.test(req.path)) return failed('unsupported', { message: 'not a fixed path' });
      if (key !== null && !HEADER_SAFE_KEY.test(key.reveal())) {
        return failed('auth', {
          message: 'the endpoint key holds characters a header cannot carry',
        });
      }
      if (req.signal.aborted) return failed('aborted');
      if (!(req.deadlineAt > Date.now())) return failed('timeout');
      const base = new URL(endpoint.baseUrl);
      const prefix = req.from === 'origin' ? '' : base.pathname.replace(/\/+$/, '');
      const url = new URL(`${base.origin}${prefix}${req.path}`);
      if (url.origin !== base.origin) return failed('unsupported', { message: 'another origin' });
      const headers: Record<string, string> = { accept: 'application/json' };
      if (req.body !== undefined) headers['content-type'] = 'application/json';
      if (key !== null) headers.authorization = `Bearer ${key.reveal()}`;
      const guard = new CallGuard(req.signal, req.deadlineAt);
      try {
        let response: Response | typeof ENDED;
        try {
          response = await guard.race(
            this.#fetch(url.href, {
              method: req.body === undefined ? 'GET' : 'POST',
              headers,
              ...(req.body === undefined ? {} : { body: JSON.stringify(req.body) }),
              redirect: 'manual',
              signal: guard.signal,
            }),
          );
        } catch (err) {
          if (guard.cause !== null) return failed(guard.cause);
          return failed('network', { message: message(describe(err), key) }, key);
        }
        if (response === ENDED) return failed(guard.cause ?? 'aborted');
        const status = response.status;
        if (response.type === 'opaqueredirect' || (status >= 300 && status < 400) || status === 0) {
          response.body?.cancel().catch(() => {});
          const text = `the endpoint answered with a redirect (${status}), which is not followed`;
          return failed('not_found', { status, message: text }, key);
        }
        const ok = status >= 200 && status < 300;
        const parts: Uint8Array[] = [];
        const read = await this.#read(
          response,
          guard,
          ok ? req.maxBytes : this.#limits.maxErrorBodyBytes,
          ok ? 'fail' : 'cut',
          (bytes) => {
            parts.push(bytes);
            return null;
          },
        );
        if (read.kind === 'ended') return failed(read.cause, { status });
        if (read.kind === 'problem') {
          return failed('invalid_response', { status, message: read.problem.message }, key);
        }
        if (read.kind === 'cut') return failed('network', { status, message: read.message }, key);
        if (!ok) return errorFailure(status, utf8(parts), response.headers, null, key);
        try {
          return { ok: true, status, value: (req.parse ?? JSON.parse)(utf8(parts)) as unknown };
        } catch {
          return failed('invalid_response', { status, message: 'the body is not JSON' });
        }
      } finally {
        guard.dispose();
      }
    } catch (err) {
      return failed('invalid_response', { message: `the adapter failed: ${describe(err)}` }, key);
    }
  }

  async #send(
    endpoint: WireEndpoint,
    built: Extract<ReturnType<typeof buildRequest>, { ok: true }>,
    guard: CallGuard,
  ): Promise<WireResult> {
    const key = endpoint.key;
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: built.stream ? 'text/event-stream' : 'application/json',
    };
    if (key !== null) headers.authorization = `Bearer ${key.reveal()}`;
    const sentAt = performance.now();
    let response: Response | typeof ENDED;
    try {
      response = await guard.race(
        this.#fetch(built.url, {
          method: 'POST',
          headers,
          body: JSON.stringify(built.body),
          redirect: 'manual',
          signal: guard.signal,
        }),
      );
    } catch (err) {
      if (guard.cause !== null) return failed(guard.cause);
      return failed('network', { message: message(describe(err), key) }, key);
    }
    if (response === ENDED) return failed(guard.cause ?? 'aborted');

    const status = response.status;
    const requestId = field(
      response.headers.get('x-request-id') ?? response.headers.get('request-id'),
      key,
    );
    if (response.type === 'opaqueredirect' || (status >= 300 && status < 400) || status === 0) {
      response.body?.cancel().catch(() => {});
      const message =
        `the endpoint answered with a redirect (${status}), which is not followed so that the key ` +
        'goes to the configured origin only: check the base URL';
      return failed('not_found', { status, message, requestId }, key);
    }
    if (status < 200 || status >= 300) {
      const parts: Uint8Array[] = [];
      const read = await this.#read(
        response,
        guard,
        this.#limits.maxErrorBodyBytes,
        'cut',
        (bytes) => {
          parts.push(bytes);
          return null;
        },
      );
      if (read.kind === 'ended') return failed(read.cause, { status, requestId });
      return errorFailure(status, utf8(parts), response.headers, requestId, key);
    }

    const thinking = endpoint.capabilities.thinkingFormat;
    const reader = new ReplyReader({
      maxToolCalls: this.#limits.maxToolCalls,
      think:
        thinking === 'think_tags' ? 'leading_or_close' : thinking === 'unknown' ? 'leading' : 'off',
    });
    const type = mediaType(response);
    const whole =
      type === 'application/json' || type.endsWith('+json') || (type === '' && !built.stream);
    const problemFailure = (p: ReplyProblem) =>
      p.kind === 'invalid'
        ? failed(
            'invalid_response',
            { status, message: p.message, requestId, usage: reader.usage },
            key,
          )
        : failed(
            failureKindForResponse(status, p.type, p.code),
            {
              status,
              providerErrorType: field(p.type, key),
              providerErrorCode: field(p.code, key),
              message: message(p.message, key),
              requestId,
              usage: reader.usage,
            },
            key,
          );

    const parts: Uint8Array[] = [];
    const decoder = new SseDecoder(this.#limits.maxLineChars);
    const read = await this.#read(
      response,
      guard,
      this.#limits.maxBodyBytes,
      'fail',
      (bytes, end) => {
        if (whole) {
          parts.push(bytes);
          return null;
        }
        const events = end ? decoder.end() : decoder.push(bytes);
        for (const e of events) {
          const problem = reader.event(e, performance.now());
          if (problem !== null) return problem;
          if (reader.done) return 'stop';
        }
        return null;
      },
    );
    if (read.kind === 'ended') {
      return failed(read.cause, { status, requestId, usage: reader.usage });
    }
    if (read.kind === 'cut') {
      const text = message(read.message, key);
      return failed('network', { status, message: text, requestId, usage: reader.usage }, key);
    }
    if (read.kind === 'problem') return problemFailure(read.problem);
    if (whole) {
      const text = utf8(parts);
      const problem =
        text.trim() === ''
          ? ({ kind: 'invalid', message: 'the body is empty' } as const)
          : reader.whole(text, performance.now());
      if (problem !== null) return problemFailure(problem);
    }

    const done = reader.finish({
      model: endpoint.model,
      sentAt,
      now: performance.now(),
      streamed: !whole,
      requestId,
      headerCost: headerCost(response.headers.get('x-litellm-response-cost')),
      clean: (text) => providerText(text, key, MAX_FIELD_CHARS),
      holdsKey: (text) => key !== null && key.scrub(text) !== text,
    });
    return done.ok ? done : problemFailure(done.problem);
  }

  /**
   * Reads the body under the guard and within `maxBytes`, handing each chunk to `onBytes` as it
   * arrives and then the end once (`end` true, no bytes). `onBytes` may end the read with a
   * problem, or with `stop` once the reply is complete. Past the bound the body is cut there
   * (`cut`, for an error body) or is an invalid response (`fail`).
   */
  async #read(
    response: Response,
    guard: CallGuard,
    maxBytes: number,
    overflow: 'cut' | 'fail',
    onBytes: (bytes: Uint8Array, end: boolean) => ReplyProblem | 'stop' | null,
  ): Promise<
    | { kind: 'done' }
    | { kind: 'ended'; cause: 'aborted' | 'timeout' }
    | { kind: 'cut'; message: string }
    | { kind: 'problem'; problem: ReplyProblem }
  > {
    const body = response.body?.getReader();
    const handle = (bytes: Uint8Array, end: boolean) => {
      try {
        return onBytes(bytes, end);
      } catch (err) {
        if (err instanceof SseLimitError) return { kind: 'invalid' as const, message: err.message };
        throw err;
      }
    };
    let total = 0;
    while (body !== undefined) {
      let step: Awaited<ReturnType<typeof body.read>> | typeof ENDED;
      try {
        step = await guard.race(body.read());
      } catch (err) {
        if (guard.cause !== null) return { kind: 'ended', cause: guard.cause };
        return { kind: 'cut', message: `the body was cut short: ${describe(err)}` };
      }
      if (step === ENDED) {
        body.cancel().catch(() => {});
        return { kind: 'ended', cause: guard.cause ?? 'aborted' };
      }
      if (step.done) break;
      total += step.value.byteLength;
      let result: ReplyProblem | 'stop' | null;
      if (total <= maxBytes) result = handle(step.value, false);
      else if (overflow === 'cut') {
        handle(step.value.subarray(0, step.value.byteLength - (total - maxBytes)), false);
        result = 'stop';
      } else result = invalid(`the response body is longer than ${maxBytes} bytes`);
      if (result === null) continue;
      body.cancel().catch(() => {});
      return result === 'stop' ? { kind: 'done' } : { kind: 'problem', problem: result };
    }
    const result = handle(new Uint8Array(0), true);
    return result === null || result === 'stop'
      ? { kind: 'done' }
      : { kind: 'problem', problem: result };
  }
}

function utf8(parts: readonly Uint8Array[]): string {
  const decoder = new TextDecoder();
  return parts.map((p) => decoder.decode(p, { stream: true })).join('') + decoder.decode();
}
