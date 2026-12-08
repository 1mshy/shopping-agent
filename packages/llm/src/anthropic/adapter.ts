// The native Anthropic Messages adapter (S§5.7): a WireAdapter for the wire `anthropic_messages`.
// `call` maps the neutral request to `POST /v1/messages` (request.ts), streams the reply
// (transport.ts, the one module that imports the SDK), reads it (reply.ts) and resolves with the
// neutral reply or a typed failure. It never rejects and never retries. The request's deadline is
// the timeout of the whole call, body included (the SDK's own timeout covers the fetch only, up to
// the headers), and its AbortSignal is passed through; either ends the call promptly, even when
// the transport does not notice, and the failure carries the usage seen so far.
//
// The probe's entry points on this wire are here too (`getModel`, `listModels`, `countTokens`);
// they are not part of the WireAdapter seam.
import type { LlmWire } from '@agentic-dasher/shared';
import {
  failureKindForResponse,
  parseRetryAfter,
  type WireFailure,
  type WireFailureKind,
  wireFailure,
} from '../seam/failure.ts';
import type { EndpointKey } from '../seam/key.ts';
import type { Usage, WireAdapter, WireEndpoint, WireRequest, WireResult } from '../seam/seam.ts';
import {
  type Finished,
  type MessagesModelRecord,
  modelRecord,
  readWholeMessage,
  StreamReader,
} from './reply.ts';
import { buildMessagesBody, buildPrompt, type MessagesRequestBody } from './request.ts';
import {
  type CallLimits,
  classifyError,
  countTokens,
  listModels,
  type MessagesFetch,
  openMessages,
  retrieveModel,
  type TransportTarget,
} from './transport.ts';

export interface MessagesAdapterOptions {
  /** The transport's fetch (the SDK's `fetch` option): tests replay recordings through it. */
  readonly fetch?: MessagesFetch;
  /**
   * Sees each Messages request body after it is built and checked, before it is sent: a deep copy,
   * with no key in it (the key is a header). For the request log the eval asserts on
   * (`assertRequestRules`). If it throws, the request is not sent and the call fails `unsupported`.
   */
  readonly onRequest?: (body: MessagesRequestBody) => void;
}

/** A probe entry point's result. */
export type MessagesProbeResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly failure: WireFailure };

export interface MessagesProbeLimits {
  readonly signal: AbortSignal;
  readonly deadlineAt: number;
}

/** What a probe's token count needs of a request. */
export type MessagesCountTokensRequest = Pick<
  WireRequest,
  'system' | 'messages' | 'tools' | 'toolChoice' | 'cachePrefix' | 'signal' | 'deadlineAt'
>;

/** setTimeout's largest delay; a longer one would fire at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;
const ENDED = Symbol('ended');

/**
 * The call's own end: the caller's signal or the deadline, whichever comes first, as one signal
 * for the transport and a promise to race every read against.
 */
class CallGuard {
  readonly #controller = new AbortController();
  readonly #caller: AbortSignal;
  readonly #onAbort = () => this.#end('aborted');
  #timer: ReturnType<typeof setTimeout> | undefined;
  #cause: 'aborted' | 'timeout' | null = null;
  readonly #ended: Promise<typeof ENDED>;
  #resolveEnded: (value: typeof ENDED) => void = () => {};

  constructor(caller: AbortSignal, deadlineAt: number) {
    this.#caller = caller;
    this.#ended = new Promise((resolve) => {
      this.#resolveEnded = resolve;
    });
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
    if (this.#cause !== null) return;
    this.#cause = cause;
    this.#controller.abort();
    this.#resolveEnded(ENDED);
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  /** Why the call ended early, or null. */
  get cause(): 'aborted' | 'timeout' | null {
    return this.#cause;
  }

  /** The promise's value, or ENDED if the call ends first (the promise's own end is ignored). */
  race<T>(promise: Promise<T>): Promise<T | typeof ENDED> {
    promise.catch(() => {});
    return Promise.race([promise, this.#ended]);
  }

  /** Releases the timer and the listener, and the transport's connection if still open. */
  dispose(): void {
    clearTimeout(this.#timer);
    this.#caller.removeEventListener('abort', this.#onAbort);
    if (!this.#controller.signal.aborted) this.#controller.abort();
  }
}

const describe = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** A failure from whatever the transport threw, unless the call's own end explains it. */
function failureFromError(
  err: unknown,
  guard: CallGuard,
  usage: Usage | null,
  key: EndpointKey,
): WireFailure {
  if (guard.cause !== null) return wireFailure(guard.cause, { usage });
  const e = classifyError(err);
  switch (e.kind) {
    case 'http':
      return wireFailure(
        failureKindForResponse(e.status, e.errorType, e.errorCode),
        {
          status: e.status,
          providerErrorType: e.errorType,
          providerErrorCode: e.errorCode,
          message: e.message,
          requestId: e.requestId,
          retryAfterMs: parseRetryAfter(e.retryAfter, Date.now()),
          usage,
        },
        key,
      );
    case 'stream_error':
      return wireFailure(
        failureKindForResponse(200, e.errorType, e.errorCode),
        {
          status: 200,
          providerErrorType: e.errorType,
          providerErrorCode: e.errorCode,
          message: e.message,
          requestId: e.requestId,
          usage,
        },
        key,
      );
    case 'aborted':
      return wireFailure('aborted', { usage });
    case 'timeout':
      return wireFailure('timeout', { usage });
    case 'connection':
      return wireFailure('network', { message: e.message, usage }, key);
    case 'unparseable':
      return wireFailure(
        'invalid_response',
        { message: `unparseable event: ${e.message}`, usage },
        key,
      );
    case 'other':
      return wireFailure('invalid_response', { message: e.message, usage }, key);
  }
}

const fail = (
  kind: WireFailureKind,
  message: string | null = null,
  key: EndpointKey | null = null,
): { ok: false; failure: WireFailure } => ({
  ok: false,
  failure: wireFailure(kind, { message }, key),
});

/** Nothing sent when the call has already ended or cannot be made. */
function precheck(
  endpoint: WireEndpoint,
  signal: AbortSignal,
  deadlineAt: number,
): { ok: false; failure: WireFailure } | { ok: true; key: EndpointKey } {
  if (signal.aborted) return fail('aborted');
  if (!Number.isFinite(deadlineAt) || deadlineAt - Date.now() <= 0) {
    return fail('timeout', 'the deadline has passed');
  }
  if (endpoint.key === null) return fail('auth', 'the endpoint has no key');
  return { ok: true, key: endpoint.key };
}

const limitsOf = (guard: CallGuard, deadlineAt: number): CallLimits => ({
  signal: guard.signal,
  timeoutMs: Math.min(MAX_TIMER_MS, Math.max(1, Math.ceil(deadlineAt - Date.now()))),
});

export class MessagesAdapter implements WireAdapter {
  readonly wire: LlmWire = 'anthropic_messages';
  readonly #fetch: MessagesFetch | undefined;
  readonly #onRequest: ((body: MessagesRequestBody) => void) | undefined;

  constructor(options: MessagesAdapterOptions = {}) {
    this.#fetch = options.fetch;
    this.#onRequest = options.onRequest;
  }

  #target(endpoint: WireEndpoint, key: EndpointKey): TransportTarget {
    return { baseUrl: endpoint.baseUrl, key: key.reveal(), fetch: this.#fetch };
  }

  async call(endpoint: WireEndpoint, request: WireRequest): Promise<WireResult> {
    try {
      const pre = precheck(endpoint, request.signal, request.deadlineAt);
      if (!pre.ok) return pre;
      const built = buildMessagesBody(endpoint, request);
      if (!built.ok) return built;
      if (this.#onRequest !== undefined) {
        try {
          this.#onRequest(structuredClone(built.value));
        } catch (err) {
          return fail('unsupported', `the request observer refused the request: ${describe(err)}`);
        }
      }
      const guard = new CallGuard(request.signal, request.deadlineAt);
      try {
        return await this.#stream(endpoint, pre.key, built.value, request.deadlineAt, guard);
      } finally {
        guard.dispose();
      }
    } catch (err) {
      // Nothing thrown escapes `call`; reaching here is a bug in this adapter.
      return fail('invalid_response', `the adapter failed: ${describe(err)}`, endpoint.key);
    }
  }

  async #stream(
    endpoint: WireEndpoint,
    key: EndpointKey,
    body: MessagesRequestBody,
    deadlineAt: number,
    guard: CallGuard,
  ): Promise<WireResult> {
    const sentAt = performance.now();
    let opened: Awaited<ReturnType<typeof openMessages>> | typeof ENDED;
    try {
      opened = await guard.race(
        openMessages(this.#target(endpoint, key), body, limitsOf(guard, deadlineAt)),
      );
    } catch (err) {
      return { ok: false, failure: failureFromError(err, guard, null, key) };
    }
    if (opened === ENDED) return { ok: false, failure: wireFailure(guard.cause ?? 'aborted') };
    const ctx = { model: endpoint.model, key, requestId: opened.requestId, sentAt };
    const done = (finished: Finished): WireResult =>
      finished.ok
        ? finished
        : {
            ok: false,
            failure: wireFailure(
              'invalid_response',
              { message: finished.message, usage: finished.usage },
              key,
            ),
          };

    const mediaType = opened.contentType?.split(';')[0]?.trim().toLowerCase() ?? '';
    if (mediaType === 'application/json' || mediaType.endsWith('+json')) {
      let text: string | typeof ENDED;
      try {
        text = await guard.race(opened.text());
      } catch (err) {
        return { ok: false, failure: failureFromError(err, guard, null, key) };
      }
      if (text === ENDED) return { ok: false, failure: wireFailure(guard.cause ?? 'aborted') };
      return done(readWholeMessage(text, ctx, performance.now()));
    }

    const reader = new StreamReader(ctx);
    const events = opened.events[Symbol.asyncIterator]();
    const stop = () => {
      events.return?.().catch(() => {});
    };
    for (;;) {
      let step: IteratorResult<unknown> | typeof ENDED;
      try {
        step = await guard.race(events.next());
      } catch (err) {
        return { ok: false, failure: failureFromError(err, guard, reader.usageSoFar(), key) };
      }
      if (step === ENDED) {
        stop();
        // A reply read to its message_stop is whole, whatever ended the call just after.
        if (reader.stopped) break;
        return {
          ok: false,
          failure: wireFailure(guard.cause ?? 'aborted', { usage: reader.usageSoFar() }),
        };
      }
      if (step.done) break;
      const problem = reader.handle(step.value, performance.now());
      if (problem !== null) {
        stop();
        return {
          ok: false,
          failure: wireFailure(
            'invalid_response',
            { message: problem, usage: reader.usageSoFar() },
            key,
          ),
        };
      }
    }
    // The SDK's stream ends quietly when its signal fires, so the call's own end is checked first.
    if (guard.cause !== null && !reader.stopped) {
      return { ok: false, failure: wireFailure(guard.cause, { usage: reader.usageSoFar() }) };
    }
    return done(reader.finish(performance.now()));
  }

  /** Runs one probe request under the same deadline and signal rules as `call`. */
  async #probe<T>(
    endpoint: WireEndpoint,
    limits: MessagesProbeLimits,
    send: (target: TransportTarget, callLimits: CallLimits) => Promise<unknown>,
    read: (raw: unknown) => T | null,
    what: string,
  ): Promise<MessagesProbeResult<T>> {
    try {
      const pre = precheck(endpoint, limits.signal, limits.deadlineAt);
      if (!pre.ok) return pre;
      const guard = new CallGuard(limits.signal, limits.deadlineAt);
      try {
        let raw: unknown;
        try {
          raw = await guard.race(
            send(this.#target(endpoint, pre.key), limitsOf(guard, limits.deadlineAt)),
          );
        } catch (err) {
          return { ok: false, failure: failureFromError(err, guard, null, pre.key) };
        }
        if (raw === ENDED) return { ok: false, failure: wireFailure(guard.cause ?? 'aborted') };
        const value = read(raw);
        if (value === null) return fail('invalid_response', `the reply is not ${what}`);
        return { ok: true, value };
      } finally {
        guard.dispose();
      }
    } catch (err) {
      return fail('invalid_response', `the adapter failed: ${describe(err)}`, endpoint.key);
    }
  }

  /** Probe step 1: `GET /v1/models/{model}` for the endpoint's model. */
  getModel(
    endpoint: WireEndpoint,
    limits: MessagesProbeLimits,
  ): Promise<MessagesProbeResult<MessagesModelRecord>> {
    return this.#probe(
      endpoint,
      limits,
      (target, l) => retrieveModel(target, endpoint.model, l),
      modelRecord,
      'a model record',
    );
  }

  /** The models the key can use (`GET /v1/models`), for the first-run wizard. */
  listModels(
    endpoint: WireEndpoint,
    limits: MessagesProbeLimits,
  ): Promise<MessagesProbeResult<readonly MessagesModelRecord[]>> {
    return this.#probe(
      endpoint,
      limits,
      (target, l) => listModels(target, l),
      (raw) => {
        if (!Array.isArray(raw)) return null;
        const records = raw.map(modelRecord);
        return records.every((r) => r !== null) ? (records as MessagesModelRecord[]) : null;
      },
      'a model list',
    );
  }

  /** `POST /v1/messages/count_tokens`: the input tokens of a request's prompt. */
  async countTokens(
    endpoint: WireEndpoint,
    request: MessagesCountTokensRequest,
  ): Promise<MessagesProbeResult<number>> {
    const prompt = buildPrompt(endpoint, request);
    if (!prompt.ok) return prompt;
    const body = { model: endpoint.model, ...prompt.value };
    return this.#probe(
      endpoint,
      request,
      (target, l) => countTokens(target, body, l),
      (raw) => {
        const n =
          typeof raw === 'object' && raw !== null
            ? (raw as { input_tokens?: unknown }).input_tokens
            : null;
        return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
      },
      'a token count',
    );
  }
}
