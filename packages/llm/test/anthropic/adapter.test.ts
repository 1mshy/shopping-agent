// The native Anthropic Messages adapter against a scripted transport: what the recordings in
// evals/wire do not hold (a refusal, an error event mid-stream, a stream cut short, the deadline,
// an abort, a 529 with retry-after, an echoed key), and the request it builds.
import { type EndpointCapabilities, UNKNOWN_CAPABILITIES } from '@agentic-dasher/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MESSAGES_USER_AGENT } from '../../src/anthropic/transport.ts';
import {
  assertRequestRules,
  EndpointKey,
  MESSAGES_API_VERSION,
  type Message,
  MessagesAdapter,
  messagesSdkBaseUrl,
  opaqueData,
  opaquePart,
  requestRuleViolations,
  type ToolDefinition,
  type WireEndpoint,
  type WireRequest,
  type WireResult,
} from '../../src/index.ts';
import { cpuClock } from '../thread-cpu.ts';
import {
  completeStream,
  messageDelta,
  messageStart,
  messageStop,
  type ScriptedFetch,
  scriptedFetch,
  sse,
  textBlock,
} from './scripted.ts';

const KEY = 'sk-ant-test-0123456789abcdefghijklmnop';
const HAIKU: EndpointCapabilities = {
  ...UNKNOWN_CAPABILITIES,
  effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  supportsReasoningOff: 'yes',
  reasoningOffSwitch: 'disabled',
};

const user = (text: string): Message => ({ role: 'user', content: [{ type: 'text', text }] });

function endpoint(overrides: Partial<WireEndpoint> = {}): WireEndpoint {
  return {
    baseUrl: 'https://api.anthropic.com/v1',
    model: 'claude-haiku-5-5',
    key: new EndpointKey(KEY),
    capabilities: HAIKU,
    ...overrides,
  };
}

function request(overrides: Partial<WireRequest> = {}): WireRequest {
  return {
    system: [{ text: 'Be terse.' }],
    messages: [user('Hello')],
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

const TOOL_A: ToolDefinition = {
  name: 'tool_a',
  description: 'A.',
  inputSchema: { type: 'object', properties: {} },
  strict: true,
};
const TOOL_B: ToolDefinition = {
  name: 'tool_b',
  description: 'B.',
  inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
  strict: false,
};

async function run(fetch: ScriptedFetch, req: WireRequest = request(), ep = endpoint()) {
  const adapter = new MessagesAdapter({ fetch });
  return adapter.call(ep, req);
}

function failureOf(result: WireResult) {
  if (result.ok) throw new Error(`expected a failure, got ${JSON.stringify(result.reply)}`);
  return result.failure;
}
function replyOf(result: WireResult) {
  if (!result.ok) throw new Error(`expected a reply, got ${JSON.stringify(result.failure)}`);
  return result.reply;
}
const bodyOf = (fetch: ScriptedFetch, i = 0) => fetch.seen[i]?.body as Record<string, unknown>;

/** Usage of `messageStart()`, as a failure carries it: 20 input, provisional 1 output. */
const START_USAGE = {
  'gen_ai.usage.input_tokens': 20,
  'gen_ai.usage.cache_read.input_tokens': 0,
  'gen_ai.usage.cache_write.input_tokens': 0,
  'gen_ai.usage.output_tokens': 1,
  'gen_ai.usage.reasoning.output_tokens': null,
};

describe('transport', () => {
  it('sends the key as x-api-key, the pinned version, to {base}/messages, streaming', async () => {
    const fetch = scriptedFetch({ chunks: completeStream('hi') });
    replyOf(await run(fetch));
    expect(fetch.seen).toHaveLength(1);
    const seen = fetch.seen[0];
    expect(seen?.method).toBe('POST');
    expect(seen?.url).toBe('https://api.anthropic.com/v1/messages');
    expect(seen?.headers['x-api-key']).toBe(KEY);
    expect(seen?.headers.authorization).toBeUndefined();
    expect(seen?.headers['anthropic-version']).toBe('2026-10-21');
    expect(MESSAGES_API_VERSION).toBe('2026-10-21');
    expect(seen?.headers['anthropic-beta']).toBeUndefined();
    expect(bodyOf(fetch).stream).toBe(true);
  });

  it('takes the stored base URL with or without /v1 and a trailing slash', async () => {
    expect(messagesSdkBaseUrl('https://api.anthropic.com/v1')).toBe('https://api.anthropic.com');
    expect(messagesSdkBaseUrl('https://api.anthropic.com/v1/')).toBe('https://api.anthropic.com');
    expect(messagesSdkBaseUrl('https://api.anthropic.com')).toBe('https://api.anthropic.com');
    expect(messagesSdkBaseUrl('http://127.0.0.1:8080/proxy/v1')).toBe(
      'http://127.0.0.1:8080/proxy',
    );
    const fetch = scriptedFetch({ chunks: completeStream('hi') });
    replyOf(await run(fetch, request(), endpoint({ baseUrl: 'http://127.0.0.1:8080/proxy/v1/' })));
    expect(fetch.seen[0]?.url).toBe('http://127.0.0.1:8080/proxy/v1/messages');
  });

  describe('with Anthropic credentials and headers in the environment', () => {
    const saved = { ...process.env };
    const ENV = [
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_CUSTOM_HEADERS',
    ];
    afterEach(() => {
      for (const k of ENV) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    });
    const setEnvironment = () => {
      process.env.ANTHROPIC_API_KEY = 'env-api-key-must-not-be-sent';
      process.env.ANTHROPIC_AUTH_TOKEN = 'env-auth-token-must-not-be-sent';
      process.env.ANTHROPIC_BASE_URL = 'https://example.invalid';
      // The SDK's constructor reads this and merges it under the client's own headers.
      process.env.ANTHROPIC_CUSTOM_HEADERS = [
        'anthropic-beta: some-beta-must-not-be-sent',
        'Authorization: Bearer env-bearer-must-not-be-sent',
        'X-Api-Key: env-x-api-key-must-not-be-sent',
        'Anthropic-Version: 2023-06-01',
      ].join('\n');
    };
    /** The whole header set the adapter sends, and nothing else. */
    const allowed = (accept: string, body: boolean) => ({
      accept,
      'anthropic-version': '2026-10-21',
      ...(body ? { 'content-type': 'application/json' } : {}),
      'user-agent': MESSAGES_USER_AGENT,
      'x-api-key': KEY,
    });

    it('uses only the endpoint key and base URL', async () => {
      setEnvironment();
      const fetch = scriptedFetch({ chunks: completeStream('hi') });
      replyOf(await run(fetch));
      const seen = fetch.seen[0];
      expect(seen?.url).toBe('https://api.anthropic.com/v1/messages');
      expect(seen?.headers.authorization).toBeUndefined();
      expect(seen?.headers['x-api-key']).toBe(KEY);
      expect(JSON.stringify(seen)).not.toContain('must-not-be-sent');
    });

    it('sends exactly the allow-listed headers on a call, whatever the environment adds', async () => {
      setEnvironment();
      const fetch = scriptedFetch({ chunks: completeStream('hi') });
      replyOf(await run(fetch));
      expect(fetch.seen[0]?.headers).toEqual(allowed('text/event-stream', true));
    });

    it('sends exactly the allow-listed headers on each probe request', async () => {
      setEnvironment();
      const json = (body: unknown) => ({
        headers: { 'content-type': 'application/json' },
        chunks: [JSON.stringify(body)],
      });
      const fetch = scriptedFetch(
        json({ input_tokens: 5 }),
        json({ id: 'claude-haiku-5-5', type: 'model' }),
        json({ data: [{ id: 'claude-haiku-5-5', type: 'model' }], has_more: false }),
      );
      const adapter = new MessagesAdapter({ fetch });
      const limits = { signal: new AbortController().signal, deadlineAt: Date.now() + 5_000 };
      expect(await adapter.countTokens(endpoint(), request())).toEqual({ ok: true, value: 5 });
      expect((await adapter.getModel(endpoint(), limits)).ok).toBe(true);
      expect((await adapter.listModels(endpoint(), limits)).ok).toBe(true);
      expect(fetch.seen.map((s) => [s.method, s.headers])).toEqual([
        ['POST', allowed('application/json', true)],
        ['GET', allowed('application/json', false)],
        ['GET', allowed('application/json', false)],
      ]);
    });
  });

  it('fails auth without sending when the endpoint has no key', async () => {
    const fetch = scriptedFetch();
    const failure = failureOf(await run(fetch, request(), endpoint({ key: null })));
    expect(failure.kind).toBe('auth');
    expect(failure.status).toBeNull();
    expect(fetch.seen).toHaveLength(0);
  });

  it('never retries: one request for a 529 the server says to retry', async () => {
    const fetch = scriptedFetch(
      {
        status: 529,
        headers: {
          'content-type': 'application/json',
          'retry-after': '7',
          'x-should-retry': 'true',
          'request-id': 'req_header_529',
        },
        chunks: [
          JSON.stringify({
            type: 'error',
            error: { type: 'overloaded_error', message: 'Overloaded' },
            request_id: 'req_body_529',
          }),
        ],
      },
      { chunks: completeStream('must not be asked for') },
    );
    const failure = failureOf(await run(fetch));
    expect(fetch.seen).toHaveLength(1);
    expect(failure).toMatchObject({
      kind: 'overloaded',
      status: 529,
      providerErrorType: 'overloaded_error',
      message: 'Overloaded',
      requestId: 'req_header_529',
      retryAfterMs: 7000,
      retryable: true,
      usage: null,
    });
  });

  it('a 429 is rate_limited with its retry-after', async () => {
    const fetch = scriptedFetch({
      status: 429,
      headers: { 'content-type': 'application/json', 'retry-after': '2' },
      chunks: [
        JSON.stringify({
          type: 'error',
          error: { type: 'rate_limit_error', message: 'Slow down' },
          request_id: 'req_body_429',
        }),
      ],
    });
    const failure = failureOf(await run(fetch));
    expect(failure).toMatchObject({
      kind: 'rate_limited',
      status: 429,
      retryAfterMs: 2000,
      requestId: 'req_body_429',
      countsForBreaker: false,
    });
    expect(fetch.seen).toHaveLength(1);
  });

  it('a 500 with a body that is not JSON is server_error with no provider type', async () => {
    const fetch = scriptedFetch({
      status: 500,
      headers: { 'content-type': 'text/html' },
      chunks: ['<html>bad gateway</html>'],
    });
    const failure = failureOf(await run(fetch));
    expect(failure).toMatchObject({ kind: 'server_error', status: 500, providerErrorType: null });
    expect(fetch.seen).toHaveLength(1);
  });

  it('a refused connection is network', async () => {
    const fetch = scriptedFetch({ reject: new TypeError('fetch failed') });
    const failure = failureOf(await run(fetch));
    expect(failure.kind).toBe('network');
    expect(fetch.seen).toHaveLength(1);
  });

  it('scrubs a key the provider echoes in an error body', async () => {
    const fetch = scriptedFetch({
      status: 401,
      headers: { 'content-type': 'application/json' },
      chunks: [
        JSON.stringify({
          type: 'error',
          error: { type: 'authentication_error', message: `invalid x-api-key: ${KEY}` },
          request_id: 'req_echo',
        }),
      ],
    });
    const failure = failureOf(await run(fetch));
    expect(failure.kind).toBe('auth');
    expect(failure.message).toBe('invalid x-api-key: [REDACTED]');
    expect(JSON.stringify(failure)).not.toContain(KEY.slice(8, 24));
  });

  it('scrubs a key echoed in an error event inside the stream', async () => {
    const fetch = scriptedFetch({
      chunks: [
        messageStart(),
        sse('error', {
          type: 'error',
          error: { type: 'invalid_request_error', message: `key ${KEY} rejected` },
        }),
      ],
    });
    const failure = failureOf(await run(fetch));
    expect(failure.message).toBe('key [REDACTED] rejected');
  });
});

describe('the stop outcome', () => {
  it('a refusal carries its category and explanation', async () => {
    const details = {
      type: 'refusal',
      category: 'cyber',
      explanation: 'The request could enable cyber harm.',
    };
    const fetch = scriptedFetch({
      chunks: completeStream('I can’t help with that.', 'refusal', details),
    });
    const reply = replyOf(await run(fetch));
    expect(reply.stop).toEqual({
      kind: 'refusal',
      category: 'cyber',
      explanation: 'The request could enable cyber harm.',
    });
    expect(reply.finishReasons).toEqual(['refusal']);
    expect(fetch.seen).toHaveLength(1);
  });

  it('a refusal without details has null category and explanation', async () => {
    const fetch = scriptedFetch({ chunks: completeStream('', 'refusal') });
    expect(replyOf(await run(fetch)).stop).toEqual({
      kind: 'refusal',
      category: null,
      explanation: null,
    });
  });

  it('the context window is a truncation', async () => {
    const fetch = scriptedFetch({ chunks: completeStream('…', 'model_context_window_exceeded') });
    expect(replyOf(await run(fetch)).stop).toEqual({ kind: 'truncated', limit: 'context_window' });
  });

  it.each(['pause_turn', 'stop_sequence', 'something_new'])(
    '%s cannot be held by the neutral outcome: invalid_response with the usage',
    async (reason) => {
      const fetch = scriptedFetch({ chunks: completeStream('x', reason) });
      const failure = failureOf(await run(fetch));
      expect(failure.kind).toBe('invalid_response');
      expect(failure.message).toContain(reason);
      expect(failure.usage?.['gen_ai.usage.output_tokens']).toBe(7);
    },
  );
});

describe('content', () => {
  it('holds thinking and redacted thinking opaque, in wire order, by type', async () => {
    const fetch = scriptedFetch({
      chunks: [
        messageStart(),
        sse('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'redacted_thinking', data: 'EncryptedBlob==' },
        }),
        sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
        sse('content_block_start', {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'thinking', thinking: '', signature: '' },
        }),
        sse('content_block_delta', {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'thinking_delta', thinking: 'Hm.' },
        }),
        sse('content_block_delta', {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'signature_delta', signature: 'SIG1' },
        }),
        sse('content_block_stop', { type: 'content_block_stop', index: 1 }),
        textBlock(2, 'Done'),
        messageDelta('end_turn', {
          output_tokens: 30,
          output_tokens_details: { thinking_tokens: 20 },
        }),
        messageStop(),
      ],
    });
    const reply = replyOf(await run(fetch));
    expect(reply.content.map((p) => p.type)).toEqual(['opaque', 'opaque', 'text']);
    const [redacted, thinking] = reply.content;
    if (redacted?.type !== 'opaque' || thinking?.type !== 'opaque') throw new Error('opaque');
    expect(opaqueData(redacted)).toEqual({ type: 'redacted_thinking', data: 'EncryptedBlob==' });
    expect(opaqueData(thinking)).toEqual({ type: 'thinking', thinking: 'Hm.', signature: 'SIG1' });
    expect(reply.usage['gen_ai.usage.reasoning.output_tokens']).toBe(20);
  });

  it('a tool call whose fragments do not parse is kept with argumentsParsed false', async () => {
    const fetch = scriptedFetch({
      chunks: [
        messageStart(),
        sse('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'toolu_x', name: 'tool_a', input: {} },
        }),
        sse('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{"q": "unterm' },
        }),
        messageDelta('max_tokens'),
        messageStop(),
      ],
    });
    const reply = replyOf(await run(fetch));
    expect(reply.stop).toEqual({ kind: 'truncated', limit: 'max_output_tokens' });
    expect(reply.content).toEqual([
      {
        type: 'tool_call',
        id: 'toolu_x',
        name: 'tool_a',
        rawArguments: '{"q": "unterm',
        argumentsParsed: false,
        arguments: null,
      },
    ]);
  });

  it('a content block of a type it does not know is kept opaque, as the wire sent it', async () => {
    const block = { type: 'future_block', id: 'fb_0', name: 'something', input: {} };
    const fetch = scriptedFetch({
      chunks: [
        messageStart(),
        sse('content_block_start', { type: 'content_block_start', index: 0, content_block: block }),
        sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
        messageDelta('end_turn'),
        messageStop(),
      ],
    });
    const reply = replyOf(await run(fetch));
    expect(reply.stop).toEqual({ kind: 'end_turn' });
    expect(reply.content).toEqual([opaquePart('anthropic_messages', 'claude-haiku-5-5', block)]);
  });

  it('an unknown block between thinking and text ends a normal reply and goes back unchanged', async () => {
    const unknown = (data: Record<string, unknown>) =>
      sse('content_block_delta', { type: 'content_block_delta', index: 1, delta: data });
    const fetch = scriptedFetch({
      chunks: [
        messageStart(),
        sse('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'thinking', thinking: '', signature: '' },
        }),
        sse('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'Hm.' },
        }),
        sse('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'signature_delta', signature: 'SIG1' },
        }),
        sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
        sse('content_block_start', {
          type: 'content_block_start',
          index: 1,
          content_block: {
            type: 'future_block',
            id: 'fb_1',
            note: '',
            input: {},
            nested: { kept: [1, 'two', null] },
          },
        }),
        unknown({ type: 'input_json_delta', partial_json: '{"q": ' }),
        unknown({ type: 'input_json_delta', partial_json: '"x"}' }),
        unknown({ type: 'note_delta', note: 'part one, ' }),
        unknown({ type: 'note_delta', note: 'part two' }),
        sse('content_block_stop', { type: 'content_block_stop', index: 1 }),
        textBlock(2, 'Done'),
        messageDelta('end_turn'),
        messageStop(),
      ],
    });
    const reply = replyOf(await run(fetch));
    expect(reply.stop).toEqual({ kind: 'end_turn' });
    expect(reply.content.map((p) => p.type)).toEqual(['opaque', 'opaque', 'text']);
    const thinking = { type: 'thinking', thinking: 'Hm.', signature: 'SIG1' };
    const future = {
      type: 'future_block',
      id: 'fb_1',
      note: 'part one, part two',
      input: { q: 'x' },
      nested: { kept: [1, 'two', null] },
    };
    const [first, second] = reply.content;
    if (first?.type !== 'opaque' || second?.type !== 'opaque') throw new Error('opaque');
    expect(opaqueData(first)).toEqual(thinking);
    expect(opaqueData(second)).toEqual(future);
    expect(second.wire).toBe('anthropic_messages');
    expect(second.model).toBe('claude-haiku-5-5');

    const next = scriptedFetch({ chunks: completeStream('ok') });
    replyOf(
      await run(
        next,
        request({
          messages: [user('q'), { role: 'assistant', content: reply.content }, user('q2')],
        }),
      ),
    );
    const assistant = (bodyOf(next).messages as Record<string, unknown>[])[1];
    expect(JSON.stringify(assistant)).toBe(
      JSON.stringify({
        role: 'assistant',
        content: [thinking, future, { type: 'text', text: 'Done' }],
      }),
    );
  });

  it('a whole JSON message with an unknown block keeps it opaque in its place', async () => {
    const block = { type: 'future_block', id: 'fb_2', payload: { a: 1 } };
    const fetch = scriptedFetch({
      headers: { 'content-type': 'application/json' },
      chunks: [
        JSON.stringify({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-haiku-5-5',
          content: [block, { type: 'text', text: 'hi' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 3, output_tokens: 2 },
        }),
      ],
    });
    const reply = replyOf(await run(fetch));
    expect(reply.content).toEqual([
      opaquePart('anthropic_messages', 'claude-haiku-5-5', block),
      { type: 'text', text: 'hi' },
    ]);
  });

  it('a content block with no type at all is still invalid_response', async () => {
    const fetch = scriptedFetch({
      chunks: [
        messageStart(),
        sse('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: { id: 'x' },
        }),
        messageDelta('end_turn'),
        messageStop(),
      ],
    });
    expect(failureOf(await run(fetch)).kind).toBe('invalid_response');
  });

  it('measures the first token and the output rate', async () => {
    const fetch = scriptedFetch({
      chunks: [
        messageStart(),
        { text: textBlock(0, 'a'), delayMs: 50 },
        { text: messageDelta('end_turn', { output_tokens: 10 }), delayMs: 100 },
        messageStop(),
      ],
    });
    const reply = replyOf(await run(fetch));
    expect(reply.timing.firstTokenMs).toBeGreaterThanOrEqual(40);
    expect(reply.timing.durationMs).toBeGreaterThanOrEqual(reply.timing.firstTokenMs ?? 0);
    expect(reply.timing.outputTokensPerSecond).toBeGreaterThan(0);
    expect(reply.timing.outputTokensPerSecond).toBeLessThan(200);
  });
});

describe('failures inside a 200 stream', () => {
  it('an error event mid-stream is classified by its type, with the usage seen', async () => {
    const fetch = scriptedFetch({
      chunks: [
        messageStart(),
        textBlock(0, 'partial'),
        sse('error', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }),
      ],
    });
    const failure = failureOf(await run(fetch));
    expect(failure).toMatchObject({
      kind: 'overloaded',
      status: 200,
      providerErrorType: 'overloaded_error',
      message: 'Overloaded',
    });
    expect(failure.usage).toEqual(START_USAGE);
  });

  it('a stream that ends without message_stop is invalid_response, with the usage seen', async () => {
    const fetch = scriptedFetch({ chunks: [messageStart(), textBlock(0, 'cut sh')] });
    const failure = failureOf(await run(fetch));
    expect(failure.kind).toBe('invalid_response');
    expect(failure.usage).toEqual(START_USAGE);
  });

  it('a stream cut after message_delta keeps the later usage', async () => {
    const fetch = scriptedFetch({
      chunks: [messageStart(), textBlock(0, 'x'), messageDelta('end_turn', { output_tokens: 9 })],
    });
    const failure = failureOf(await run(fetch));
    expect(failure.kind).toBe('invalid_response');
    expect(failure.usage?.['gen_ai.usage.output_tokens']).toBe(9);
  });

  it('an empty body is invalid_response with no usage', async () => {
    const fetch = scriptedFetch({ chunks: [] });
    const failure = failureOf(await run(fetch));
    expect(failure.kind).toBe('invalid_response');
    expect(failure.usage).toBeNull();
  });

  it('data that is not JSON is invalid_response with the usage seen', async () => {
    const fetch = scriptedFetch({
      chunks: [messageStart(), 'event: content_block_start\ndata: {not json\n\n'],
    });
    const failure = failureOf(await run(fetch));
    expect(failure.kind).toBe('invalid_response');
    expect(failure.usage).toEqual(START_USAGE);
  });

  it('a 200 JSON body that is not a message is invalid_response', async () => {
    const fetch = scriptedFetch({
      headers: { 'content-type': 'application/json' },
      chunks: ['{"type":"something_else"}'],
    });
    expect(failureOf(await run(fetch)).kind).toBe('invalid_response');
  });
});

describe('deadline and abort', () => {
  it('the deadline mid-stream is timeout, with the usage seen, promptly', async () => {
    const fetch = scriptedFetch({ chunks: [messageStart(), textBlock(0, 'slow')], hang: true });
    const started = Date.now();
    const failure = failureOf(await run(fetch, request({ deadlineAt: Date.now() + 200 })));
    expect(failure.kind).toBe('timeout');
    expect(failure.usage).toEqual(START_USAGE);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('the deadline before any header is timeout with no usage', async () => {
    const fetch = scriptedFetch({ noHeaders: true });
    const failure = failureOf(await run(fetch, request({ deadlineAt: Date.now() + 150 })));
    expect(failure.kind).toBe('timeout');
    expect(failure.usage).toBeNull();
  });

  it('a deadline already passed sends nothing', async () => {
    const fetch = scriptedFetch();
    const failure = failureOf(await run(fetch, request({ deadlineAt: Date.now() - 1 })));
    expect(failure.kind).toBe('timeout');
    expect(fetch.seen).toHaveLength(0);
  });

  it('an abort mid-stream is aborted, with the usage seen, promptly', async () => {
    const controller = new AbortController();
    const fetch = scriptedFetch({ chunks: [messageStart(), textBlock(0, 'going')], hang: true });
    setTimeout(() => controller.abort(), 100);
    const started = Date.now();
    const failure = failureOf(await run(fetch, request({ signal: controller.signal })));
    expect(failure.kind).toBe('aborted');
    expect(failure.usage).toEqual(START_USAGE);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('an abort that the transport ignores still ends the call', async () => {
    const controller = new AbortController();
    // A transport whose body never ends and never looks at the signal.
    const stuck = Object.assign(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(new TextEncoder().encode(messageStart()));
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
      { seen: [] },
    );
    setTimeout(() => controller.abort(), 50);
    const failure = failureOf(await run(stuck, request({ signal: controller.signal })));
    expect(failure.kind).toBe('aborted');
    expect(failure.usage).toEqual(START_USAGE);
  });

  it('an aborted signal sends nothing', async () => {
    const controller = new AbortController();
    controller.abort();
    const fetch = scriptedFetch();
    const failure = failureOf(await run(fetch, request({ signal: controller.signal })));
    expect(failure.kind).toBe('aborted');
    expect(fetch.seen).toHaveLength(0);
  });
});

describe('the request', () => {
  async function sent(req: WireRequest, ep = endpoint()) {
    const fetch = scriptedFetch({ chunks: completeStream('ok') });
    replyOf(await run(fetch, req, ep));
    const body = bodyOf(fetch);
    assertRequestRules(body);
    return body;
  }

  it('has no sampling parameter, no prefill and no thinking budget', async () => {
    const body = await sent(request());
    expect(body).toEqual({
      model: 'claude-haiku-5-5',
      max_tokens: 256,
      system: 'Be terse.',
      messages: [{ role: 'user', content: 'Hello' }],
      stream: true,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'medium' },
    });
  });

  it('puts cache breakpoints on the last tool and the last system block', async () => {
    const body = await sent(
      request({
        system: [{ text: 'one' }, { text: 'two' }],
        tools: [TOOL_A, TOOL_B],
        cachePrefix: true,
      }),
    );
    expect(body.system).toEqual([
      { type: 'text', text: 'one' },
      { type: 'text', text: 'two', cache_control: { type: 'ephemeral' } },
    ]);
    expect(body.tools).toEqual([
      {
        name: 'tool_a',
        description: 'A.',
        input_schema: { type: 'object', properties: {} },
        strict: true,
      },
      {
        name: 'tool_b',
        description: 'B.',
        input_schema: { type: 'object', properties: { q: { type: 'string' } } },
        cache_control: { type: 'ephemeral' },
      },
    ]);
  });

  it('puts no breakpoint without cachePrefix', async () => {
    const body = await sent(
      request({ system: [{ text: 'one' }, { text: 'two' }], tools: [TOOL_A] }),
    );
    expect(JSON.stringify(body)).not.toContain('cache_control');
    expect(body.system).toEqual([
      { type: 'text', text: 'one' },
      { type: 'text', text: 'two' },
    ]);
  });

  it.each([
    [{ type: 'auto' }, { type: 'auto' }],
    [{ type: 'required' }, { type: 'any' }],
    [{ type: 'none' }, { type: 'none' }],
    [
      { type: 'tool', name: 'tool_b' },
      { type: 'tool', name: 'tool_b' },
    ],
  ] as const)('maps tool choice %j to %j', async (choice, wire) => {
    const body = await sent(request({ tools: [TOOL_A, TOOL_B], toolChoice: choice }));
    expect(body.tool_choice).toEqual(wire);
  });

  it('sends no tools and no tool choice when there are no tools', async () => {
    const body = await sent(request());
    expect(body.tools).toBeUndefined();
    expect(body.tool_choice).toBeUndefined();
  });

  it('refuses a forced tool choice with no tools, without sending', async () => {
    const fetch = scriptedFetch();
    const failure = failureOf(await run(fetch, request({ toolChoice: { type: 'required' } })));
    expect(failure.kind).toBe('unsupported');
    expect(fetch.seen).toHaveLength(0);
  });

  it('groups consecutive tool results into one user turn, with is_error where set', async () => {
    const body = await sent(
      request({
        tools: [TOOL_A, TOOL_B],
        messages: [
          user('go'),
          {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Calling.' },
              {
                type: 'tool_call',
                id: 'c1',
                name: 'tool_a',
                rawArguments: '{}',
                argumentsParsed: true,
                arguments: {},
              },
              {
                type: 'tool_call',
                id: 'c2',
                name: 'tool_b',
                rawArguments: '{"q": "x',
                argumentsParsed: false,
                arguments: null,
              },
            ],
          },
          { role: 'tool_result', callId: 'c1', name: 'tool_a', content: 'one', isError: false },
          { role: 'tool_result', callId: 'c2', name: 'tool_b', content: 'bad args', isError: true },
          user('next'),
        ],
      }),
    );
    expect(body.messages).toEqual([
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Calling.' },
          { type: 'tool_use', id: 'c1', name: 'tool_a', input: {} },
          // Arguments that did not parse go back as {} (the wire takes an object only).
          { type: 'tool_use', id: 'c2', name: 'tool_b', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'c1', content: 'one' },
          { type: 'tool_result', tool_use_id: 'c2', content: 'bad args', is_error: true },
        ],
      },
      { role: 'user', content: 'next' },
    ]);
  });

  it('sends a user turn of several parts as text blocks', async () => {
    const body = await sent(
      request({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'a' },
              { type: 'text', text: 'b' },
            ],
          },
        ],
      }),
    );
    expect(body.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'a' },
          { type: 'text', text: 'b' },
        ],
      },
    ]);
  });

  it('sends back only the opaque parts of its own wire and model', async () => {
    const own = opaquePart('anthropic_messages', 'claude-haiku-5-5', {
      type: 'thinking',
      thinking: 't',
      signature: 's',
    });
    const otherModel = opaquePart('anthropic_messages', 'claude-opus-5-5', {
      type: 'thinking',
      thinking: 'o',
      signature: 'o',
    });
    const otherWire = opaquePart('chat_completions', 'claude-haiku-5-5', { reasoning: 'r' });
    const body = await sent(
      request({
        messages: [
          user('q'),
          { role: 'assistant', content: [own, otherModel, otherWire, { type: 'text', text: 'a' }] },
          user('q2'),
          { role: 'assistant', content: [otherModel] },
          user('q3'),
          { role: 'assistant', content: [] },
          user('q4'),
        ],
      }),
    );
    expect(body.messages).toEqual([
      { role: 'user', content: 'q' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 't', signature: 's' },
          { type: 'text', text: 'a' },
        ],
      },
      { role: 'user', content: 'q2' },
      { role: 'user', content: 'q3' },
      { role: 'user', content: 'q4' },
    ]);
  });

  it('maps json_schema to output_config.format', async () => {
    const schema = { type: 'object', properties: { a: { type: 'string' } } } as const;
    const body = await sent(request({ output: { rung: 'json_schema', name: 'x', schema } }));
    expect(body.output_config).toEqual({
      effort: 'medium',
      format: { type: 'json_schema', schema },
    });
  });

  it('fails json_object as unsupported without sending', async () => {
    const fetch = scriptedFetch();
    const failure = failureOf(
      await run(fetch, request({ output: { rung: 'json_object', name: 'x', schema: {} } })),
    );
    expect(failure.kind).toBe('unsupported');
    expect(fetch.seen).toHaveLength(0);
  });

  it('refuses a transcript that ends with an assistant turn (a prefill), without sending', async () => {
    const fetch = scriptedFetch();
    const failure = failureOf(
      await run(
        fetch,
        request({
          messages: [
            user('q'),
            { role: 'assistant', content: [{ type: 'text', text: 'The answer is' }] },
          ],
        }),
      ),
    );
    expect(failure.kind).toBe('unsupported');
    expect(failure.message).toContain('prefill');
    expect(fetch.seen).toHaveLength(0);
  });

  it('an observer that throws stops the request before it is sent', async () => {
    const fetch = scriptedFetch();
    const adapter = new MessagesAdapter({
      fetch,
      onRequest: () => {
        throw new Error('gate says no');
      },
    });
    const failure = failureOf(await adapter.call(endpoint(), request()));
    expect(failure.kind).toBe('unsupported');
    expect(failure.message).toContain('gate says no');
    expect(fetch.seen).toHaveLength(0);
  });
});

describe('effort', () => {
  async function effortOf(effort: WireRequest['effort'], capabilities: EndpointCapabilities) {
    const fetch = scriptedFetch({ chunks: completeStream('ok') });
    replyOf(await run(fetch, request({ effort }), endpoint({ capabilities })));
    const body = bodyOf(fetch);
    assertRequestRules(body);
    return { thinking: body.thinking, outputConfig: body.output_config };
  }

  it.each([
    ['minimal', 'low'],
    ['low', 'low'],
    ['medium', 'medium'],
    ['high', 'high'],
    ['xhigh', 'xhigh'],
    ['max', 'max'],
  ] as const)('%s is sent as %s, with adaptive thinking', async (neutral, wire) => {
    for (const caps of [UNKNOWN_CAPABILITIES, HAIKU]) {
      expect(await effortOf(neutral, caps)).toEqual({
        thinking: { type: 'adaptive' },
        outputConfig: { effort: wire },
      });
    }
  });

  it('a level the endpoint does not list goes up to the next it lists', async () => {
    const caps: EndpointCapabilities = { ...HAIKU, effortLevels: ['medium', 'max'] };
    expect(await effortOf('low', caps)).toEqual({
      thinking: { type: 'adaptive' },
      outputConfig: { effort: 'medium' },
    });
  });

  it('off with the disabled switch: thinking disabled, effort at the floor', async () => {
    expect(await effortOf('off', HAIKU)).toEqual({
      thinking: { type: 'disabled' },
      outputConfig: { effort: 'low' },
    });
  });

  it('off with the between_tools switch', async () => {
    const caps: EndpointCapabilities = {
      ...HAIKU,
      effortLevels: ['medium', 'high'],
      reasoningOffSwitch: 'between_tools',
    };
    expect(await effortOf('off', caps)).toEqual({
      thinking: { type: 'between_tools' },
      outputConfig: { effort: 'medium' },
    });
  });

  it('off on an endpoint not yet probed: disabled, at the lowest wire level', async () => {
    expect(await effortOf('off', UNKNOWN_CAPABILITIES)).toEqual({
      thinking: { type: 'disabled' },
      outputConfig: { effort: 'low' },
    });
  });

  it('off where reasoning cannot be switched off: adaptive at the floor', async () => {
    const caps: EndpointCapabilities = {
      ...HAIKU,
      effortLevels: ['medium', 'high'],
      supportsReasoningOff: 'no',
      reasoningOffSwitch: 'none',
    };
    expect(await effortOf('off', caps)).toEqual({
      thinking: { type: 'adaptive' },
      outputConfig: { effort: 'medium' },
    });
  });

  it('no effort field where the endpoint lists no levels', async () => {
    const caps: EndpointCapabilities = { ...HAIKU, effortLevels: [] };
    expect(await effortOf('high', caps)).toEqual({
      thinking: { type: 'adaptive' },
      outputConfig: undefined,
    });
  });
});

describe('assertRequestRules', () => {
  const base = {
    model: 'm',
    max_tokens: 10,
    messages: [{ role: 'user', content: 'q' }],
    stream: true,
  };

  it('passes a clean body', () => {
    expect(requestRuleViolations(base)).toEqual([]);
    expect(() => assertRequestRules(base)).not.toThrow();
  });

  it.each(['temperature', 'top_p', 'top_k'])('catches the sampling parameter %s', (name) => {
    expect(requestRuleViolations({ ...base, [name]: 0.5 })).toEqual([
      `sampling parameter ${name} is sent`,
    ]);
    expect(() => assertRequestRules({ ...base, [name]: 0.5 })).toThrow(name);
  });

  it('catches a prefill', () => {
    const body = {
      ...base,
      messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: 'A:' },
      ],
    };
    expect(requestRuleViolations(body)).toEqual([
      'the last message is an assistant turn (a prefill)',
    ]);
  });

  it('catches a thinking budget', () => {
    expect(
      requestRuleViolations({ ...base, thinking: { type: 'enabled', budget_tokens: 2048 } }),
    ).toEqual([
      'thinking has a token budget (type enabled)',
      'thinking has a token budget (budget_tokens)',
    ]);
  });

  it('rejects what is not a body', () => {
    expect(requestRuleViolations(null)).toEqual(['the body is not an object']);
  });
});

describe('the request id of a failure after the response headers', () => {
  const H = { 'content-type': 'text/event-stream', 'request-id': 'req_hdr_1' };

  it.each([
    ['a stream cut before message_stop', [messageStart(), textBlock(0, 'cut')]],
    ['an unknown stop reason', completeStream('x', 'pause_turn')],
    ['data that is not JSON', [messageStart(), 'event: content_block_start\ndata: {nope\n\n']],
    [
      'a problem the reader finds',
      [messageStart(), sse('content_block_delta', { type: 'content_block_delta', index: 9 })],
    ],
    [
      'an error event mid-stream',
      [
        messageStart(),
        sse('error', { type: 'error', error: { type: 'overloaded_error', message: 'o' } }),
      ],
    ],
  ])('%s carries the request-id header', async (_, chunks) => {
    const failure = failureOf(await run(scriptedFetch({ headers: H, chunks })));
    expect(failure.requestId).toBe('req_hdr_1');
  });

  it('a 200 JSON body that is not a message carries it', async () => {
    const fetch = scriptedFetch({
      headers: { 'content-type': 'application/json', 'request-id': 'req_hdr_1' },
      chunks: ['{"type":"something_else"}'],
    });
    expect(failureOf(await run(fetch)).requestId).toBe('req_hdr_1');
  });

  it('the deadline mid-stream carries it', async () => {
    const fetch = scriptedFetch({ headers: H, chunks: [messageStart()], hang: true });
    const failure = failureOf(await run(fetch, request({ deadlineAt: Date.now() + 150 })));
    expect(failure.kind).toBe('timeout');
    expect(failure.requestId).toBe('req_hdr_1');
  });

  it('an abort mid-stream carries it', async () => {
    const controller = new AbortController();
    const fetch = scriptedFetch({ headers: H, chunks: [messageStart()], hang: true });
    setTimeout(() => controller.abort(), 50);
    const failure = failureOf(await run(fetch, request({ signal: controller.signal })));
    expect(failure.kind).toBe('aborted');
    expect(failure.requestId).toBe('req_hdr_1');
  });

  it('is scrubbed of the key', async () => {
    const fetch = scriptedFetch({
      headers: { ...H, 'request-id': `req_${KEY}` },
      chunks: [messageStart()],
    });
    expect(failureOf(await run(fetch)).requestId).toBe('req_[REDACTED]');
  });
});

describe('message_stop makes the reply final', () => {
  it('an error event after message_stop leaves the reply whole', async () => {
    const fetch = scriptedFetch({
      chunks: [
        ...completeStream('hi'),
        sse('error', { type: 'error', error: { type: 'overloaded_error', message: 'x' } }),
      ],
    });
    const reply = replyOf(await run(fetch));
    expect(reply.content).toEqual([{ type: 'text', text: 'hi' }]);
    expect(fetch.seen).toHaveLength(1);
  });

  it('stops reading at message_stop, without waiting for the body to end', async () => {
    const fetch = scriptedFetch({ chunks: completeStream('hi'), hang: true });
    const started = Date.now();
    const reply = replyOf(await run(fetch, request({ deadlineAt: Date.now() + 5_000 })));
    expect(reply.content).toEqual([{ type: 'text', text: 'hi' }]);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe('the refusal details', () => {
  const details = { type: 'refusal', category: 'cyber', explanation: 'nope' };

  it.each([
    ['no stop_details at all', {}],
    ['stop_details null', { stop_reason: null, stop_details: null }],
  ])('are kept when a later message_delta has %s', async (_, delta) => {
    const fetch = scriptedFetch({
      chunks: [
        messageStart(),
        textBlock(0, 'no'),
        messageDelta('refusal', {}, details),
        sse('message_delta', { type: 'message_delta', delta, usage: { output_tokens: 9 } }),
        messageStop(),
      ],
    });
    const reply = replyOf(await run(fetch));
    expect(reply.stop).toEqual({ kind: 'refusal', category: 'cyber', explanation: 'nope' });
    expect(reply.usage['gen_ai.usage.output_tokens']).toBe(9);
  });
});

describe('the length of a provider message', () => {
  const long = 'x'.repeat(5_000);

  it('an HTTP error body is capped', async () => {
    const fetch = scriptedFetch({
      status: 400,
      headers: { 'content-type': 'application/json' },
      chunks: [
        JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: long } }),
      ],
    });
    const failure = failureOf(await run(fetch));
    expect(failure.kind).toBe('bad_request');
    expect(failure.message).toBe(`${'x'.repeat(500)}…`);
  });

  it('an error event is capped', async () => {
    const fetch = scriptedFetch({
      chunks: [
        messageStart(),
        sse('error', { type: 'error', error: { type: 'overloaded_error', message: long } }),
      ],
    });
    expect(failureOf(await run(fetch)).message).toBe(`${'x'.repeat(500)}…`);
  });

  it('is capped after scrubbing, so a key at the cut leaves no piece of itself', async () => {
    const fetch = scriptedFetch({
      status: 401,
      headers: { 'content-type': 'application/json' },
      chunks: [
        JSON.stringify({
          type: 'error',
          error: { type: 'authentication_error', message: `${'x'.repeat(495)}${KEY} tail` },
        }),
      ],
    });
    expect(failureOf(await run(fetch)).message).toBe(`${'x'.repeat(495)}[REDA…`);
  });
});

describe('listing models', () => {
  const page = (n: number) => ({
    headers: { 'content-type': 'application/json' },
    chunks: [
      JSON.stringify({
        data: [{ id: `model-${n}`, type: 'model' }],
        has_more: true,
        first_id: `model-${n}`,
        last_id: `model-${n}`,
      }),
    ],
  });

  it('reads at most 10 pages', async () => {
    const fetch = scriptedFetch(...Array.from({ length: 12 }, (_, n) => page(n)));
    const result = await new MessagesAdapter({ fetch }).listModels(endpoint(), {
      signal: new AbortController().signal,
      deadlineAt: Date.now() + 5_000,
    });
    if (!result.ok) throw new Error(JSON.stringify(result.failure));
    expect(result.value.map((m) => m.id)).toEqual(
      Array.from({ length: 10 }, (_, n) => `model-${n}`),
    );
    expect(fetch.seen).toHaveLength(10);
    expect(fetch.seen[1]?.url).toBe('https://api.anthropic.com/v1/models?after_id=model-0');
  });

  it('ends at the deadline while paging, and asks for no further page', async () => {
    const fetch = scriptedFetch(page(0), { noHeaders: true }, page(2));
    const started = Date.now();
    const result = await new MessagesAdapter({ fetch }).listModels(endpoint(), {
      signal: new AbortController().signal,
      deadlineAt: Date.now() + 200,
    });
    expect(result.ok ? null : result.failure.kind).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(2_000);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fetch.seen).toHaveLength(2);
  });

  it('ends on an abort while paging', async () => {
    const controller = new AbortController();
    const fetch = scriptedFetch(page(0), { noHeaders: true }, page(2));
    setTimeout(() => controller.abort(), 50);
    const result = await new MessagesAdapter({ fetch }).listModels(endpoint(), {
      signal: controller.signal,
      deadlineAt: Date.now() + 5_000,
    });
    expect(result.ok ? null : result.failure.kind).toBe('aborted');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fetch.seen).toHaveLength(2);
  });
});

describe('a redirect, on a scripted transport', () => {
  it('is a not_found failure naming the status, never the Location', async () => {
    const fetch = scriptedFetch({
      status: 308,
      headers: { location: 'https://elsewhere.invalid/v1/messages?sig=secret-sig' },
    });
    const failure = failureOf(await run(fetch));
    expect(failure).toMatchObject({ kind: 'not_found', status: 308, retryable: false });
    expect(failure.message).toContain('308');
    expect(JSON.stringify(failure)).not.toContain('elsewhere');
    expect(JSON.stringify(failure)).not.toContain('secret-sig');
    expect(fetch.seen).toHaveLength(1);
  });
});

/** A stream of one block (`block`), its deltas, a stop reason and message_stop. */
const oneBlockStream = (block: unknown, deltas: unknown[], stopReason = 'end_turn') => [
  messageStart(),
  sse('content_block_start', { type: 'content_block_start', index: 0, content_block: block }),
  ...deltas.map((delta) =>
    sse('content_block_delta', { type: 'content_block_delta', index: 0, delta }),
  ),
  sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
  messageDelta(stopReason),
  messageStop(),
];

describe('deltas on a block of an unknown type', () => {
  it('a <field>_delta is appended to a string field the block started with', async () => {
    const fetch = scriptedFetch({
      chunks: oneBlockStream({ type: 'future_block', id: 'fb', text: 'a' }, [
        { type: 'text_delta', text: 'b' },
        { type: 'text_delta', text: 'c' },
      ]),
    });
    const [part] = replyOf(await run(fetch)).content;
    if (part?.type !== 'opaque') throw new Error('opaque');
    expect(opaqueData(part)).toEqual({ type: 'future_block', id: 'fb', text: 'abc' });
  });

  it.each([
    [
      'a delta whose type does not name the field',
      { type: 'future_block', id: 'abc' },
      { type: 'future_delta', id: 'def' },
    ],
    [
      'a field the block never had',
      { type: 'future_block' },
      { type: 'future_delta', newfield: 'a' },
    ],
    [
      'a field it never had, named by the delta',
      { type: 'future_block' },
      { type: 'note_delta', note: 'a' },
    ],
    ['a field that is not a string', { type: 'future_block', n: 1 }, { type: 'n_delta', n: '2' }],
    [
      'a delta with a field beside the named one',
      { type: 'future_block', text: '' },
      { type: 'text_delta', text: 'a', extra: 'b' },
    ],
    ['a non-string value', { type: 'future_block', text: '' }, { type: 'text_delta', text: 1 }],
    [
      'an inherited name',
      { type: 'future_block' },
      JSON.parse('{"type":"__proto___delta","__proto__":"x"}'),
    ],
  ])('%s is a problem, and nothing is sent back', async (_, block, delta) => {
    const fetch = scriptedFetch({ chunks: oneBlockStream(block, [delta]) });
    const failure = failureOf(await run(fetch));
    expect(failure.kind).toBe('invalid_response');
    expect(failure.message).toContain('delta');
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });
});

describe('server-side tool blocks', () => {
  it.each([
    'server_tool_use',
    'mcp_tool_use',
    'mcp_tool_result',
    'web_search_tool_result',
    'code_execution_tool_result',
  ])('a %s block fails the call, naming its type', async (type) => {
    const fetch = scriptedFetch({
      chunks: oneBlockStream({ type, id: 'srv_1', name: 'web_search', input: {} }, []),
    });
    const failure = failureOf(await run(fetch));
    expect(failure.kind).toBe('invalid_response');
    expect(failure.message).toContain(type);
  });

  it('in a whole JSON message too', async () => {
    const fetch = scriptedFetch({
      headers: { 'content-type': 'application/json' },
      chunks: [
        JSON.stringify({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-haiku-5-5',
          content: [{ type: 'server_tool_use', id: 's', name: 'web_search', input: {} }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 3, output_tokens: 2 },
        }),
      ],
    });
    expect(failureOf(await run(fetch)).message).toContain('server_tool_use');
  });

  it('a tool_use stop with no tool call fails, with the usage seen', async () => {
    const fetch = scriptedFetch({ chunks: completeStream('I will look that up.', 'tool_use') });
    const failure = failureOf(await run(fetch));
    expect(failure.kind).toBe('invalid_response');
    expect(failure.message).toContain('tool_use');
    expect(failure.usage?.['gen_ai.usage.output_tokens']).toBe(7);
  });
});

describe('a capped message is well-formed', () => {
  const errorBody = (message: string) => ({
    status: 400,
    headers: { 'content-type': 'application/json' },
    chunks: [JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } })],
  });

  it('the cut never splits a surrogate pair', async () => {
    const failure = failureOf(await run(scriptedFetch(errorBody(`${'x'.repeat(499)}😀tail`))));
    expect(failure.message).toBe(`${'x'.repeat(499)}…`);
    expect(failure.message?.isWellFormed()).toBe(true);
  });

  it('a pair just inside the cap is kept whole', async () => {
    const failure = failureOf(await run(scriptedFetch(errorBody(`${'x'.repeat(498)}😀tail`))));
    expect(failure.message).toBe(`${'x'.repeat(498)}😀…`);
  });

  it('a lone surrogate from the provider is replaced', async () => {
    const failure = failureOf(await run(scriptedFetch(errorBody('bad \ud800 text'))));
    expect(failure.message).toBe('bad � text');
  });
});

describe('a huge error body', () => {
  /** A 400 whose body is `total` bytes, the key near its start; counts the bytes read. */
  function hugeErrorFetch(total: number) {
    let read = 0;
    const encoder = new TextEncoder();
    const head = encoder.encode(`{"type":"error","error":{"message":"bad key ${KEY} `);
    const filler = encoder.encode('y'.repeat(16 * 1024));
    const fetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              if (read >= total) return controller.close();
              const chunk = read === 0 ? head : filler;
              read += chunk.length;
              controller.enqueue(chunk);
            },
          },
          { highWaterMark: 0 },
        ),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    return Object.assign(fetch, { seen: [], read: () => read });
  }

  it('is read to 64 KiB at most, and its message is scrubbed and capped', async () => {
    const fetch = hugeErrorFetch(5 * 1024 * 1024);
    const failure = failureOf(await run(fetch));
    expect(failure.kind).toBe('bad_request');
    expect(fetch.read()).toBeLessThanOrEqual(64 * 1024 + 16 * 1024);
    expect(failure.message?.length).toBeLessThanOrEqual(501);
    expect(failure.message).toContain('bad key [REDACTED]');
    expect(failure.message).not.toContain(KEY.slice(10, 20));
  });

  it('is scrubbed only up to the cap and the key length', async () => {
    const scrub = vi.spyOn(EndpointKey.prototype, 'scrub');
    try {
      failureOf(await run(hugeErrorFetch(1024 * 1024)));
      const lengths = scrub.mock.calls.map(([text]) => text.length);
      expect(lengths.length).toBeGreaterThan(0);
      expect(Math.max(...lengths)).toBeLessThanOrEqual(500 + KEY.length);
    } finally {
      scrub.mockRestore();
    }
  });
});

describe('a key a header cannot carry', () => {
  it.each([
    ['a CR LF', 'sk-ant-abcdefgh\r\nX-Evil: 1'],
    ['a control character', 'sk-ant-abc\u0007defgh'],
    ['a non-ASCII character', 'sk-ant-ключ-abcdefgh'],
    ['a leading space', ' sk-ant-abcdefgh'],
    ['a tab', 'sk-ant-abc\tdefgh'],
    ['nothing', ''],
  ])('holding %s fails auth before anything is sent', async (_, key) => {
    const fetch = scriptedFetch({ chunks: completeStream('must not be asked for') });
    const failure = failureOf(await run(fetch, request(), endpoint({ key: new EndpointKey(key) })));
    expect(failure).toMatchObject({ kind: 'auth', retryable: false, status: null });
    expect(failure.message).toMatch(/key/);
    if (key.length > 0) expect(failure.message).not.toContain('abcdefgh');
    expect(fetch.seen).toHaveLength(0);
    const probe = await new MessagesAdapter({ fetch }).getModel(
      endpoint({ key: new EndpointKey(key) }),
      { signal: new AbortController().signal, deadlineAt: Date.now() + 5_000 },
    );
    expect(probe.ok ? null : probe.failure.kind).toBe('auth');
    expect(fetch.seen).toHaveLength(0);
  });

  it('says what is wrong without the key', async () => {
    const fetch = scriptedFetch();
    const failure = failureOf(
      await run(fetch, request(), endpoint({ key: new EndpointKey('sk-ant-abc\r\ndefgh') })),
    );
    expect(failure.message).toBe('the endpoint key holds characters a header cannot carry');
  });
});

describe('the citations of a block it does not know', () => {
  const start = (citations?: unknown) =>
    sse('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'later_block', ...(citations === undefined ? {} : { citations }) },
    });
  const add = (citation: unknown) =>
    sse('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'citations_delta', citation },
    });
  const read = async (first: string, deltas: string) => {
    const stop = sse('content_block_stop', { type: 'content_block_stop', index: 0 });
    const chunks = [messageStart(), first, deltas, stop, textBlock(1, 'hi')];
    const fetch = scriptedFetch({ chunks: [...chunks, messageDelta('end_turn'), messageStop()] });
    const [part] = replyOf(await run(fetch)).content;
    if (part?.type !== 'opaque') throw new Error('expected an opaque part');
    return opaqueData(part) as { citations?: unknown[] };
  };

  it.each([
    ['after the ones it was sent with', [{ n: 0 }], [{ n: 0 }, { n: 1 }, { n: 2 }]],
    ['where it was sent with none', undefined, [{ n: 1 }, { n: 2 }]],
  ])('are kept in order, %s', async (_, sent, expected) => {
    expect((await read(start(sent), add({ n: 1 }) + add({ n: 2 }))).citations).toEqual(expected);
  });

  it('are added in time in proportion to their number', async () => {
    const least = async (count: number) => {
      const deltas = add(1).repeat(count);
      let ms = Number.POSITIVE_INFINITY;
      for (let i = 0; i < 2; i++) {
        const spent = cpuClock();
        expect((await read(start([]), deltas)).citations).toHaveLength(count);
        ms = Math.min(ms, spent());
      }
      return ms;
    };
    await least(1_000);
    expect(await least(20_000)).toBeLessThan(8 * (await least(5_000)) + 50);
  });
});
