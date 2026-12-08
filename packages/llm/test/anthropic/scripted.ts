// A scripted transport for the Messages adapter's tests: a fetch function that records every
// request and answers with the next scripted response. A body is a list of chunks, each written
// after an optional pause; `hang` keeps the body open after the last chunk. Like undici, it errors
// the body with an AbortError when the request's signal fires, so abort and deadline behave as on
// a real connection.

export interface SeenRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

export interface ScriptedChunk {
  readonly text: string;
  readonly delayMs?: number;
}

export interface ScriptedResponse {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly chunks?: readonly (string | ScriptedChunk)[];
  /** Keep the body open after the last chunk until the request is aborted. */
  readonly hang?: boolean;
  /** Never answer at all (no headers) until the request is aborted. */
  readonly noHeaders?: boolean;
  /** Reject the fetch with this error, as a refused connection does. */
  readonly reject?: Error;
}

const abortError = () => new DOMException('This operation was aborted', 'AbortError');
const sleep = (ms: number, signal: AbortSignal | undefined) =>
  new Promise<void>((resolve, reject) => {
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

export type ScriptedFetch = ((
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>) & {
  readonly seen: SeenRequest[];
};

export function scriptedFetch(...script: ScriptedResponse[]): ScriptedFetch {
  const seen: SeenRequest[] = [];
  const queue = [...script];
  const fn = async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const text = await req.text();
    const headers: Record<string, string> = {};
    req.headers.forEach((v, k) => {
      headers[k] = v;
    });
    seen.push({
      url: req.url,
      method: req.method,
      headers,
      body: text === '' ? null : JSON.parse(text),
    });
    const step = queue.shift();
    if (step === undefined)
      throw new Error(`scripted fetch: no response for request ${seen.length}`);
    const signal = init?.signal ?? undefined;
    if (step.reject) throw step.reject;
    if (step.noHeaders) {
      await new Promise<never>((_, reject) => {
        if (signal?.aborted) reject(abortError());
        signal?.addEventListener('abort', () => reject(abortError()), { once: true });
      });
    }
    const encoder = new TextEncoder();
    const chunks = (step.chunks ?? []).map((c) => (typeof c === 'string' ? { text: c } : c));
    let i = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          signal?.addEventListener('abort', () => controller.error(abortError()), { once: true });
        },
        async pull(controller) {
          const chunk = chunks[i];
          if (chunk === undefined) {
            if (step.hang) {
              await new Promise<void>(() => {});
              return;
            }
            controller.close();
            return;
          }
          i += 1;
          try {
            if (chunk.delayMs) await sleep(chunk.delayMs, signal);
            controller.enqueue(encoder.encode(chunk.text));
          } catch (err) {
            controller.error(err);
          }
        },
      },
      { highWaterMark: 0 },
    );
    return new Response(body, {
      status: step.status ?? 200,
      headers: step.headers ?? { 'content-type': 'text/event-stream; charset=utf-8' },
    });
  };
  return Object.assign(fn, { seen });
}

/** One SSE event as the Messages API writes it. */
export const sse = (event: string, data: unknown): string =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

export const messageStart = (usage: Record<string, unknown> = {}) =>
  sse('message_start', {
    type: 'message_start',
    message: {
      model: 'claude-haiku-5-5',
      id: 'msg_test_1',
      type: 'message',
      role: 'assistant',
      content: [],
      container: null,
      stop_reason: null,
      stop_sequence: null,
      stop_details: null,
      usage: {
        input_tokens: 20,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        output_tokens: 1,
        ...usage,
      },
    },
  });

export const textBlock = (index: number, text: string) =>
  sse('content_block_start', {
    type: 'content_block_start',
    index,
    content_block: { type: 'text', text: '' },
  }) +
  sse('content_block_delta', {
    type: 'content_block_delta',
    index,
    delta: { type: 'text_delta', text },
  }) +
  sse('content_block_stop', { type: 'content_block_stop', index });

export const messageDelta = (
  stopReason: string,
  usage: Record<string, unknown> = {},
  stopDetails: unknown = null,
) =>
  sse('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null, stop_details: stopDetails },
    usage: {
      input_tokens: 20,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: 7,
      output_tokens_details: { thinking_tokens: 0 },
      ...usage,
    },
  });

export const messageStop = () => sse('message_stop', { type: 'message_stop' });

/** A complete stream: start, one text block, the stop reason, stop. */
export const completeStream = (
  text: string,
  stopReason = 'end_turn',
  stopDetails: unknown = null,
) => [messageStart(), textBlock(0, text), messageDelta(stopReason, {}, stopDetails), messageStop()];
