// A scripted OpenAI-compatible server for the Chat Completions adapter's tests: a fetch function
// that records every request and answers with the next scripted response. Every response here is
// synthetic, written from a server's documentation or observed behaviour, not recorded; the
// recordings are replayed in evals/wire/test/chat-completions-adapter.test.ts. As undici does, the
// body errors with an AbortError when the request's signal fires.

import { type EndpointCapabilities, UNKNOWN_CAPABILITIES } from '@agentic-dasher/shared';
import { EndpointKey, type Message, type WireEndpoint, type WireRequest } from '../../src/index.ts';

export interface SeenRequest {
  readonly url: string;
  readonly method: string;
  readonly redirect: RequestRedirect;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Record<string, unknown>;
}

export interface Step {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  /** Written in order; a number is a pause in milliseconds before the next piece. */
  readonly body?: readonly (string | Uint8Array | number)[];
  /** Keep the body open after its last piece until the request is aborted. */
  readonly hang?: boolean;
  /** Send no headers at all until the request is aborted. */
  readonly silent?: boolean;
  /** Reject the fetch, as a refused connection does. */
  readonly reject?: Error;
}

export type ScriptedFetch = ((
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>) & {
  readonly seen: SeenRequest[];
};

const abortError = () => new DOMException('This operation was aborted', 'AbortError');

function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(abortError());
      },
      { once: true },
    );
  });
}

export const SSE_HEADERS = { 'content-type': 'text/event-stream' } as const;

export function scripted(...steps: Step[]): ScriptedFetch {
  const seen: SeenRequest[] = [];
  const queue = [...steps];
  const encoder = new TextEncoder();
  const fn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    const text = await req.text();
    const headers: Record<string, string> = {};
    req.headers.forEach((v, k) => {
      headers[k] = v;
    });
    seen.push({
      url: req.url,
      method: req.method,
      redirect: init?.redirect ?? 'follow',
      headers,
      body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>),
    });
    const step = queue.shift();
    if (step === undefined) throw new Error(`scripted: no response for request ${seen.length}`);
    const signal = init?.signal ?? undefined;
    if (step.reject) throw step.reject;
    if (step.silent) {
      await new Promise<never>((_, reject) => {
        if (signal?.aborted) reject(abortError());
        signal?.addEventListener('abort', () => reject(abortError()), { once: true });
      });
    }
    const pieces = [...(step.body ?? [])];
    const body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          signal?.addEventListener('abort', () => controller.error(abortError()), { once: true });
        },
        async pull(controller) {
          try {
            for (;;) {
              const piece = pieces.shift();
              if (piece === undefined) {
                if (step.hang) await new Promise<void>(() => {});
                controller.close();
                return;
              }
              if (typeof piece === 'number') {
                await pause(piece, signal);
                continue;
              }
              controller.enqueue(typeof piece === 'string' ? encoder.encode(piece) : piece);
              return;
            }
          } catch (err) {
            controller.error(err);
          }
        },
      },
      { highWaterMark: 0 },
    );
    return new Response(body, { status: step.status ?? 200, headers: step.headers ?? SSE_HEADERS });
  };
  return Object.assign(fn, { seen });
}

/** One SSE event as a data-only OpenAI-compatible stream writes it. */
export const data = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`;
export const DONE = 'data: [DONE]\n\n';

/** A chunk with one choice's delta and optional finish reason. */
export function chunk(
  delta: Record<string, unknown>,
  finish: string | null = null,
  extra: Record<string, unknown> = {},
): string {
  return data({
    id: 'chatcmpl-test-1',
    object: 'chat.completion.chunk',
    created: 1_800_000_000,
    model: 'test-model',
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...extra,
  });
}

/** The usage chunk `stream_options.include_usage` adds: no choices, the usage alone. */
export const usageChunk = (usage: Record<string, unknown>): string =>
  data({
    id: 'chatcmpl-test-1',
    object: 'chat.completion.chunk',
    created: 1_800_000_000,
    model: 'test-model',
    choices: [],
    usage,
  });

/** A complete streamed text reply with usage, as OpenAI sends it. */
export function textStream(
  text: string,
  finish = 'stop',
  usage: Record<string, unknown> = { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
): string[] {
  return [
    chunk({ role: 'assistant', content: '' }),
    chunk({ content: text }),
    chunk({}, finish),
    usageChunk(usage),
    DONE,
  ];
}

export const KEY_TEXT = 'sk-test-0123456789abcdefghijklmnop';

export const user = (text: string): Message => ({
  role: 'user',
  content: [{ type: 'text', text }],
});

export function endpoint(
  capabilities: Partial<EndpointCapabilities> = {},
  overrides: Partial<WireEndpoint> = {},
): WireEndpoint {
  return {
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'test-model',
    key: new EndpointKey(KEY_TEXT),
    capabilities: { ...UNKNOWN_CAPABILITIES, ...capabilities },
    ...overrides,
  };
}

export function request(overrides: Partial<WireRequest> = {}): WireRequest {
  return {
    system: [{ text: 'You are terse.' }],
    messages: [user('Say hi.')],
    tools: [],
    toolChoice: { type: 'auto' },
    output: null,
    effort: 'medium',
    maxOutputTokens: 256,
    cachePrefix: false,
    signal: new AbortController().signal,
    deadlineAt: Date.now() + 10_000,
    ...overrides,
  };
}
