// The Chat Completions adapter's reply side (S§5.7) against scripted servers: the stream, tool
// calls assembled from indexed deltas, the three reasoning shapes and `<think>` stripping, the stop
// outcome, usage and provider cost, every failure, the deadline and the caller's AbortSignal, and
// the bounds on what is read. Every response here is synthetic: it is written from a server's
// documentation or the predecessor's notes, not recorded. The servers named in a test are the
// ones whose shape it imitates (OpenAI, OpenRouter, vLLM, Ollama, llama.cpp, LiteLLM, DeepSeek).
import { describe, expect, it } from 'vitest';
import {
  ChatCompletionsAdapter,
  type ChatCompletionsLimits,
} from '../../src/chat-completions/index.ts';
import {
  opaqueData,
  textOf,
  toolCallsOf,
  type Usage,
  type WireEndpoint,
  type WireFailure,
  type WireReply,
  type WireRequest,
  type WireResult,
} from '../../src/index.ts';
import {
  chunk,
  DONE,
  data,
  endpoint,
  KEY_TEXT,
  request,
  type ScriptedFetch,
  type Step,
  scripted,
  textStream,
  usageChunk,
} from './scripted.ts';

const NO_USAGE: Usage = {
  'gen_ai.usage.input_tokens': null,
  'gen_ai.usage.cache_read.input_tokens': null,
  'gen_ai.usage.cache_write.input_tokens': null,
  'gen_ai.usage.output_tokens': null,
  'gen_ai.usage.reasoning.output_tokens': null,
};

const usage = (input: number | null, output: number | null, more: Partial<Usage> = {}): Usage => ({
  ...NO_USAGE,
  'gen_ai.usage.input_tokens': input,
  'gen_ai.usage.output_tokens': output,
  ...more,
});

async function run(
  steps: Step | ScriptedFetch,
  options: {
    endpoint?: WireEndpoint;
    request?: Partial<WireRequest>;
    limits?: Partial<ChatCompletionsLimits>;
  } = {},
): Promise<WireResult> {
  const fetch = typeof steps === 'function' ? steps : scripted(steps);
  const adapter = new ChatCompletionsAdapter({ fetch, limits: options.limits });
  return adapter.call(options.endpoint ?? endpoint(), request(options.request));
}

function reply(result: WireResult): WireReply {
  if (!result.ok) throw new Error(`expected a reply, got ${JSON.stringify(result.failure)}`);
  return result.reply;
}

function failure(result: WireResult): WireFailure {
  if (result.ok) throw new Error(`expected a failure, got ${JSON.stringify(result.reply)}`);
  expect(JSON.stringify(result.failure)).not.toContain(KEY_TEXT.slice(3, 11));
  return result.failure;
}

const encoder = new TextEncoder();

describe('a streamed reply', () => {
  it('reads text, the stop outcome, usage, ids, finish reasons and timings (OpenAI shape)', async () => {
    const r = reply(
      await run({
        headers: { 'content-type': 'text/event-stream', 'x-request-id': 'req-abc' },
        body: textStream('Hello there.'),
      }),
    );
    expect(r.stop).toEqual({ kind: 'end_turn' });
    expect(r.content).toEqual([{ type: 'text', text: 'Hello there.' }]);
    expect(r.usage).toEqual(usage(20, 5));
    expect(r.providerCost).toBeNull();
    expect(r.responseId).toBe('chatcmpl-test-1');
    expect(r.responseModel).toBe('test-model');
    expect(r.finishReasons).toEqual(['stop']);
    expect(r.requestId).toBe('req-abc');
    expect(r.timing.durationMs).toBeGreaterThanOrEqual(0);
    expect(r.timing.firstTokenMs).not.toBeNull();
  });

  it('reads the same reply whatever the chunk boundaries, mid-line and mid-character', async () => {
    const whole = encoder.encode(
      [
        ': keep-alive\n\n',
        chunk({ role: 'assistant' }),
        chunk({ content: 'Prix : 12 € 🎉' }),
        ': ping\r\n\r\n',
        chunk({}, 'stop'),
        DONE,
      ].join(''),
    );
    for (const size of [1, 2, 3, 5, 7, 64]) {
      const pieces: Uint8Array[] = [];
      for (let i = 0; i < whole.length; i += size) pieces.push(whole.subarray(i, i + size));
      const r = reply(await run({ body: pieces }));
      expect(textOf(r.content)).toBe('Prix : 12 € 🎉');
      expect(r.stop).toEqual({ kind: 'end_turn' });
    }
  });

  it('reads CRLF line ends', async () => {
    const body = [chunk({ content: 'ok' }), chunk({}, 'stop'), DONE].map((s) =>
      s.replaceAll('\n', '\r\n'),
    );
    expect(textOf(reply(await run({ body })).content)).toBe('ok');
  });

  it('accepts a stream that ends after its finish reason without [DONE] (synthetic, llama.cpp-like)', async () => {
    const r = reply(await run({ body: [chunk({ content: 'ok' }), chunk({}, 'stop')] }));
    expect(r.stop).toEqual({ kind: 'end_turn' });
    expect(r.usage).toEqual(NO_USAGE);
  });

  it('ignores whatever follows [DONE]', async () => {
    const r = reply(
      await run({ body: [chunk({ content: 'ok' }, 'stop'), DONE, 'data: {not json\n\n'] }),
    );
    expect(textOf(r.content)).toBe('ok');
  });

  it('fails invalid_response when the stream ends with no [DONE] and no finish reason', async () => {
    const f = failure(await run({ body: [chunk({ content: 'Hel' }), chunk({ content: 'lo' })] }));
    expect(f.kind).toBe('invalid_response');
    expect(f.status).toBe(200);
    expect(f.message).toMatch(/finish reason/);
    expect(f.usage).toBeNull();
  });

  it('fails invalid_response when [DONE] comes with no finish reason', async () => {
    expect(failure(await run({ body: [chunk({ content: 'Hel' }), DONE] })).kind).toBe(
      'invalid_response',
    );
  });

  it('keeps the usage seen before a stream that was cut short', async () => {
    const body = [
      chunk({ content: 'Hel' }, null, { usage: { prompt_tokens: 9, completion_tokens: 1 } }),
    ];
    const f = failure(await run({ body }));
    expect(f.kind).toBe('invalid_response');
    expect(f.usage).toEqual(usage(9, 1));
  });

  it('fails on an error object sent as an SSE event after a 200, read by its code then type', async () => {
    const known = failure(
      await run({
        body: [
          chunk({ content: 'Hel' }),
          data({ error: { message: 'Upstream overloaded', type: 'server_error', code: null } }),
        ],
      }),
    );
    expect(known).toMatchObject({
      kind: 'server_error',
      status: 200,
      providerErrorType: 'server_error',
      message: 'Upstream overloaded',
    });
    // OpenRouter's mid-stream shape: a numeric code and a finish reason of `error`.
    const unknown = failure(
      await run({
        body: [
          data({
            error: { code: 502, message: 'Provider returned error' },
            choices: [{ index: 0, delta: {}, finish_reason: 'error' }],
          }),
        ],
      }),
    );
    expect(unknown).toMatchObject({
      kind: 'invalid_response',
      status: 200,
      providerErrorCode: '502',
    });
    // A named `event: error` (an Anthropic-shaped error relayed by a gateway).
    const named = failure(
      await run({
        body: [
          'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
        ],
      }),
    );
    expect(named).toMatchObject({ kind: 'overloaded', providerErrorType: 'overloaded_error' });
  });

  it('fails invalid_response on a bare [] or an unparseable event', async () => {
    expect(failure(await run({ body: ['data: []\n\n'] })).kind).toBe('invalid_response');
    expect(failure(await run({ body: ['data: {"choices":[\n\n'] })).kind).toBe('invalid_response');
    expect(failure(await run({ body: ['data: 42\n\n'] })).kind).toBe('invalid_response');
  });

  it('fails invalid_response on an empty 200 body', async () => {
    expect(failure(await run({ body: [] })).kind).toBe('invalid_response');
  });
});

describe('a reply that is not streamed', () => {
  const whole = (
    message: Record<string, unknown>,
    finish = 'stop',
    extra: Record<string, unknown> = {},
  ) =>
    JSON.stringify({
      id: 'chatcmpl-whole',
      object: 'chat.completion',
      model: 'test-model',
      choices: [{ index: 0, message, finish_reason: finish }],
      usage: { prompt_tokens: 12, completion_tokens: 3 },
      ...extra,
    });

  it('asks for a whole reply where usage does not stream, and reads it', async () => {
    const fetch = scripted({
      headers: { 'content-type': 'application/json' },
      body: [whole({ role: 'assistant', content: '<think>x</think>Done.' })],
    });
    const r = reply(await run(fetch, { endpoint: endpoint({ supportsUsageInStreaming: 'no' }) }));
    expect(fetch.seen[0]?.body).not.toHaveProperty('stream');
    expect(fetch.seen[0]?.body).not.toHaveProperty('stream_options');
    expect(fetch.seen[0]?.headers.accept).toBe('application/json');
    expect(textOf(r.content)).toBe('Done.');
    expect(r.usage).toEqual(usage(12, 3));
    expect(r.responseId).toBe('chatcmpl-whole');
    expect(r.timing.firstTokenMs).toBeNull();
  });

  it('reads a whole reply sent to a streamed request (a server that ignores `stream`)', async () => {
    const message = {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } }],
    };
    const r = reply(
      await run({
        headers: { 'content-type': 'application/json' },
        body: [whole(message, 'tool_calls')],
      }),
    );
    expect(r.stop).toEqual({ kind: 'tool_use' });
    expect(toolCallsOf(r.content)).toEqual([
      {
        type: 'tool_call',
        id: 'c1',
        name: 'f',
        rawArguments: '{"a":1}',
        argumentsParsed: true,
        arguments: { a: 1 },
      },
    ]);
  });

  it('fails invalid_response on a bare [] body, a body with no choice, and an error inside a 200', async () => {
    const json = { 'content-type': 'application/json' };
    expect(failure(await run({ headers: json, body: ['[]'] })).kind).toBe('invalid_response');
    expect(failure(await run({ headers: json, body: ['{"choices":[]}'] })).kind).toBe(
      'invalid_response',
    );
    const f = failure(
      await run({
        headers: json,
        body: ['{"error":{"type":"rate_limit_error","message":"slow down"}}'],
      }),
    );
    expect(f).toMatchObject({ kind: 'rate_limited', status: 200, message: 'slow down' });
  });
});

describe('tool calls', () => {
  const call = (index: number, fields: Record<string, unknown>) => ({
    tool_calls: [{ index, ...fields }],
  });

  it('assembles parallel calls from indexed, interleaved deltas with arguments split anywhere', async () => {
    const r = reply(
      await run({
        body: [
          chunk({ role: 'assistant', content: null }),
          chunk(
            call(0, {
              id: 'call_A',
              type: 'function',
              function: { name: 'get_price', arguments: '' },
            }),
          ),
          chunk(
            call(1, {
              id: 'call_B',
              type: 'function',
              function: { name: 'get_price', arguments: '{"st' },
            }),
          ),
          chunk(call(0, { function: { arguments: '{"store":' } })),
          chunk(call(1, { function: { arguments: 'ore": "B€"}' } })),
          chunk(call(0, { function: { arguments: ' "A"}' } })),
          chunk({}, 'tool_calls'),
          usageChunk({ prompt_tokens: 50, completion_tokens: 30 }),
          DONE,
        ],
      }),
    );
    expect(r.stop).toEqual({ kind: 'tool_use' });
    expect(r.content).toEqual([
      {
        type: 'tool_call',
        id: 'call_A',
        name: 'get_price',
        rawArguments: '{"store": "A"}',
        argumentsParsed: true,
        arguments: { store: 'A' },
      },
      {
        type: 'tool_call',
        id: 'call_B',
        name: 'get_price',
        rawArguments: '{"store": "B€"}',
        argumentsParsed: true,
        arguments: { store: 'B€' },
      },
    ]);
  });

  it('reads a call sent whole in one delta with no index (synthetic, Ollama-like), and text beside calls', async () => {
    const r = reply(
      await run({
        body: [
          chunk({ content: 'Checking both.' }),
          chunk({
            tool_calls: [
              { id: 'x1', function: { name: 'a', arguments: '{}' } },
              { id: 'x2', function: { name: 'b', arguments: '{"n":2}' } },
            ],
          }),
          chunk({}, 'tool_calls'),
          DONE,
        ],
      }),
    );
    expect(r.content.map((p) => p.type)).toEqual(['text', 'tool_call', 'tool_call']);
    expect(toolCallsOf(r.content).map((c) => [c.id, c.name, c.arguments])).toEqual([
      ['x1', 'a', {}],
      ['x2', 'b', { n: 2 }],
    ]);
  });

  it('gives a call that came without an id one of its own, distinct per call', async () => {
    const r = reply(
      await run({
        body: [
          chunk(call(0, { function: { name: 'a', arguments: '{}' } })),
          chunk(call(1, { function: { name: 'b', arguments: '{}' } })),
          chunk({}, 'tool_calls'),
          DONE,
        ],
      }),
    );
    const ids = toolCallsOf(r.content).map((c) => c.id);
    expect(ids).toHaveLength(2);
    for (const id of ids) expect(id).toMatch(/^call_[0-9a-f]{24}$/);
    expect(new Set(ids).size).toBe(2);
  });

  it('keeps a call whose arguments end as invalid JSON, unparsed, with its raw text', async () => {
    const r = reply(
      await run({
        body: [
          chunk(call(0, { id: 'c', function: { name: 'f', arguments: '{"a": 1,' } })),
          chunk({}, 'tool_calls'),
          DONE,
        ],
      }),
    );
    expect(toolCallsOf(r.content)).toEqual([
      {
        type: 'tool_call',
        id: 'c',
        name: 'f',
        rawArguments: '{"a": 1,',
        argumentsParsed: false,
        arguments: null,
      },
    ]);
  });

  it('reads calls under a `stop` finish as tool use (synthetic, vLLM- and Ollama-like)', async () => {
    const r = reply(
      await run({
        body: [
          chunk(call(0, { id: 'c', function: { name: 'f', arguments: '{}' } })),
          chunk({}, 'stop'),
          DONE,
        ],
      }),
    );
    expect(r.stop).toEqual({ kind: 'tool_use' });
    expect(r.finishReasons).toEqual(['stop']);
  });

  it('fails invalid_response on a tool_calls finish without a call, or a call without a name', async () => {
    expect(
      failure(await run({ body: [chunk({ content: 'x' }), chunk({}, 'tool_calls'), DONE] })).kind,
    ).toBe('invalid_response');
    const nameless = [
      chunk(call(0, { id: 'c', function: { arguments: '{}' } })),
      chunk({}, 'tool_calls'),
      DONE,
    ];
    expect(failure(await run({ body: nameless })).kind).toBe('invalid_response');
  });

  it('fails invalid_response past the bound on tool calls', async () => {
    const body = [0, 1, 2].map((i) =>
      chunk(call(i, { id: `c${i}`, function: { name: 'f', arguments: '{}' } })),
    );
    const f = failure(
      await run(
        { body: [...body, chunk({}, 'tool_calls'), DONE] },
        { limits: { maxToolCalls: 2 } },
      ),
    );
    expect(f.kind).toBe('invalid_response');
    expect(f.message).toMatch(/tool calls/);
  });
});

describe('reasoning', () => {
  const reasoningOf = (r: WireReply) =>
    r.content
      .filter((p) => p.type === 'opaque')
      .map((p) => (p.type === 'opaque' ? opaqueData(p) : null));

  it('reads `reasoning` (synthetic, vLLM-, Ollama- and OpenRouter-like) as an opaque part before the text', async () => {
    const r = reply(
      await run({
        body: [
          chunk({ reasoning: 'Think ' }),
          chunk({ reasoning: 'hard.' }),
          chunk({ content: 'Yes.' }),
          chunk({}, 'stop'),
          usageChunk({
            prompt_tokens: 10,
            completion_tokens: 40,
            completion_tokens_details: { reasoning_tokens: 37 },
          }),
          DONE,
        ],
      }),
    );
    expect(r.content.map((p) => p.type)).toEqual(['opaque', 'text']);
    expect(r.content[0]).toMatchObject({ wire: 'chat_completions', model: 'test-model' });
    expect(reasoningOf(r)).toEqual([{ field: 'reasoning', text: 'Think hard.' }]);
    expect(textOf(r.content)).toBe('Yes.');
    expect(r.usage).toEqual(usage(10, 40, { 'gen_ai.usage.reasoning.output_tokens': 37 }));
  });

  it('reads `reasoning_content` (synthetic, DeepSeek- and llama.cpp-like)', async () => {
    const r = reply(
      await run({
        body: [
          chunk({ reasoning_content: 'Hmm.', content: null }),
          chunk({ content: 'No.' }, 'stop'),
          DONE,
        ],
      }),
    );
    expect(reasoningOf(r)).toEqual([{ field: 'reasoning_content', text: 'Hmm.' }]);
    expect(textOf(r.content)).toBe('No.');
  });

  it('reads thinking blocks (synthetic, LiteLLM-like) and keeps them whole, signature included', async () => {
    const block = { type: 'thinking', thinking: 'Plan.', signature: 'c2lnbmF0dXJl' };
    const r = reply(
      await run({
        body: [
          chunk({ thinking_blocks: [block], reasoning_content: 'Plan.' }),
          chunk({ content: 'Done.' }, 'stop'),
          DONE,
        ],
      }),
    );
    expect(reasoningOf(r)).toEqual([
      { field: 'reasoning_content', text: 'Plan.' },
      { field: 'thinking_blocks', blocks: [block] },
    ]);
    expect(textOf(r.content)).toBe('Done.');
  });

  it('strips <think> blocks from the text, also a tag split across chunks', async () => {
    const r = reply(
      await run({
        body: [
          chunk({ content: '<th' }),
          chunk({ content: 'ink>step one</thi' }),
          chunk({ content: 'nk>\n\nAnswer: 4' }, 'stop'),
          DONE,
        ],
      }),
    );
    expect(textOf(r.content)).toBe('Answer: 4');
    expect(reasoningOf(r)).toEqual([{ field: 'think_tags', text: 'step one' }]);
  });

  it('takes everything after an unclosed <think> as reasoning', async () => {
    const r = reply(
      await run({ body: [chunk({ content: '<think>still going' }, 'length'), DONE] }),
    );
    expect(r.stop).toEqual({ kind: 'truncated', limit: 'max_output_tokens' });
    expect(r.content.map((p) => p.type)).toEqual(['opaque']);
    expect(reasoningOf(r)).toEqual([{ field: 'think_tags', text: 'still going' }]);
  });

  it('leaves text with no think tag as it is', async () => {
    const r = reply(await run({ body: [chunk({ content: '  a <b> c  ' }, 'stop'), DONE] }));
    expect(r.content).toEqual([{ type: 'text', text: '  a <b> c  ' }]);
  });
});

describe('the stop outcome', () => {
  it('maps length to a typed truncation and keeps the partial text', async () => {
    const r = reply(await run({ body: textStream('1 2 3', 'length') }));
    expect(r.stop).toEqual({ kind: 'truncated', limit: 'max_output_tokens' });
    expect(textOf(r.content)).toBe('1 2 3');
    expect(r.finishReasons).toEqual(['length']);
  });

  it('maps content_filter to a refusal with that category, never a failure', async () => {
    const r = reply(await run({ body: textStream('', 'content_filter') }));
    expect(r.stop).toEqual({ kind: 'refusal', category: 'content_filter', explanation: null });
  });

  it("reads the wire's refusal text as a refusal with its explanation (OpenAI structured outputs)", async () => {
    const r = reply(
      await run({
        body: [
          chunk({ refusal: "I can't " }),
          chunk({ refusal: 'help.' }),
          chunk({}, 'stop'),
          DONE,
        ],
      }),
    );
    expect(r.stop).toEqual({ kind: 'refusal', category: null, explanation: "I can't help." });
  });

  it('fails invalid_response on a finish reason it does not know', async () => {
    expect(failure(await run({ body: textStream('x', 'mystery') })).kind).toBe('invalid_response');
  });

  it('returns an empty reply as it is: an accepted tool_choice none may give one', async () => {
    const r = reply(await run({ body: [chunk({ role: 'assistant' }), chunk({}, 'stop'), DONE] }));
    expect(r.stop).toEqual({ kind: 'end_turn' });
    expect(r.content).toEqual([]);
  });
});

describe('usage and cost', () => {
  it('normalises cached and reasoning counts; the input already holds the cached tokens', async () => {
    const r = reply(
      await run({
        body: textStream('ok', 'stop', {
          prompt_tokens: 2000,
          completion_tokens: 50,
          prompt_tokens_details: { cached_tokens: 1536, cache_write_tokens: 100 },
          completion_tokens_details: { reasoning_tokens: 20 },
        }),
      }),
    );
    expect(r.usage).toEqual({
      'gen_ai.usage.input_tokens': 2000,
      'gen_ai.usage.cache_read.input_tokens': 1536,
      'gen_ai.usage.cache_write.input_tokens': 100,
      'gen_ai.usage.output_tokens': 50,
      'gen_ai.usage.reasoning.output_tokens': 20,
    });
  });

  it('reports absent or unreadable counts as null, never zero', async () => {
    const r = reply(await run({ body: [chunk({ content: 'ok' }, 'stop'), DONE] }));
    expect(r.usage).toEqual(NO_USAGE);
    const odd = reply(
      await run({
        body: textStream('ok', 'stop', {
          prompt_tokens: -1,
          completion_tokens: 2.5,
          prompt_tokens_details: null,
        }),
      }),
    );
    expect(odd.usage).toEqual(NO_USAGE);
  });

  it("keeps OpenRouter's usage.cost as the body's own decimal text, past a double's digits", async () => {
    // Written as text: a JavaScript number cannot hold this figure, which is the point.
    const usageText =
      '{"prompt_tokens":10,"completion_tokens":2,"cost":0.000123400000000000001,' +
      '"cost_details":{"upstream_inference_cost":null}}';
    const body = [
      chunk({ content: 'ok' }, 'stop'),
      `data: {"id":"chatcmpl-test-1","choices":[],"usage":${usageText}}\n\n`,
      DONE,
    ];
    const r = reply(await run({ body }));
    expect(r.providerCost).toBe('0.000123400000000000001');
    expect(r.usage).toEqual(usage(10, 2));
  });

  it("takes LiteLLM's response-cost header, and the body's figure over it", async () => {
    const headers = { 'content-type': 'text/event-stream', 'x-litellm-response-cost': '4.2e-05' };
    expect(reply(await run({ headers, body: textStream('ok') })).providerCost).toBe('4.2e-05');
    const both = textStream('ok', 'stop', { prompt_tokens: 1, completion_tokens: 1, cost: 0.5 });
    expect(reply(await run({ headers, body: both })).providerCost).toBe('0.5');
  });

  it('drops a cost that is not a non-negative decimal', async () => {
    const headers = { 'content-type': 'text/event-stream', 'x-litellm-response-cost': 'n/a' };
    expect(reply(await run({ headers, body: textStream('ok') })).providerCost).toBeNull();
    const negative = textStream('ok', 'stop', { prompt_tokens: 1, completion_tokens: 1, cost: -1 });
    expect(reply(await run({ body: negative })).providerCost).toBeNull();
  });
});

describe('failures', () => {
  const errorBody = (type: string, message: string, code: string | number | null = null) =>
    JSON.stringify({ error: { message, type, param: null, code } });
  const answer = (status: number, body: string, headers: Record<string, string> = {}): Step => ({
    status,
    headers: { 'content-type': 'application/json', 'x-request-id': 'req-err', ...headers },
    body: [body],
  });

  it('types each error status, with the body and the request id', async () => {
    const cases: [number, string, string][] = [
      [400, 'invalid_request_error', 'bad_request'],
      [401, 'invalid_request_error', 'auth'],
      [403, 'permission_error', 'auth'],
      [404, 'invalid_request_error', 'not_found'],
      [408, 'timeout', 'server_error'],
      [429, 'rate_limit_exceeded', 'rate_limited'],
      [500, 'server_error', 'server_error'],
      [502, 'bad_gateway', 'server_error'],
      [503, 'overloaded', 'overloaded'],
    ];
    for (const [status, type, kind] of cases) {
      const f = failure(
        await run(answer(status, errorBody(type, `status ${status}`, 'some_code'))),
      );
      expect(f).toMatchObject({
        kind,
        status,
        providerErrorType: type,
        providerErrorCode: 'some_code',
        message: `status ${status}`,
        requestId: 'req-err',
        retryAfterMs: null,
        usage: null,
      });
    }
  });

  it("honours a 429's retry-after, in seconds or milliseconds", async () => {
    const body = errorBody('rate_limit_exceeded', 'slow down');
    expect(failure(await run(answer(429, body, { 'retry-after': '7' }))).retryAfterMs).toBe(7000);
    expect(
      failure(await run(answer(429, body, { 'retry-after-ms': '1500', 'retry-after': '2' })))
        .retryAfterMs,
    ).toBe(1500);
    expect(failure(await run(answer(429, body))).retryAfterMs).toBeNull();
  });

  it('makes a 429 whose body names exhausted quota an auth failure', async () => {
    const f = failure(
      await run(
        answer(
          429,
          errorBody('insufficient_quota', 'You exceeded your quota', 'insufficient_quota'),
        ),
      ),
    );
    expect(f).toMatchObject({
      kind: 'auth',
      status: 429,
      retryable: false,
      countsForBreaker: true,
    });
  });

  it('reads a bare-string error (synthetic, Ollama-like) and a body that is not JSON', async () => {
    const ollama = failure(await run(answer(404, '{"error":"model \\"llama9\\" not found"}')));
    expect(ollama).toMatchObject({
      kind: 'not_found',
      message: 'model "llama9" not found',
      providerErrorType: null,
    });
    const html = failure(
      await run({
        status: 502,
        headers: { 'content-type': 'text/html' },
        body: ['<html>Bad gateway</html>'],
      }),
    );
    expect(html).toMatchObject({ kind: 'server_error', message: '<html>Bad gateway</html>' });
  });

  it('scrubs the key from an echoed error and caps a long body', async () => {
    const echo = failure(
      await run(
        answer(401, errorBody('invalid_request_error', `Incorrect API key provided: ${KEY_TEXT}`)),
      ),
    );
    expect(echo.message).toBe('Incorrect API key provided: [REDACTED]');
    const long = failure(
      await run(answer(400, errorBody('invalid_request_error', 'x'.repeat(50_000)))),
    );
    expect(long.message?.length).toBeLessThanOrEqual(2000);
    const raw = failure(
      await run({
        status: 500,
        headers: { 'content-type': 'text/plain' },
        body: ['y'.repeat(200_000)],
      }),
    );
    expect(raw.message?.length).toBeLessThanOrEqual(2000);
  });

  it('does not follow a redirect, so the key goes nowhere but the configured origin', async () => {
    const fetch = scripted({
      status: 307,
      headers: { location: 'https://elsewhere.example/v1/chat/completions' },
      body: [],
    });
    const f = failure(await run(fetch));
    expect(fetch.seen).toHaveLength(1);
    expect(fetch.seen[0]?.redirect).toBe('manual');
    expect(f).toMatchObject({ kind: 'not_found', status: 307 });
    expect(f.message).toMatch(/redirect/);
  });

  it('types a refused connection as a network failure, scrubbed of the key', async () => {
    const err = new TypeError('fetch failed', {
      cause: Object.assign(new Error(`connect ECONNREFUSED ${KEY_TEXT}`), { code: 'ECONNREFUSED' }),
    });
    const f = failure(await run({ reject: err }));
    expect(f).toMatchObject({ kind: 'network', status: null, retryable: true });
    expect(f.message).toMatch(/ECONNREFUSED/);
  });

  it('times out at the deadline while waiting for headers, and while reading the stream', async () => {
    const started = Date.now();
    const silent = failure(
      await run({ silent: true }, { request: { deadlineAt: Date.now() + 60 } }),
    );
    expect(silent).toMatchObject({ kind: 'timeout', status: null, usage: null });
    const usageFirst = chunk({ content: 'Hel' }, null, {
      usage: { prompt_tokens: 9, completion_tokens: 1 },
    });
    const stalled = failure(
      await run({ body: [usageFirst], hang: true }, { request: { deadlineAt: Date.now() + 60 } }),
    );
    expect(stalled).toMatchObject({ kind: 'timeout', usage: usage(9, 1) });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("stops at the caller's AbortSignal during the stream", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    const f = failure(
      await run(
        { body: [chunk({ content: 'Hel' }), 5000, chunk({}, 'stop'), DONE] },
        { request: { signal: controller.signal } },
      ),
    );
    expect(f).toMatchObject({ kind: 'aborted', retryable: false, countsForBreaker: false });
  });

  it("stops at the caller's AbortSignal while waiting for headers", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    const f = failure(await run({ silent: true }, { request: { signal: controller.signal } }));
    expect(f.kind).toBe('aborted');
  });

  it('bounds a line and the whole body', async () => {
    const longLine = failure(
      await run(
        { body: [chunk({ content: 'x'.repeat(5000) }, 'stop'), DONE] },
        { limits: { maxLineChars: 1000 } },
      ),
    );
    expect(longLine).toMatchObject({ kind: 'invalid_response' });
    expect(longLine.message).toMatch(/line/);
    const many = Array.from({ length: 100 }, () => chunk({ content: 'abcdefghij' }));
    const big = failure(
      await run({ body: [...many, chunk({}, 'stop'), DONE] }, { limits: { maxBodyBytes: 4000 } }),
    );
    expect(big.message).toMatch(/body/);
  });

  it('never rejects, even when fetch throws something that is not an Error', async () => {
    const fetch = Object.assign(
      async () => {
        throw 'weird';
      },
      { seen: [] },
    ) as unknown as ScriptedFetch;
    expect((await run(fetch)).ok).toBe(false);
  });
});
