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
import Anthropic from '@anthropic-ai/sdk';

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

/** The SDK client with its credential chain switched off: only the key given is ever sent. */
class KeyOnlyClient extends Anthropic {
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

function client(target: TransportTarget, limits: CallLimits): Anthropic {
  return new KeyOnlyClient({
    apiKey: null,
    authToken: null,
    baseURL: messagesSdkBaseUrl(target.baseUrl),
    ...(target.fetch === undefined ? {} : { fetch: target.fetch }),
    maxRetries: 0,
    timeout: limits.timeoutMs,
    logLevel: 'off',
    openTelemetry: false,
    defaultHeaders: { 'x-api-key': target.key, 'anthropic-version': MESSAGES_API_VERSION },
  });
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
  const { data, response } = await client(target, limits)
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
  return client(target, limits).messages.countTokens(params, options(limits));
}

/** `GET /v1/models/{id}`: the model record, as JSON. */
export async function retrieveModel(
  target: TransportTarget,
  model: string,
  limits: CallLimits,
): Promise<unknown> {
  return client(target, limits).models.retrieve(model, {}, options(limits));
}

/** At most this many pages of `GET /v1/models` (20 models each) are read. */
const MAX_MODEL_PAGES = 10;

/** `GET /v1/models`, every page up to MAX_MODEL_PAGES: the model records, as JSON. */
export async function listModels(target: TransportTarget, limits: CallLimits): Promise<unknown[]> {
  let page = await client(target, limits).models.list({}, options(limits));
  const out: unknown[] = [...page.data];
  for (let n = 1; n < MAX_MODEL_PAGES && page.hasNextPage(); n++) {
    page = await page.getNextPage();
    out.push(...page.data);
  }
  return out;
}

/** What went wrong, read from whatever the SDK (or the fetch under it) threw. */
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
  | { readonly kind: 'aborted' }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'connection'; readonly message: string }
  /** SSE data that is not JSON. */
  | { readonly kind: 'unparseable'; readonly message: string }
  | { readonly kind: 'other'; readonly message: string };

const MAX_MESSAGE = 500;
const short = (text: string) =>
  text.length > MAX_MESSAGE ? `${text.slice(0, MAX_MESSAGE)}…` : text;
const str = (x: unknown): string | null => (typeof x === 'string' ? x : null);

function bodyRequestId(body: unknown): string | null {
  return typeof body === 'object' && body !== null && 'request_id' in body
    ? str((body as { request_id: unknown }).request_id)
    : null;
}

export function classifyError(err: unknown): TransportError {
  if (err instanceof Anthropic.APIUserAbortError) return { kind: 'aborted' };
  if (err instanceof Anthropic.APIConnectionTimeoutError) return { kind: 'timeout' };
  if (err instanceof Anthropic.APIConnectionError) {
    return { kind: 'connection', message: short(err.message) };
  }
  if (err instanceof Anthropic.APIError) {
    const requestId = str(err.requestID) ?? bodyRequestId(err.error);
    const common = {
      errorType: str(err.type),
      errorCode: err.errorCode,
      message: err.apiMessage ?? short(err.message),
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
  if (err instanceof SyntaxError) return { kind: 'unparseable', message: short(err.message) };
  return { kind: 'other', message: short(err instanceof Error ? err.message : String(err)) };
}
