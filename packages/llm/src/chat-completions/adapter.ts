// The Chat Completions adapter (S§5.7): a WireAdapter for `chat_completions`, the baseline wire to
// any OpenAI-compatible server, over raw `fetch` with no SDK. `call` builds the body (request.ts),
// posts it to `{baseUrl}/chat/completions`, reads the SSE stream (sse.ts) or the whole reply
// (reply.ts), and resolves with the neutral reply or a typed failure. It never rejects.
//
// One attempt per call: it never retries, never sleeps and keeps no breaker state (the harness
// owns them). The caller's AbortSignal and the deadline end the call at any point, body included.
// The base URL is the operator's and may be a LAN or loopback address (Ollama), so it does not go
// through the SSRF guard; the key therefore goes to that origin only: redirects are not followed.
// The key is in the Authorization header and nowhere else, and every provider string in a failure
// is scrubbed of it and capped. Everything read is bounded: a line, the body, the tool calls, and
// the time by the deadline.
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
import type { WireAdapter, WireEndpoint, WireRequest, WireResult } from '../seam/seam.ts';
import { decimalCost, errorOf, type ReplyProblem, ReplyReader, str } from './reply.ts';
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

/** The most characters of a provider's text kept in a failure. */
const MAX_MESSAGE_CHARS = 1000;

export type ChatCompletionsFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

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

/** A provider's text for a failure: scrubbed of the key before it is cut, then capped. */
function capped(text: string | null, key: EndpointKey | null): string | null {
  if (text === null) return null;
  const clean = key === null ? text : key.scrub(text);
  return clean.length > MAX_MESSAGE_CHARS ? `${clean.slice(0, MAX_MESSAGE_CHARS)}…` : clean;
}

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
  const message = e?.message ?? (text.trim() === '' ? null : text);
  const bodyId = obj ? str((parsed as Record<string, unknown>).request_id) : null;
  return failed(
    failureKindForResponse(status, e?.type ?? null, e?.code ?? null),
    {
      status,
      providerErrorType: e?.type ?? null,
      providerErrorCode: e?.code ?? null,
      message: capped(message, key),
      requestId: requestId ?? bodyId,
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
      return failed('network', { message: capped(describe(err), key) }, key);
    }
    if (response === ENDED) return failed(guard.cause ?? 'aborted');

    const status = response.status;
    const requestId = response.headers.get('x-request-id') ?? response.headers.get('request-id');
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
      if (read.kind === 'ended') return failed(read.cause, { status });
      return errorFailure(status, utf8(parts), response.headers, requestId, key);
    }

    const reader = new ReplyReader(this.#limits.maxToolCalls);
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
              providerErrorType: p.type,
              providerErrorCode: p.code,
              message: capped(p.message, key),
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
    if (read.kind === 'ended') return failed(read.cause, { status, usage: reader.usage });
    if (read.kind === 'cut') {
      const message = capped(read.message, key);
      return failed('network', { status, message, requestId, usage: reader.usage }, key);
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
      headerCost: decimalCost(response.headers.get('x-litellm-response-cost')),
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
