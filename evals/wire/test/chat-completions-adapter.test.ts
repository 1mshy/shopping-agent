// The Chat Completions adapter (packages/llm/src/chat-completions, S§5.7) replayed against every
// usable recording of Claude Haiku 5.5 through Anthropic's OpenAI-compatibility endpoint, through
// the adapter's injected `fetch`. Each test states the neutral request and the endpoint's
// capabilities, the replay checks that the adapter sends the recorded body, and the test checks
// the neutral result: stop outcome, parts, usage (normalised by hand from the recording), ids and
// failures. These are the project's only Chat Completions recordings; other servers' shapes are
// scripted in packages/llm/test/chat-completions.
//
// The adapter refuses `api.anthropic.com` on this wire (S§5.7), so the recordings are replayed
// from a neutral base URL with the recorded path: the replay compares the path, not the host.
//
// What does not replay as recorded, and why:
// - `models-list`: `GET /v1/models` is the probe's step 1, not a call this adapter makes.
// - `tool-auto`: the recording sent `tool_choice: "auto"`; the adapter leaves `auto` out (it is
//   the default wherever tools are sent, and `tool-result-followup` was recorded without it), so
//   the request is checked against the recorded body less that one field.
// - `error-rejected-request`: the recorded request (`messages` not an array, no cap) is one the
//   adapter cannot send; its recorded response is served to a well-formed request instead.
import { readFileSync } from 'node:fs';
import {
  ChatCompletionsAdapter,
  EndpointKey,
  type Message,
  type ToolDefinition,
  type Usage,
  type WireEndpoint,
  type WireReply,
  type WireRequest,
  type WireResult,
} from '@agentic-dasher/llm';
import { type EndpointCapabilities, UNKNOWN_CAPABILITIES } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import { type JsonValue, parseFixture, type WireFixture } from '../format.ts';
import { useReplayFetch } from '../replay-vitest.ts';

const DIR = new URL('../fixtures/anthropic-compat/claude-haiku-5-5/', import.meta.url);
const fixture = (name: string): WireFixture =>
  parseFixture(JSON.parse(readFileSync(new URL(`${name}.json`, DIR), 'utf8')));

type Body = { readonly [k: string]: JsonValue };
const recorded = (f: WireFixture): Body => f.request.body as Body;
/** The fixture, expecting `body` as the request in place of the recorded one. */
const expecting = (f: WireFixture, body: Body): WireFixture => ({
  ...f,
  request: { ...f.request, body },
});

const BASE_URL = 'https://compat.invalid/v1';
const MODEL = 'claude-haiku-5-5';
const MSG_ID = `msg_${'*'.repeat(24)}`;
const SYSTEM = 'You are a terse assistant used to test an API client. Follow instructions exactly.';
const READY = 'Reply with the single word: ready.';
const COUNT = 'Count from 1 to 200, separated by spaces.';
const PRICE = 'What does the Kindle Paperwhite cost at Amazon? Use the tool.';
const KEY = 'test-key-not-a-real-key-0123456789';

/**
 * The endpoint as a probe would leave it for these recordings: it takes `max_completion_tokens`,
 * and it lists no effort levels, so no effort field is sent (none of the recordings but the two
 * reasoning ones sent one, and the endpoint ignores it).
 */
const COMPAT: EndpointCapabilities = {
  ...UNKNOWN_CAPABILITIES,
  maxTokensField: 'max_completion_tokens',
  effortLevels: [],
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

function endpoint(capabilities: Partial<EndpointCapabilities> = {}, model = MODEL): WireEndpoint {
  return {
    baseUrl: BASE_URL,
    model,
    key: new EndpointKey(KEY),
    capabilities: { ...COMPAT, ...capabilities },
  };
}

function request(overrides: Partial<WireRequest>): WireRequest {
  return {
    system: [{ text: SYSTEM }],
    messages: [user(READY)],
    tools: [],
    toolChoice: { type: 'auto' },
    output: null,
    effort: 'medium',
    maxOutputTokens: 64,
    cachePrefix: false,
    signal: new AbortController().signal,
    deadlineAt: Date.now() + 10_000,
    ...overrides,
  };
}

async function replay(
  fixtures: WireFixture | readonly WireFixture[],
  ep: WireEndpoint,
  ...requests: WireRequest[]
): Promise<WireResult[]> {
  const fetch = useReplayFetch(fixtures);
  const adapter = new ChatCompletionsAdapter({ fetch });
  const results: WireResult[] = [];
  for (const r of requests) results.push(await adapter.call(ep, r));
  return results;
}

async function replayOne(f: WireFixture, ep: WireEndpoint, r: WireRequest): Promise<WireResult> {
  const [result] = await replay(f, ep, r);
  if (result === undefined) throw new Error('no result');
  return result;
}

function reply(result: WireResult): WireReply {
  if (!result.ok) throw new Error(`expected a reply, got ${JSON.stringify(result.failure)}`);
  return result.reply;
}

const usage = (input: number, output: number): Usage => ({
  'gen_ai.usage.input_tokens': input,
  'gen_ai.usage.cache_read.input_tokens': null,
  'gen_ai.usage.cache_write.input_tokens': null,
  'gen_ai.usage.output_tokens': output,
  'gen_ai.usage.reasoning.output_tokens': null,
});

/** What every recorded reply carries beside its content. */
const recordedReply = (finish: string, input: number, output: number) => ({
  usage: usage(input, output),
  providerCost: null,
  responseId: MSG_ID,
  responseModel: MODEL,
  finishReasons: [finish],
  // The recorder keeps no request id header (`x-request-id` is not on its allow-list).
  requestId: null,
});

describe('Chat Completions adapter against the anthropic-compat recordings', () => {
  it('stream-usage: a plain streamed reply, usage in the finishing chunk', async () => {
    const r = reply(await replayOne(fixture('stream-usage'), endpoint(), request({})));
    expect(r).toMatchObject({ stop: { kind: 'end_turn' }, ...recordedReply('stop', 45, 4) });
    expect(r.content).toEqual([{ type: 'text', text: 'ready' }]);
    expect(r.timing.firstTokenMs).not.toBeNull();
  });

  it('nonstream-usage: a whole reply where usage does not stream', async () => {
    const ep = endpoint({ supportsUsageInStreaming: 'no' });
    const r = reply(await replayOne(fixture('nonstream-usage'), ep, request({})));
    expect(r).toMatchObject({ stop: { kind: 'end_turn' }, ...recordedReply('stop', 45, 4) });
    expect(r.content).toEqual([{ type: 'text', text: 'ready' }]);
    expect(r.timing.firstTokenMs).toBeNull();
  });

  it('developer-role: the system text as a developer message', async () => {
    const ep = endpoint({ supportsDeveloperRole: 'yes' });
    const r = reply(await replayOne(fixture('developer-role'), ep, request({})));
    expect(r).toMatchObject({ stop: { kind: 'end_turn' }, ...recordedReply('stop', 45, 4) });
    expect(r.content).toEqual([{ type: 'text', text: 'ready' }]);
  });

  for (const [name, field] of [
    ['stream-max-completion-tokens', 'max_completion_tokens'],
    ['stream-max-tokens', 'max_tokens'],
  ] as const) {
    it(`${name}: a length finish is a typed truncation, the partial text kept`, async () => {
      const ep = endpoint({ maxTokensField: field });
      const req = request({ messages: [user(COUNT)], maxOutputTokens: 16 });
      const r = reply(await replayOne(fixture(name), ep, req));
      expect(r).toMatchObject({
        stop: { kind: 'truncated', limit: 'max_output_tokens' },
        ...recordedReply('length', 51, 16),
      });
      expect(r.content).toEqual([{ type: 'text', text: '1 2 3 4 5 6 7 8 ' }]);
    });
  }

  it('reasoning-off: effort off as reasoning_effort none', async () => {
    const r = reply(
      await replayOne(fixture('reasoning-off'), endpoint(), request({ effort: 'off' })),
    );
    expect(r).toMatchObject({ stop: { kind: 'end_turn' }, ...recordedReply('stop', 45, 4) });
    expect(r.content).toEqual([{ type: 'text', text: 'ready' }]);
  });

  it('reasoning-on: the level asked for while the levels are unknown; no reasoning reported', async () => {
    const ep = endpoint({ effortLevels: null });
    const req = request({
      messages: [user('Is 391 a prime number? Answer yes or no.')],
      effort: 'low',
      maxOutputTokens: 1024,
    });
    const r = reply(await replayOne(fixture('reasoning-on'), ep, req));
    // 38 completion tokens for a visible "No": the endpoint reasons and reports none of it.
    expect(r).toMatchObject({ stop: { kind: 'end_turn' }, ...recordedReply('stop', 52, 38) });
    expect(r.content).toEqual([{ type: 'text', text: 'No' }]);
  });

  it('json-schema-strict: a strict json_schema response format, the JSON as text', async () => {
    const schema = {
      type: 'object',
      properties: { brand: { type: 'string' }, model: { type: 'string' } },
      required: ['brand', 'model'],
      additionalProperties: false,
    };
    const req = request({
      messages: [user('Describe the Kindle Paperwhite as a product record.')],
      output: { rung: 'json_schema', name: 'product_record', schema },
      maxOutputTokens: 128,
    });
    const r = reply(await replayOne(fixture('json-schema-strict'), endpoint(), req));
    expect(r).toMatchObject({ stop: { kind: 'end_turn' }, ...recordedReply('stop', 261, 29) });
    expect(r.content).toEqual([
      { type: 'text', text: '{"brand": "Amazon", "model": "Kindle Paperwhite"}' },
    ]);
  });

  it('json-object: refused by the endpoint with a 400, a bad request', async () => {
    const req = request({
      messages: [
        user('Return a JSON object with keys "brand" and "model" for the Kindle Paperwhite.'),
      ],
      output: { rung: 'json_object', name: 'product_record', schema: { type: 'object' } },
      maxOutputTokens: 128,
    });
    const result = await replayOne(fixture('json-object'), endpoint(), req);
    expect(result).toEqual({
      ok: false,
      failure: {
        kind: 'bad_request',
        retryable: false,
        countsForBreaker: false,
        status: 400,
        providerErrorType: 'invalid_request_error',
        providerErrorCode: 'invalid_request_error',
        message: "response_format.type: Input should be 'json_schema'",
        requestId: null,
        retryAfterMs: null,
        usage: null,
      },
    });
  });

  it('tool-auto: one tool call assembled from its fragments (auto sent as no tool_choice)', async () => {
    const f = fixture('tool-auto');
    const { tool_choice: _auto, ...withoutAuto } = recorded(f);
    const req = request({ messages: [user(PRICE)], tools: [GET_PRICE], maxOutputTokens: 256 });
    const r = reply(await replayOne(expecting(f, withoutAuto), endpoint(), req));
    expect(r).toMatchObject({
      stop: { kind: 'tool_use' },
      ...recordedReply('tool_calls', 448, 80),
    });
    expect(r.content).toEqual([
      {
        type: 'tool_call',
        id: 'toolu_015cnWCL33CGf6vUjLhNUbh8',
        name: 'get_price',
        rawArguments: '{"product": "Kindle Paperwhite", "store": "Amazon"}',
        argumentsParsed: true,
        arguments: { product: 'Kindle Paperwhite', store: 'Amazon' },
      },
    ]);
  });

  it('tool-required-parallel: a forced choice and parallel calls, two calls by index', async () => {
    const ep = endpoint({ supportsParallelToolCalls: 'yes' });
    const req = request({
      messages: [
        user('Get the price of the Kindle Paperwhite at Amazon and at Best Buy, in parallel.'),
      ],
      tools: [GET_PRICE],
      toolChoice: { type: 'required' },
      maxOutputTokens: 256,
    });
    const r = reply(await replayOne(fixture('tool-required-parallel'), ep, req));
    expect(r).toMatchObject({
      stop: { kind: 'tool_use' },
      ...recordedReply('tool_calls', 575, 148),
    });
    const call = (id: string, store: string) => ({
      type: 'tool_call',
      id,
      name: 'get_price',
      rawArguments: `{"product": "Kindle Paperwhite", "store": "${store}"}`,
      argumentsParsed: true,
      arguments: { product: 'Kindle Paperwhite', store },
    });
    expect(r.content).toEqual([
      call('toolu_01D3AC1Uoz1kY2V1DsrKVqxL', 'Amazon'),
      call('toolu_01HRAUbNtnBhJd573BVW9Ngi', 'Best Buy'),
    ]);
  });

  it('tool-choice-none: accepted, and the reply is empty', async () => {
    const req = request({
      messages: [user(PRICE)],
      tools: [GET_PRICE],
      toolChoice: { type: 'none' },
      maxOutputTokens: 128,
    });
    const r = reply(await replayOne(fixture('tool-choice-none'), endpoint(), req));
    expect(r).toMatchObject({ stop: { kind: 'end_turn' }, ...recordedReply('stop', 448, 1) });
    expect(r.content).toEqual([]);
  });

  it('tool-result-followup: a tool call and its result sent back, then text', async () => {
    const req = request({
      messages: [
        user(PRICE),
        {
          role: 'assistant',
          content: [
            {
              type: 'tool_call',
              id: 'call_wire_1',
              name: 'get_price',
              rawArguments: '{"product":"Kindle Paperwhite","store":"Amazon"}',
              argumentsParsed: true,
              arguments: { product: 'Kindle Paperwhite', store: 'Amazon' },
            },
          ],
        },
        {
          role: 'tool_result',
          callId: 'call_wire_1',
          name: 'get_price',
          content: '{"status":"not_found"}',
          isError: false,
        },
      ],
      tools: [GET_PRICE],
      maxOutputTokens: 128,
    });
    const r = reply(await replayOne(fixture('tool-result-followup'), endpoint(), req));
    expect(r).toMatchObject({ stop: { kind: 'end_turn' }, ...recordedReply('stop', 543, 41) });
    expect(r.content).toEqual([
      {
        type: 'text',
        text: 'The price lookup returned "not_found" for the Kindle Paperwhite at Amazon, so I can\'t give you a price.',
      },
    ]);
  });

  it('cache-prefix-first and -second: no cached count reported, so the cache read is null', async () => {
    const first = fixture('cache-prefix-first');
    const second = fixture('cache-prefix-second');
    // The long, byte-stable system prompt is taken from the recording rather than retyped.
    const messages = recorded(first).messages as { content: string }[];
    const system = [{ text: messages[0]?.content ?? '' }];
    const ask = (word: string) =>
      request({
        system,
        messages: [user(`Reply with the single word: ${word}.`)],
        maxOutputTokens: 16,
        cachePrefix: true,
      });
    const [a, b] = (await replay([first, second], endpoint(), ask('ready'), ask('done'))).map(
      reply,
    );
    expect(a).toMatchObject({ stop: { kind: 'end_turn' }, ...recordedReply('stop', 3645, 4) });
    expect(a?.content).toEqual([{ type: 'text', text: 'ready' }]);
    expect(b).toMatchObject({ stop: { kind: 'end_turn' }, ...recordedReply('stop', 3644, 3) });
    expect(b?.content).toEqual([{ type: 'text', text: 'done' }]);
  });

  it('error-bad-credentials: a 401 is an auth failure, its code kept, the key nowhere', async () => {
    const result = await replayOne(fixture('error-bad-credentials'), endpoint(), request({}));
    expect(result).toEqual({
      ok: false,
      failure: {
        kind: 'auth',
        retryable: false,
        countsForBreaker: true,
        status: 401,
        providerErrorType: 'invalid_request_error',
        providerErrorCode: 'authentication_error',
        message: 'Invalid Anthropic API Key',
        requestId: null,
        retryAfterMs: null,
        usage: null,
      },
    });
    expect(JSON.stringify(result)).not.toContain(KEY.slice(0, 8));
  });

  it('error-unknown-model: a 404 is not_found', async () => {
    const ep = endpoint({}, 'agentic-dasher-no-such-model');
    const result = await replayOne(fixture('error-unknown-model'), ep, request({}));
    expect(result).toMatchObject({
      ok: false,
      failure: {
        kind: 'not_found',
        status: 404,
        providerErrorType: 'invalid_request_error',
        providerErrorCode: 'not_found_error',
        message: 'model: agentic-dasher-no-such-model',
      },
    });
  });

  it('error-rejected-request: the recorded 400 (served to a request the adapter can send) is a bad request', async () => {
    const f = fixture('error-rejected-request');
    const body: Body = {
      model: MODEL,
      messages: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: READY },
      ],
      max_completion_tokens: 64,
      stream: true,
      stream_options: { include_usage: true },
    };
    const result = await replayOne(expecting(f, body), endpoint(), request({}));
    expect(result).toMatchObject({
      ok: false,
      failure: {
        kind: 'bad_request',
        status: 400,
        providerErrorCode: 'invalid_request_error',
        message: 'messages: Input should be a valid list',
      },
    });
  });
});
