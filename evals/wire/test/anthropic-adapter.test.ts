// The native Anthropic Messages adapter (packages/llm/src/anthropic, S§5.7) replayed against every
// committed Messages recording of Claude Haiku 5.5 through the SDK's `fetch` option. Each test
// states the neutral request, the body the adapter must send (the recorded one, or the recorded
// one plus what the adapter always adds), and the neutral result: stop outcome, content parts in
// order, tool calls, usage (normalised by hand from the recording), ids and failures.
//
// What the adapter always adds to a recorded body that left them at the model's default: adaptive
// thinking (`thinking: {type: "adaptive"}`) and an explicit `output_config.effort`; with tools, an
// explicit `tool_choice`; it always streams. Where a recorded request is one the adapter cannot
// send at all (a non-array `messages`, a sampling parameter), the recorded response is served to
// the well-formed request the adapter does send, and the test says so.
import { readFileSync } from 'node:fs';
import {
  assertRequestRules,
  EndpointKey,
  type Message,
  MessagesAdapter,
  opaqueData,
  requestRuleViolations,
  type ToolDefinition,
  type Usage,
  type WireEndpoint,
  type WireReply,
  type WireRequest,
  type WireResult,
} from '@agentic-dasher/llm';
import { type EndpointCapabilities, UNKNOWN_CAPABILITIES } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import { bodyBytes, type JsonValue, parseFixture, type WireFixture } from '../format.ts';
import { useReplayFetch } from '../replay-vitest.ts';

const DIR = new URL('../fixtures/anthropic/claude-haiku-5-5/', import.meta.url);
const fixture = (name: string): WireFixture =>
  parseFixture(JSON.parse(readFileSync(new URL(`${name}.json`, DIR), 'utf8')));

type Body = { readonly [k: string]: JsonValue };
const recorded = (f: WireFixture): Body => f.request.body as Body;

/** The fixture, expecting `body` as the request in place of the recorded one. */
const expecting = (f: WireFixture, body: Body): WireFixture => ({
  ...f,
  request: { ...f.request, body },
});

/** A recorded body plus what the adapter adds: adaptive thinking and an explicit effort. */
function withDefaults(body: Body, effort = 'medium'): Body {
  const outputConfig = (body.output_config ?? {}) as Body;
  return { ...body, thinking: { type: 'adaptive' }, output_config: { ...outputConfig, effort } };
}

const MSG_ID = `msg_${'*'.repeat(24)}`;
const REQ_ID = `req_${'*'.repeat(24)}`;
const MODEL = 'claude-haiku-5-5';
const SYSTEM = 'You are a terse assistant used to test an API client. Follow instructions exactly.';
const KEY = 'test-key-not-a-real-key-0123456789';

/** Claude Haiku 5.5 as its model record states it (messages-model-get). */
const HAIKU: EndpointCapabilities = {
  ...UNKNOWN_CAPABILITIES,
  effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  supportsReasoningOff: 'yes',
  reasoningOffSwitch: 'disabled',
};

const GET_PRICE: ToolDefinition = {
  name: 'get_price',
  description: 'Look up the current listed price of a product at one store.',
  inputSchema: {
    type: 'object',
    properties: { product: { type: 'string' }, store: { type: 'string' } },
    required: ['product', 'store'],
    additionalProperties: false,
  },
  strict: false,
};

const user = (text: string): Message => ({ role: 'user', content: [{ type: 'text', text }] });

function endpoint(
  model = MODEL,
  capabilities: EndpointCapabilities = UNKNOWN_CAPABILITIES,
): WireEndpoint {
  return {
    baseUrl: 'https://api.anthropic.com/v1',
    model,
    key: new EndpointKey(KEY),
    capabilities,
  };
}

function request(overrides: Partial<WireRequest> = {}): WireRequest {
  return {
    system: [{ text: SYSTEM }],
    messages: [user('Reply with the single word: ready.')],
    tools: [],
    toolChoice: { type: 'auto' },
    output: null,
    effort: 'medium',
    maxOutputTokens: 512,
    cachePrefix: false,
    signal: new AbortController().signal,
    deadlineAt: Date.now() + 30_000,
    ...overrides,
  };
}

const usage = (
  input: number,
  read: number,
  write: number,
  output: number,
  reasoning: number,
): Usage => ({
  'gen_ai.usage.input_tokens': input,
  'gen_ai.usage.cache_read.input_tokens': read,
  'gen_ai.usage.cache_write.input_tokens': write,
  'gen_ai.usage.output_tokens': output,
  'gen_ai.usage.reasoning.output_tokens': reasoning,
});

function replyOf(result: WireResult): WireReply {
  if (!result.ok) throw new Error(`expected a reply, got ${JSON.stringify(result.failure)}`);
  return result.reply;
}

/** Replays one fixture (expecting `body`) through a fresh adapter; also checks the request rules. */
async function replay(f: WireFixture, body: Body, ep: WireEndpoint, req: WireRequest) {
  const fetch = useReplayFetch(expecting(f, body));
  const sent: unknown[] = [];
  const adapter = new MessagesAdapter({ fetch, onRequest: (b) => sent.push(b) });
  const result = await adapter.call(ep, req);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toEqual(body);
  assertRequestRules(sent[0]);
  // The observed body never holds the key.
  expect(JSON.stringify(sent[0])).not.toContain(KEY);
  return result;
}

const parts = (reply: WireReply) => reply.content.map((p) => p.type);

describe('Messages fixtures replayed through the adapter', () => {
  it('messages-stream: end_turn, one text part, final usage', async () => {
    const f = fixture('messages-stream');
    const result = await replay(f, withDefaults(recorded(f)), endpoint(), request());
    const reply = replyOf(result);
    expect(reply.stop).toEqual({ kind: 'end_turn' });
    expect(reply.content).toEqual([{ type: 'text', text: 'ready' }]);
    // 45 + 0 + 0 input, 4 output, 0 thinking.
    expect(reply.usage).toEqual(usage(45, 0, 0, 4, 0));
    expect(reply.finishReasons).toEqual(['end_turn']);
    expect(reply.responseId).toBe(MSG_ID);
    expect(reply.responseModel).toBe(MODEL);
    // The recorder drops the request-id header (README, Format), so none is seen here.
    expect(reply.requestId).toBeNull();
    expect(reply.providerCost).toBeNull();
    expect(reply.timing.firstTokenMs).not.toBeNull();
  });

  it('messages-nonstream: a whole JSON message on a 200 is read like a stream', async () => {
    const f = fixture('messages-nonstream');
    // The adapter always streams; the recorded JSON reply is served to its streamed request.
    const body = withDefaults({ ...recorded(f), stream: true });
    const reply = replyOf(await replay(f, body, endpoint(), request()));
    expect(reply.stop).toEqual({ kind: 'end_turn' });
    expect(reply.content).toEqual([{ type: 'text', text: 'ready' }]);
    expect(reply.usage).toEqual(usage(45, 0, 0, 4, 0));
    expect(reply.responseId).toBe(MSG_ID);
    expect(reply.timing.firstTokenMs).toBeNull();
  });

  it('messages-stream-max-tokens: truncated at the output cap', async () => {
    const f = fixture('messages-stream-max-tokens');
    const req = request({
      messages: [user('Count from 1 to 200, separated by spaces.')],
      maxOutputTokens: 16,
    });
    const reply = replyOf(await replay(f, withDefaults(recorded(f)), endpoint(), req));
    expect(reply.stop).toEqual({ kind: 'truncated', limit: 'max_output_tokens' });
    expect(reply.content).toEqual([{ type: 'text', text: '1 2 3 4 5 6 7 8 ' }]);
    // message_start said 8 output tokens; the last message_delta's 16 is the one stored.
    expect(reply.usage).toEqual(usage(51, 0, 0, 16, 0));
    expect(reply.finishReasons).toEqual(['max_tokens']);
  });

  it('messages-tool-auto: one tool call, arguments from the joined fragments', async () => {
    const f = fixture('messages-tool-auto');
    const req = request({
      messages: [user('What does the Kindle Paperwhite cost at Amazon? Use the tool.')],
      tools: [GET_PRICE],
    });
    const reply = replyOf(await replay(f, withDefaults(recorded(f)), endpoint(), req));
    expect(reply.stop).toEqual({ kind: 'tool_use' });
    expect(reply.content).toEqual([
      {
        type: 'tool_call',
        id: 'toolu_01PaK7N9Kp2XdeLtB6kZxHxh',
        name: 'get_price',
        rawArguments: '{"product": "Kindle Paperwhite", "store": "Amazon"}',
        argumentsParsed: true,
        arguments: { product: 'Kindle Paperwhite', store: 'Amazon' },
      },
    ]);
    expect(reply.usage).toEqual(usage(448, 0, 0, 80, 0));
    expect(reply.finishReasons).toEqual(['tool_use']);
  });

  it('messages-tool-choice-any-parallel: required maps to any; two calls in order', async () => {
    const f = fixture('messages-tool-choice-any-parallel');
    const req = request({
      messages: [
        user('Get the price of the Kindle Paperwhite at Amazon and at Best Buy, in parallel.'),
      ],
      tools: [GET_PRICE],
      toolChoice: { type: 'required' },
    });
    const reply = replyOf(await replay(f, withDefaults(recorded(f)), endpoint(), req));
    expect(reply.stop).toEqual({ kind: 'tool_use' });
    expect(parts(reply)).toEqual(['tool_call', 'tool_call']);
    const calls = reply.content.flatMap((p) => (p.type === 'tool_call' ? [p] : []));
    expect(calls.map((c) => c.id)).toEqual([
      'toolu_017kvVgJXQMSj8AWDsrFsKeJ',
      'toolu_01TNk64uMn85DkvaU2i8Y2nL',
    ]);
    expect(calls.map((c) => c.arguments)).toEqual([
      { product: 'Kindle Paperwhite', store: 'Amazon' },
      { product: 'Kindle Paperwhite', store: 'Best Buy' },
    ]);
    expect(reply.usage).toEqual(usage(575, 0, 0, 148, 0));
  });

  it('messages-tool-choice-none: accepted, and the reply is empty', async () => {
    const f = fixture('messages-tool-choice-none');
    const req = request({
      messages: [user('What does the Kindle Paperwhite cost at Amazon? Use the tool.')],
      tools: [GET_PRICE],
      toolChoice: { type: 'none' },
    });
    const reply = replyOf(await replay(f, withDefaults(recorded(f)), endpoint(), req));
    expect(reply.stop).toEqual({ kind: 'end_turn' });
    expect(reply.content).toEqual([]);
    expect(reply.usage).toEqual(usage(448, 0, 0, 1, 0));
  });

  it('messages-tool-result-followup: a tool call and its result sent back', async () => {
    const f = fixture('messages-tool-result-followup');
    const req = request({
      messages: [
        user('What does the Kindle Paperwhite cost at Amazon? Use the tool.'),
        {
          role: 'assistant',
          content: [
            {
              type: 'tool_call',
              id: 'toolu_wire_1',
              name: 'get_price',
              rawArguments: '{"product":"Kindle Paperwhite","store":"Amazon"}',
              argumentsParsed: true,
              arguments: { product: 'Kindle Paperwhite', store: 'Amazon' },
            },
          ],
        },
        {
          role: 'tool_result',
          callId: 'toolu_wire_1',
          name: 'get_price',
          content: '{"status":"not_found"}',
          isError: false,
        },
      ],
      tools: [GET_PRICE],
    });
    // The recording left tool_choice out; the adapter always states it.
    const body = withDefaults({ ...recorded(f), tool_choice: { type: 'auto' } });
    const reply = replyOf(await replay(f, body, endpoint(), req));
    expect(reply.stop).toEqual({ kind: 'end_turn' });
    expect(reply.content).toEqual([
      {
        type: 'text',
        text: 'The price lookup returned "not_found" for the Kindle Paperwhite at Amazon, so I can\'t give a price.',
      },
    ]);
    expect(reply.usage).toEqual(usage(543, 0, 0, 40, 0));
  });

  it('messages-json-schema: output_config.format carries the schema', async () => {
    const f = fixture('messages-json-schema');
    const schema = {
      type: 'object',
      properties: { brand: { type: 'string' }, model: { type: 'string' } },
      required: ['brand', 'model'],
      additionalProperties: false,
    } as const;
    const req = request({
      messages: [user('Describe the Kindle Paperwhite as a product record.')],
      output: { rung: 'json_schema', name: 'product', schema },
    });
    const reply = replyOf(await replay(f, withDefaults(recorded(f)), endpoint(), req));
    expect(reply.stop).toEqual({ kind: 'end_turn' });
    expect(reply.content).toEqual([
      { type: 'text', text: '{"brand": "Amazon", "model": "Kindle Paperwhite"}' },
    ]);
    expect(reply.usage).toEqual(usage(261, 0, 0, 29, 0));
  });

  it('messages-thinking-summarized: a thinking block first, held opaque', async () => {
    const f = fixture('messages-thinking-summarized');
    const req = request({
      messages: [user('Is 391 a prime number? Answer yes or no.')],
      effort: 'low',
      maxOutputTokens: 2048,
    });
    // The recording asked for `display: "summarized"`; the adapter never shows thinking and sends
    // adaptive thinking without a display mode.
    const body = withDefaults(recorded(f), 'low');
    const reply = replyOf(await replay(f, body, endpoint(), req));
    expect(reply.stop).toEqual({ kind: 'end_turn' });
    expect(parts(reply)).toEqual(['opaque', 'text']);
    const [thinking, text] = reply.content;
    if (thinking?.type !== 'opaque') throw new Error('expected an opaque part first');
    expect(thinking.wire).toBe('anthropic_messages');
    expect(thinking.model).toBe(MODEL);
    expect(opaqueData(thinking)).toEqual(thinkingBlockOf(f));
    expect(text).toEqual({ type: 'text', text: 'No' });
    // 52 input; 38 output of which 35 thinking.
    expect(reply.usage).toEqual(usage(52, 0, 0, 38, 35));
  });

  it('messages-thinking-disabled: off sends the switch the capabilities name, at the floor', async () => {
    const f = fixture('messages-thinking-disabled');
    const req = request({
      messages: [user('Is 391 a prime number? Answer yes or no.')],
      effort: 'off',
    });
    // Byte-stable with the recording: thinking disabled, effort low (Haiku 5.5's lowest level).
    const reply = replyOf(await replay(f, recorded(f), endpoint(MODEL, HAIKU), req));
    expect(reply.stop).toEqual({ kind: 'end_turn' });
    expect(reply.content).toEqual([{ type: 'text', text: 'No' }]);
    expect(reply.usage).toEqual(usage(51, 0, 0, 3, 0));
  });

  it('messages-cache-first and -second: breakpoint on the last system block; write then read', async () => {
    const first = fixture('messages-cache-first');
    const second = fixture('messages-cache-second');
    const system = ((recorded(first).system as Body[])[0] as Body).text as string;
    const cached = (word: string) =>
      request({
        system: [{ text: system }],
        messages: [user(`Reply with the single word: ${word}.`)],
        maxOutputTokens: 256,
        cachePrefix: true,
      });
    const a = replyOf(
      await replay(first, withDefaults(recorded(first)), endpoint(), cached('ready')),
    );
    expect(a.stop).toEqual({ kind: 'end_turn' });
    expect(a.content).toEqual([{ type: 'text', text: 'ready' }]);
    // 17 uncached + 3,628 written = 3,645 input.
    expect(a.usage).toEqual(usage(3645, 0, 3628, 4, 0));
    const b = replyOf(
      await replay(second, withDefaults(recorded(second)), endpoint(), cached('done')),
    );
    expect(b.content).toEqual([{ type: 'text', text: 'done' }]);
    // 16 uncached + 3,628 read = 3,644 input; message_start said 2 output, message_delta 3.
    expect(b.usage).toEqual(usage(3644, 3628, 0, 3, 0));
  });

  it('messages-error-bad-credentials: 401 auth, with the error body and request id', async () => {
    const f = fixture('messages-error-bad-credentials');
    const result = await replay(f, withDefaults(recorded(f)), endpoint(), request());
    expect(result).toEqual({
      ok: false,
      failure: expect.objectContaining({
        kind: 'auth',
        status: 401,
        providerErrorType: 'authentication_error',
        message: 'invalid x-api-key',
        requestId: REQ_ID,
        retryable: false,
        countsForBreaker: true,
        usage: null,
      }),
    });
  });

  it('messages-error-unknown-model: 404 not_found', async () => {
    const f = fixture('messages-error-unknown-model');
    const result = await replay(
      f,
      withDefaults(recorded(f)),
      endpoint('agentic-dasher-no-such-model'),
      request(),
    );
    expect(result).toEqual({
      ok: false,
      failure: expect.objectContaining({
        kind: 'not_found',
        status: 404,
        providerErrorType: 'not_found_error',
        message: 'model: agentic-dasher-no-such-model',
        requestId: REQ_ID,
      }),
    });
  });

  it('messages-error-rejected-request: 400 bad_request (served to a well-formed request)', async () => {
    const f = fixture('messages-error-rejected-request');
    // The recording sent `messages: "not-an-array"`, which the adapter cannot produce.
    const body = withDefaults({
      model: MODEL,
      max_tokens: 64,
      messages: [{ role: 'user', content: 'Reply with the single word: ready.' }],
      stream: true,
    });
    const result = await replay(f, body, endpoint(), request({ system: [], maxOutputTokens: 64 }));
    expect(result).toEqual({
      ok: false,
      failure: expect.objectContaining({
        kind: 'bad_request',
        status: 400,
        providerErrorType: 'invalid_request_error',
        message: 'messages: Input should be a valid array',
        requestId: REQ_ID,
        retryable: false,
        countsForBreaker: false,
      }),
    });
  });

  it('messages-error-sampling: 400 bad_request; the recorded body breaks the request rules', async () => {
    const f = fixture('messages-error-sampling');
    expect(requestRuleViolations(recorded(f))).toEqual(['sampling parameter temperature is sent']);
    expect(() => assertRequestRules(recorded(f))).toThrow(/temperature/);
    // The adapter has no sampling field, so the recorded response is served to its own request.
    const { temperature: _dropped, ...rest } = recorded(f);
    const result = await replay(f, withDefaults(rest), endpoint(), request());
    expect(result).toEqual({
      ok: false,
      failure: expect.objectContaining({
        kind: 'bad_request',
        status: 400,
        providerErrorType: 'invalid_request_error',
        message: 'temperature: Extra inputs are not permitted',
        requestId: REQ_ID,
      }),
    });
  });

  it('messages-count-tokens: the probe counts the prompt', async () => {
    const f = fixture('messages-count-tokens');
    // The recording left tool_choice out; the adapter always states it.
    const fetch = useReplayFetch(expecting(f, { ...recorded(f), tool_choice: { type: 'auto' } }));
    const adapter = new MessagesAdapter({ fetch });
    const result = await adapter.countTokens(
      endpoint(),
      request({
        messages: [user('What does the Kindle Paperwhite cost at Amazon? Use the tool.')],
        tools: [GET_PRICE],
      }),
    );
    expect(result).toEqual({ ok: true, value: 448 });
  });

  it('messages-model-get: the probe reads the model record', async () => {
    const f = fixture('messages-model-get');
    const fetch = useReplayFetch(f);
    const adapter = new MessagesAdapter({ fetch });
    const signal = new AbortController().signal;
    const result = await adapter.getModel(endpoint(), {
      signal,
      deadlineAt: Date.now() + 30_000,
    });
    if (!result.ok) throw new Error(JSON.stringify(result.failure));
    expect(result.value).toMatchObject({
      id: MODEL,
      displayName: 'Claude Haiku 5.5',
      maxInputTokens: 1_000_000,
      maxOutputTokens: 128_000,
      effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      thinkingTypes: { adaptive: true, disabled: true, enabled: false, betweenTools: false },
      structuredOutputs: true,
    });
  });

  it('messages-models-list: the probe lists the models', async () => {
    const f = fixture('messages-models-list');
    const fetch = useReplayFetch(f);
    const adapter = new MessagesAdapter({ fetch });
    const result = await adapter.listModels(endpoint(), {
      signal: new AbortController().signal,
      deadlineAt: Date.now() + 30_000,
    });
    if (!result.ok) throw new Error(JSON.stringify(result.failure));
    expect(result.value).toHaveLength(14);
    expect(result.value[0]?.id).toBe('claude-fable-5-2');
    expect(result.value.map((m) => m.id)).toContain(MODEL);
  });

  it('sends the headers the recordings sent, and no other', async () => {
    // What undici adds on the wire itself (accept-encoding) is not in the fetch's headers.
    const recordedHeaders = (f: WireFixture) =>
      Object.entries(f.request.headers)
        .filter(([name]) => name !== 'accept-encoding')
        .map(([name, value]) => [name, name === 'user-agent' || name === 'x-api-key' ? '*' : value])
        .sort();
    const sentHeaders = (init: RequestInit | undefined) =>
      [...new Headers(init?.headers).entries()]
        .map(([name, value]) => [name, name === 'user-agent' || name === 'x-api-key' ? '*' : value])
        .sort();
    const stream = fixture('messages-stream');
    const model = fixture('messages-model-get');
    const replay = useReplayFetch([expecting(stream, withDefaults(recorded(stream))), model]);
    const sent: string[][][] = [];
    const adapter = new MessagesAdapter({
      fetch: (input, init) => {
        sent.push(sentHeaders(init));
        return replay(input, init);
      },
    });
    replyOf(await adapter.call(endpoint(), request()));
    const got = await adapter.getModel(endpoint(), {
      signal: new AbortController().signal,
      deadlineAt: Date.now() + 30_000,
    });
    expect(got.ok).toBe(true);
    expect(sent).toEqual([recordedHeaders(stream), recordedHeaders(model)]);
  });

  it('every recorded request but the sampling one keeps the request rules', () => {
    const names = [
      'messages-cache-first',
      'messages-cache-second',
      'messages-count-tokens',
      'messages-error-bad-credentials',
      'messages-error-rejected-request',
      'messages-error-unknown-model',
      'messages-json-schema',
      'messages-nonstream',
      'messages-stream-max-tokens',
      'messages-stream',
      'messages-thinking-disabled',
      'messages-thinking-summarized',
      'messages-tool-auto',
      'messages-tool-choice-any-parallel',
      'messages-tool-choice-none',
      'messages-tool-result-followup',
    ];
    for (const name of names)
      expect(requestRuleViolations(recorded(fixture(name))), name).toEqual([]);
  });
});

/** The thinking block of the recording, assembled from its SSE text by this test alone. */
function thinkingBlockOf(f: WireFixture): Body {
  const text = Buffer.from(bodyBytes(f)).toString('utf8');
  let block: { type: string; thinking: string; signature: string } | null = null;
  for (const event of text.split('\n\n')) {
    const data = event.split('\n').find((l) => l.startsWith('data: '));
    if (data === undefined) continue;
    const e = JSON.parse(data.slice(6));
    if (e.type === 'content_block_start' && e.content_block.type === 'thinking') {
      block = { ...e.content_block };
    } else if (e.type === 'content_block_delta' && block !== null && e.index === 0) {
      if (e.delta.type === 'thinking_delta') block.thinking += e.delta.thinking;
      if (e.delta.type === 'signature_delta') block.signature += e.delta.signature;
    }
  }
  if (block === null) throw new Error('no thinking block in the recording');
  return block;
}

describe('a thinking block round-trips byte for byte', () => {
  it('goes back in the follow-up exactly as the recording held it', async () => {
    const f = fixture('messages-thinking-summarized');
    const fetch = useReplayFetch(expecting(f, withDefaults(recorded(f), 'low')));
    const adapter = new MessagesAdapter({ fetch });
    const question = user('Is 391 a prime number? Answer yes or no.');
    const first = replyOf(
      await adapter.call(
        endpoint(),
        request({ messages: [question], effort: 'low', maxOutputTokens: 2048 }),
      ),
    );

    // The follow-up is not sent anywhere: the observer sees its body, and the fetch refuses it.
    const sent: Body[] = [];
    const follow = new MessagesAdapter({
      fetch: async () => {
        throw new Error('not sent');
      },
      onRequest: (b) => sent.push(b as Body),
    });
    await follow.call(
      endpoint(),
      request({
        messages: [question, { role: 'assistant', content: first.content }, user('And 393?')],
        effort: 'low',
      }),
    );
    expect(sent).toHaveLength(1);
    const messages = sent[0]?.messages as Body[];
    const assistant = messages[1] as Body;
    expect(assistant.role).toBe('assistant');
    const blocks = assistant.content as Body[];
    const expected = thinkingBlockOf(f);
    expect(blocks[0]).toEqual(expected);
    expect(JSON.stringify(blocks[0])).toBe(JSON.stringify(expected));
    expect((blocks[0] as Body).signature).toHaveLength(884);
    expect(blocks[1]).toEqual({ type: 'text', text: 'No' });
  });

  it('drops a thinking block from another model, and an assistant turn left empty', async () => {
    const f = fixture('messages-thinking-summarized');
    const fetch = useReplayFetch(expecting(f, withDefaults(recorded(f), 'low')));
    const adapter = new MessagesAdapter({ fetch });
    const question = user('Is 391 a prime number? Answer yes or no.');
    const first = replyOf(
      await adapter.call(
        endpoint(),
        request({ messages: [question], effort: 'low', maxOutputTokens: 2048 }),
      ),
    );
    const thinkingOnly = first.content.filter((p) => p.type === 'opaque');
    const sent: Body[] = [];
    const follow = new MessagesAdapter({
      fetch: async () => {
        throw new Error('not sent');
      },
      onRequest: (b) => sent.push(b as Body),
    });
    // The same transcript moved to another model: the thinking part is not its own.
    await follow.call(
      endpoint('claude-sonnet-5-5'),
      request({
        messages: [
          question,
          { role: 'assistant', content: first.content },
          user('And 393?'),
          { role: 'assistant', content: thinkingOnly },
          user('And 395?'),
        ],
      }),
    );
    const messages = sent[0]?.messages as Body[];
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'user']);
    expect(messages[1]).toEqual({ role: 'assistant', content: [{ type: 'text', text: 'No' }] });
  });
});
