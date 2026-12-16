// Scripted servers for the probe's tests. `routed` answers each request from a function of what was
// asked (method, path, body), so a probe's requests need no fixed order. `recorded` serves a
// committed evals/wire recording as it was received (status, headers, chunks); the request is not
// compared byte for byte (the probe's bodies differ from the recorder's: its caps are smaller and
// the adapters add their own fields), so each route picks the recording that answers the question
// the request asks. `chatServer` is a synthetic OpenAI-compatible server written from the reply
// shapes each server documents: nothing it sends was recorded.
import { readFileSync } from 'node:fs';
import type { ProbeFetch } from '../../src/index.ts';
import { LONG_PREFIX } from '../../src/probe/common.ts';

export interface Seen {
  readonly url: string;
  readonly path: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  // biome-ignore lint/suspicious/noExplicitAny: request bodies are read loosely by the routes.
  readonly body: any;
}

export interface Reply {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly chunks?: readonly (string | Uint8Array)[];
  /** Keep the body (or, with no chunks, the headers) back until the request is aborted. */
  readonly hang?: boolean;
  /** Milliseconds to wait before each chunk is delivered (by index); absent: none. */
  readonly delaysMs?: readonly number[];
  readonly reject?: Error;
}

export type RoutedFetch = ProbeFetch & { readonly seen: Seen[] };

const abortError = () => new DOMException('This operation was aborted', 'AbortError');

export function routed(route: (req: Seen) => Reply): RoutedFetch {
  const seen: Seen[] = [];
  const fn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    const text = await req.text();
    const headers: Record<string, string> = {};
    req.headers.forEach((v, k) => {
      headers[k] = v;
    });
    const url = new URL(req.url);
    const s: Seen = {
      url: req.url,
      path: url.pathname,
      method: req.method,
      headers,
      body: text === '' ? null : JSON.parse(text),
    };
    seen.push(s);
    const reply = route(s);
    const signal = init?.signal ?? undefined;
    if (reply.reject) throw reply.reject;
    // As fetch does unless told `redirect: 'manual'`: the request goes again to the new place.
    const location = reply.headers?.location;
    const status = reply.status ?? 200;
    if (location !== undefined && status >= 300 && status < 400 && init?.redirect !== 'manual') {
      return fn(new URL(location, req.url).href, init);
    }
    if (reply.hang && (reply.chunks ?? []).length === 0) {
      await new Promise<never>((_, reject) => {
        if (signal?.aborted) reject(abortError());
        signal?.addEventListener('abort', () => reject(abortError()), { once: true });
      });
    }
    const chunks = [...(reply.chunks ?? [])];
    const delays = [...(reply.delaysMs ?? [])];
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          signal?.addEventListener('abort', () => controller.error(abortError()), { once: true });
        },
        async pull(controller) {
          const next = chunks.shift();
          if (next === undefined) {
            if (reply.hang) await new Promise<void>(() => {});
            controller.close();
            return;
          }
          const wait = delays.shift() ?? 0;
          if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
          if (signal?.aborted) return;
          controller.enqueue(typeof next === 'string' ? encoder.encode(next) : next);
        },
      },
      { highWaterMark: 0 },
    );
    return new Response(body, {
      status: reply.status ?? 200,
      headers: reply.headers ?? { 'content-type': 'text/event-stream' },
    });
  };
  return Object.assign(fn, { seen });
}

export const json = (value: unknown, status = 200): Reply => ({
  status,
  headers: { 'content-type': 'application/json' },
  chunks: [JSON.stringify(value)],
});

export const notFound = (): Reply => json({ error: { message: 'not found' } }, 404);

/** A connection that never answers: what a route gives a request no recording holds. */
export const noRecording = (what: string): Reply => ({
  reject: new TypeError(`fetch failed: no recording holds ${what}`),
});

const FIXTURES = new URL('../../../../evals/wire/fixtures/', import.meta.url);

/**
 * A committed recording's response, chunk for chunk; `paced`: each chunk after the first held back
 * by the gap the recorder saw before it (`atMs`), so the chunks arrive as far apart as they did.
 */
export function recorded(
  set: 'anthropic' | 'anthropic-compat',
  name: string,
  paced = false,
): Reply {
  const file = new URL(`${set}/claude-haiku-5-5/${name}.json`, FIXTURES);
  const f = JSON.parse(readFileSync(file, 'utf8')) as {
    response: {
      status: number;
      headers: Record<string, string>;
      chunks: { atMs?: number; utf8?: string; base64?: string }[];
    };
  };
  const at = f.response.chunks.map((c) => c.atMs ?? 0);
  return {
    status: f.response.status,
    headers: f.response.headers,
    chunks: f.response.chunks.map((c) =>
      c.base64 !== undefined ? Uint8Array.from(Buffer.from(c.base64, 'base64')) : (c.utf8 ?? ''),
    ),
    ...(paced
      ? { delaysMs: at.map((t, i) => (i === 0 ? 0 : Math.max(0, t - (at[i - 1] ?? 0)))) }
      : {}),
  };
}

/** The recorded request body of a recording, for the tests that compare questions. */
export function recordedBody(set: 'anthropic' | 'anthropic-compat', name: string): unknown {
  const file = new URL(`${set}/claude-haiku-5-5/${name}.json`, FIXTURES);
  return (JSON.parse(readFileSync(file, 'utf8')) as { request: { body: unknown } }).request.body;
}

/** The text of the last user turn of a Chat Completions or Messages body. */
export function lastUserText(body: { messages?: unknown }): string {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const last = messages.findLast((m: { role?: string }) => m.role === 'user');
  const content = last?.content;
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.map((p: { text?: string }) => p.text ?? '').join('') : '';
}

// ---- Routes to the committed recordings of Claude Haiku 5.5 ----

export const MODEL = 'claude-haiku-5-5';

/** Whether a schema is the one the recordings were made with: a product record (brand, model). */
const recordedSchema = (schema: { required?: unknown } | undefined) =>
  JSON.stringify(schema?.required) === '["brand","model"]';

const messages = (name: string) => recorded('anthropic', name);

/** Which Messages recording answers a probe request. */
export function messagesRoute(req: Seen): Reply {
  if (req.method === 'GET' && req.path === `/v1/models/${MODEL}`)
    return messages('messages-model-get');
  if (req.method !== 'POST' || req.path !== '/v1/messages') return notFound();
  const b = req.body;
  const question = lastUserText(b);
  if (Array.isArray(b.system))
    return messages(question.includes('done') ? 'messages-cache-second' : 'messages-cache-first');
  if (b.tools?.some((t: { strict?: boolean }) => t.strict === true))
    return noRecording('a strict tool');
  if (b.tool_choice?.type === 'any') return messages('messages-tool-choice-any-parallel');
  if (b.tool_choice?.type === 'none') return messages('messages-tool-choice-none');
  if (b.tools !== undefined) return messages('messages-tool-auto');
  // The recording answered the product-record schema; a request for another schema is a question
  // it does not answer.
  if (b.output_config?.format !== undefined) {
    return recordedSchema(b.output_config.format.schema)
      ? messages('messages-json-schema')
      : noRecording('this schema');
  }
  if (question.startsWith('Count')) return messages('messages-stream-max-tokens');
  if (b.thinking?.type === 'disabled' && question.includes('391'))
    return messages('messages-thinking-disabled');
  return noRecording('this request');
}

const compat = (name: string) => recorded('anthropic-compat', name);

/** Which compatibility-endpoint recording answers a Chat Completions probe request. */
export function compatRoute(req: Seen): Reply {
  if (req.method === 'GET' && req.path === '/v1/models') return compat('models-list');
  if (req.method !== 'POST' || req.path !== '/v1/chat/completions') return notFound();
  const b = req.body;
  const question = lastUserText(b);
  const roles = b.messages.map((m: { role: string }) => m.role);
  if (b.response_format?.type === 'json_object') return compat('json-object');
  if (b.response_format?.type === 'json_schema') {
    return recordedSchema(b.response_format.json_schema?.schema)
      ? compat('json-schema-strict')
      : noRecording('this schema');
  }
  if (b.tools?.some((t: { function: { strict?: boolean } }) => t.function.strict === true))
    return noRecording('a strict tool');
  if (roles.includes('tool')) return compat('tool-result-followup');
  if (b.tool_choice === 'required') return compat('tool-required-parallel');
  if (b.tool_choice === 'none') return compat('tool-choice-none');
  if (b.tools !== undefined) return compat('tool-auto');
  if (b.reasoning_effort === 'none') return compat('reasoning-off');
  if (b.reasoning_effort === 'low') return compat('reasoning-on');
  if (roles.includes('developer')) return compat('developer-role');
  if (b.messages[0]?.content === LONG_PREFIX)
    return compat(question.includes('done') ? 'cache-prefix-second' : 'cache-prefix-first');
  if (question.startsWith('Count'))
    return compat('max_tokens' in b ? 'stream-max-tokens' : 'stream-max-completion-tokens');
  return noRecording('this request');
}

// ---- A synthetic OpenAI-compatible server ----

export type Refusal =
  | 'max_tokens'
  | 'max_completion_tokens'
  | 'developer'
  | 'json_object'
  | 'json_schema'
  | 'strict'
  | 'required'
  | 'parallel_tool_calls'
  | 'tool_choice_none'
  | 'tool_result_without_name'
  | 'reasoning_none'
  | 'reasoning_effort'
  | 'tools';

export interface ChatServer {
  readonly model: string;
  /** `GET {base}/models`; absent: 404. */
  readonly models?: unknown;
  /** `GET /props` (llama.cpp); absent: 404. */
  readonly props?: unknown;
  /** `POST /api/show` (Ollama); absent: 404. */
  readonly show?: unknown;
  /** How reasoning arrives while it is on; null: the model does not reason. */
  readonly reasoning: 'reasoning' | 'reasoning_content' | 'think' | 'close' | 'hidden' | null;
  /** Whether `reasoning_effort: "none"` (when taken) switches reasoning off. */
  readonly offSwitch?: 'honoured' | 'ignored';
  readonly refuse?: readonly Refusal[];
  /**
   * Ignores `tool_choice` (`required` and `none` alike): the model calls a tool when the question
   * asks for a lookup and answers in text when it does not.
   */
  readonly ignoresToolChoice?: boolean;
  /** Holds a strict tool's arguments to its schema (an enum value stays in the enum). */
  readonly enforcesStrict?: boolean;
  readonly usageInStream?: boolean;
  /** Reports `prompt_tokens_details.cached_tokens` on a repeated system prefix. */
  readonly cachedTokens?: boolean;
  /** The base path of the OpenAI-compatible API (`/v1`, `/api/v1`). */
  readonly basePath?: string;
}

const data = (v: unknown) => `data: ${JSON.stringify(v)}\n\n`;

const openAiError = (message: string, status = 400): Reply =>
  json({ error: { message, type: 'invalid_request_error', param: null, code: null } }, status);

export function chatServer(s: ChatServer): (req: Seen) => Reply {
  const base = s.basePath ?? '/v1';
  const prefixes = new Set<string>();
  return (req) => {
    if (req.method === 'GET' && req.path === `${base}/models`) {
      return s.models === undefined ? notFound() : json(s.models);
    }
    if (req.method === 'GET' && req.path === '/props')
      return s.props === undefined ? notFound() : json(s.props);
    if (req.method === 'POST' && req.path === '/api/show')
      return s.show === undefined ? notFound() : json(s.show);
    if (req.method !== 'POST' || req.path !== `${base}/chat/completions`) return notFound();
    const b = req.body;
    const refuses = (r: Refusal) => s.refuse?.includes(r) ?? false;
    const tools: { function: { strict?: boolean } }[] = b.tools ?? [];
    const messages: { role: string; content: unknown; name?: string }[] = b.messages;
    if (refuses('max_tokens') && 'max_tokens' in b)
      return openAiError("Unsupported parameter: 'max_tokens'");
    if (refuses('max_completion_tokens') && 'max_completion_tokens' in b)
      return openAiError('unknown field max_completion_tokens');
    if (refuses('developer') && messages.some((m) => m.role === 'developer'))
      return openAiError('unknown role developer');
    if (refuses('tools') && tools.length > 0) return openAiError('tools are not supported');
    if (refuses('strict') && tools.some((t) => t.function.strict === true))
      return openAiError('strict is not supported');
    if (refuses('required') && b.tool_choice === 'required')
      return openAiError('tool_choice required is not supported');
    if (refuses('parallel_tool_calls') && 'parallel_tool_calls' in b)
      return openAiError('parallel_tool_calls is not supported');
    if (refuses('tool_choice_none') && b.tool_choice === 'none')
      return openAiError('tool_choice none is not supported');
    if (refuses('json_object') && b.response_format?.type === 'json_object')
      return openAiError('json_object is not supported');
    if (refuses('json_schema') && b.response_format?.type === 'json_schema')
      return openAiError('json_schema is not supported');
    if (refuses('reasoning_effort') && 'reasoning_effort' in b)
      return openAiError('reasoning_effort is not supported');
    if (refuses('reasoning_none') && b.reasoning_effort === 'none')
      return openAiError("reasoning_effort 'none' is not supported");
    if (
      refuses('tool_result_without_name') &&
      messages.some((m) => m.role === 'tool' && m.name === undefined)
    ) {
      return openAiError('a tool message needs a name');
    }

    const question = lastUserText(b);
    const last = messages.at(-1);
    let text = '';
    let calls: { store: string }[] = [];
    let finish = 'stop';
    let out = 3;
    // A forced choice the server honours makes the model call whatever was asked; otherwise (auto,
    // or a choice the server ignores) it calls only when the question asks for a lookup.
    const choice = s.ignoresToolChoice ? undefined : b.tool_choice;
    const invited = /\b(price|cost|sold|tool)\b/i.test(question);
    const strictTool = tools.some((t) => t.function.strict === true);
    if (b.response_format?.type === 'json_schema') {
      // Honoured: exactly the schema's required keys.
      const keys: string[] = b.response_format.json_schema?.schema?.required ?? [];
      text = JSON.stringify(Object.fromEntries(keys.map((k) => [k, 'x'])));
      out = 14;
    } else if (b.response_format !== undefined) {
      // json_object: the prompt asks for the product record and names its keys.
      text = '{"brand":"Amazon","model":"Kindle Paperwhite"}';
      out = 14;
    } else if (last?.role === 'tool') {
      text = 'The lookup returned not_found.';
      out = 8;
    } else if (tools.length > 0 && choice !== 'none' && (choice === 'required' || invited)) {
      const two = question.includes('in parallel') && b.parallel_tool_calls !== false;
      // A store the question names outside the strict tool's enum is kept unless strict is
      // enforced, which holds the value to the enum.
      const asked = /\bWalmart\b/.test(question) ? 'Walmart' : 'Amazon';
      const one = strictTool && s.enforcesStrict === true ? 'Amazon' : asked;
      calls = two ? [{ store: 'Amazon' }, { store: 'Best Buy' }] : [{ store: one }];
      finish = 'tool_calls';
      out = 20 * calls.length;
    } else if (question.startsWith('Count from 1 to 200')) {
      text = '1 2 3 4 5 6 7 8 ';
      finish = 'length';
      out = Math.min(16, b.max_tokens ?? b.max_completion_tokens ?? 16);
    } else if (question.includes('391')) text = 'No';
    else if (question.includes('done')) text = 'done';
    else text = 'ready';

    const thinking =
      s.reasoning !== null && !(b.reasoning_effort === 'none' && s.offSwitch === 'honoured');
    const thought = 'Let me think about this.';
    if (thinking && s.reasoning === 'think') text = `<think>${thought}</think>\n\n${text}`;
    if (thinking && s.reasoning === 'close') text = `${thought}\n</think>\n\n${text}`;
    const reasoningTokens = thinking ? 12 : 0;
    const system = messages.find((m) => m.role === 'system' || m.role === 'developer');
    const prefix =
      typeof system?.content === 'string' && system.content.length > 4000 ? system.content : null;
    const cached = s.cachedTokens === true && prefix !== null && prefixes.has(prefix);
    if (prefix !== null) prefixes.add(prefix);
    const usage = {
      prompt_tokens: Math.ceil(JSON.stringify(messages).length / 4),
      // A cap the server takes bounds everything it generates, reasoning included.
      completion_tokens: Math.min(
        out + reasoningTokens,
        b.max_tokens ?? b.max_completion_tokens ?? Infinity,
      ),
      total_tokens: 0,
      ...(cached ? { prompt_tokens_details: { cached_tokens: 3584 } } : {}),
      ...(thinking ? { completion_tokens_details: { reasoning_tokens: reasoningTokens } } : {}),
    };
    const toolCalls = calls.map((c, i) => ({
      index: i,
      id: `call_${i}`,
      type: 'function',
      function: {
        name: 'get_price',
        arguments: JSON.stringify({ product: 'Kindle Paperwhite', store: c.store }),
      },
    }));
    const field =
      thinking && (s.reasoning === 'reasoning' || s.reasoning === 'reasoning_content')
        ? s.reasoning
        : null;
    const head = {
      id: 'chatcmpl-synthetic',
      object: 'chat.completion.chunk',
      created: 1_800_000_000,
      model: s.model,
    };
    if (b.stream !== true) {
      const message = {
        role: 'assistant',
        content: text === '' ? null : text,
        ...(field === null ? {} : { [field]: thought }),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls.map(({ index: _i, ...c }) => c) } : {}),
      };
      return json({
        ...head,
        object: 'chat.completion',
        choices: [{ index: 0, message, finish_reason: finish }],
        usage,
      });
    }
    const chunk = (delta: unknown, finishReason: string | null = null) =>
      data({ ...head, choices: [{ index: 0, delta, finish_reason: finishReason }] });
    const chunks = [chunk({ role: 'assistant', content: '' })];
    if (field !== null) chunks.push(chunk({ [field]: thought }));
    if (text !== '') chunks.push(chunk({ content: text }));
    if (toolCalls.length > 0) chunks.push(chunk({ tool_calls: toolCalls }));
    chunks.push(chunk({}, finish));
    if (s.usageInStream !== false && b.stream_options?.include_usage === true) {
      chunks.push(data({ ...head, choices: [], usage }));
    }
    chunks.push('data: [DONE]\n\n');
    return { headers: { 'content-type': 'text/event-stream' }, chunks };
  };
}
