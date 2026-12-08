// The native Anthropic Messages adapter against a scripted transport: what the recordings in
// evals/wire do not hold (a refusal, an error event mid-stream, a stream cut short, the deadline,
// an abort, a 529 with retry-after, an echoed key), and the request it builds.
import { type EndpointCapabilities, UNKNOWN_CAPABILITIES } from '@agentic-dasher/shared';
import { afterEach, describe, expect, it } from 'vitest';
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

  describe('with Anthropic credentials in the environment', () => {
    const saved = { ...process.env };
    afterEach(() => {
      for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL']) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    });
    it('uses only the endpoint key and base URL', async () => {
      process.env.ANTHROPIC_API_KEY = 'env-api-key-must-not-be-sent';
      process.env.ANTHROPIC_AUTH_TOKEN = 'env-auth-token-must-not-be-sent';
      process.env.ANTHROPIC_BASE_URL = 'https://example.invalid';
      const fetch = scriptedFetch({ chunks: completeStream('hi') });
      replyOf(await run(fetch));
      const seen = fetch.seen[0];
      expect(seen?.url).toBe('https://api.anthropic.com/v1/messages');
      expect(seen?.headers.authorization).toBeUndefined();
      expect(seen?.headers['x-api-key']).toBe(KEY);
      expect(JSON.stringify(seen)).not.toContain('must-not-be-sent');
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

  it('a content block of a type it does not know is invalid_response', async () => {
    const fetch = scriptedFetch({
      chunks: [
        messageStart(),
        sse('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: {
            type: 'server_tool_use',
            id: 'srvtoolu_1',
            name: 'web_search',
            input: {},
          },
        }),
        messageDelta('end_turn'),
        messageStop(),
      ],
    });
    const failure = failureOf(await run(fetch));
    expect(failure.kind).toBe('invalid_response');
    expect(failure.message).toContain('server_tool_use');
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
