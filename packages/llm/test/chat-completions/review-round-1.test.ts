// PR 68 review round 1: one block per finding, each reproducing what the reviewer found and
// pinning the rule decided for it. Every response here is synthetic, not recorded.
import type { ThinkingFormat } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import {
  ChatCompletionsAdapter,
  chatCompletionsBaseUrlProblem,
} from '../../src/chat-completions/index.ts';
import {
  EndpointKey,
  opaqueData,
  textOf,
  toolCallsOf,
  type WireEndpoint,
  type WireFailure,
  type WireReply,
  type WireRequest,
  type WireResult,
} from '../../src/index.ts';
import { cpuClock } from '../thread-cpu.ts';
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

const KEY_PIECE = KEY_TEXT.slice(3, 11);

async function run(
  step: Step | ScriptedFetch,
  options: { endpoint?: WireEndpoint; request?: Partial<WireRequest> } = {},
): Promise<WireResult> {
  const fetch = typeof step === 'function' ? step : scripted(step);
  return new ChatCompletionsAdapter({ fetch }).call(
    options.endpoint ?? endpoint(),
    request(options.request),
  );
}

function reply(result: WireResult): WireReply {
  if (!result.ok) throw new Error(`expected a reply, got ${JSON.stringify(result.failure)}`);
  expect(JSON.stringify(result.reply)).not.toContain(KEY_PIECE);
  return result.reply;
}

function failure(result: WireResult): WireFailure {
  if (result.ok) throw new Error(`expected a failure, got ${JSON.stringify(result.reply)}`);
  expect(JSON.stringify(result.failure)).not.toContain(KEY_PIECE);
  return result.failure;
}

const thoughts = (r: WireReply) =>
  r.content.flatMap((p) => (p.type === 'opaque' ? [opaqueData(p)] : []));

describe('1. <think>: only a leading block is reasoning, and only where the flag allows', () => {
  const read = async (pieces: string[], thinkingFormat: ThinkingFormat = 'unknown') =>
    reply(
      await run(
        { body: [...pieces.map((content) => chunk({ content })), chunk({}, 'stop'), DONE] },
        { endpoint: endpoint({ thinkingFormat }) },
      ),
    );

  it('keeps a reply that mentions <think> after its start', async () => {
    const text = 'DeepSeek wraps reasoning in a <think> tag. The answer is 42.';
    const r = await read([text]);
    expect(r.content).toEqual([{ type: 'text', text }]);
  });

  it('keeps a fenced code block with think tags in it', async () => {
    const text = 'Here:\n```xml\n<think>plan</think>\n<answer>x</answer>\n```';
    expect((await read([text])).content).toEqual([{ type: 'text', text }]);
  });

  it('strips a leading block whatever its ASCII case, and returns it as reasoning', async () => {
    const r = await read(['<THINK>secret</Think>Answer']);
    expect(textOf(r.content)).toBe('Answer');
    expect(thoughts(r)).toEqual([{ field: 'think_tags', text: 'secret' }]);
  });

  it('allows leading whitespace before the block, and keeps the text after it untouched', async () => {
    const r = await read(['  \n<think>a</think>\n\nHello <think>x</think>\n\nworld']);
    expect(textOf(r.content)).toBe('Hello <think>x</think>\n\nworld');
    expect(thoughts(r)).toEqual([{ field: 'think_tags', text: 'a' }]);
  });

  it('takes a second block right after the first as reasoning too', async () => {
    const r = await read(['<think>a</think>\n<think>b</think>Answer']);
    expect(textOf(r.content)).toBe('Answer');
    expect(thoughts(r)).toEqual([{ field: 'think_tags', text: 'a\n\nb' }]);
  });

  it('ends the block at the first close tag, so a nested one is text', async () => {
    const r = await read(['<think>a<think>b</think>c</think>d']);
    expect(textOf(r.content)).toBe('c</think>d');
    expect(thoughts(r)).toEqual([{ field: 'think_tags', text: 'a<think>b' }]);
  });

  it('takes many leading blocks in time in proportion to the text', async () => {
    const count = 20_000;
    const text = '<Think>A</THINK> '.repeat(count);
    const spent = cpuClock();
    const r = await read([`${text}Answer`]);
    expect(spent()).toBeLessThan(1_000);
    expect(textOf(r.content)).toBe('Answer');
    expect(thoughts(r)).toEqual([
      { field: 'think_tags', text: Array.from({ length: count }, () => 'A').join('\n\n') },
    ]);
  });

  it('makes the whole text reasoning when a leading block never closes', async () => {
    const r = await read(['\n<think>still going']);
    expect(r.content.map((p) => p.type)).toEqual(['opaque']);
    expect(thoughts(r)).toEqual([{ field: 'think_tags', text: 'still going' }]);
  });

  it('decides "leading" across chunks: whitespace alone, then a tag split anywhere', async () => {
    const r = await read(['\n', ' <thi', 'nK>x</thi', 'NK>', '\n', 'ok']);
    expect(textOf(r.content)).toBe('ok');
    expect(thoughts(r)).toEqual([{ field: 'think_tags', text: 'x' }]);
  });

  it('strips under think_tags and unknown, and leaves the text exactly as sent otherwise', async () => {
    const sent = '<think>a</think>b';
    expect(textOf((await read([sent], 'think_tags')).content)).toBe('b');
    expect(textOf((await read([sent], 'unknown')).content)).toBe('b');
    for (const format of ['none', 'reasoning', 'reasoning_content', 'thinking_blocks'] as const) {
      const r = await read([sent], format);
      expect(r.content).toEqual([{ type: 'text', text: sent }]);
    }
  });
});

describe('2. a zero cost in the LiteLLM header is not reported; in the body it is', () => {
  it('reads 0, 0.0, 0e0 and 0.000 in the header as no cost', async () => {
    for (const cost of ['0', '0.0', '0e0', '0.000', ' 0 ']) {
      const headers = { 'content-type': 'text/event-stream', 'x-litellm-response-cost': cost };
      expect(reply(await run({ headers, body: textStream('hi') })).providerCost).toBeNull();
    }
  });

  it("keeps a zero in the body's usage.cost as a reported zero", async () => {
    const body = [
      chunk({ content: 'hi' }, 'stop'),
      usageChunk({ prompt_tokens: 1, completion_tokens: 1, cost: 0 }),
      DONE,
    ];
    expect(reply(await run({ body })).providerCost).toBe('0');
  });
});

describe('3. provider strings on a reply are scrubbed of the key and capped', () => {
  it('scrubs the request id, the response id and the model', async () => {
    const r = reply(
      await run({
        headers: { 'content-type': 'text/event-stream', 'x-request-id': `echo-${KEY_TEXT}` },
        body: [
          chunk({ content: 'hi' }, 'stop', { id: `id-${KEY_TEXT}`, model: `m-${KEY_TEXT}` }),
          DONE,
        ],
      }),
    );
    expect(r.requestId).toBe('echo-[REDACTED]');
    expect(r.responseId).toBe('id-[REDACTED]');
    expect(r.responseModel).toBe('m-[REDACTED]');
  });

  it('caps each at 200 characters', async () => {
    const long = 'y'.repeat(5000);
    const r = reply(
      await run({
        headers: { 'content-type': 'text/event-stream', 'x-request-id': long },
        body: [chunk({ content: 'hi' }, 'stop', { id: long, model: long }), DONE],
      }),
    );
    expect([r.requestId, r.responseId, r.responseModel].map((s) => s?.length)).toEqual([
      200, 200, 200,
    ]);
  });

  it('keeps the key out of tool-call ids and finish reasons', async () => {
    // Round 2 ruled that a tool-call id is never altered: one holding the key fails the reply
    // (review-round-2.test.ts, item 4) rather than coming back scrubbed.
    const keyed = failure(
      await run({
        body: [
          chunk({ tool_calls: [{ index: 0, id: `call-${KEY_TEXT}`, function: { name: 'f' } }] }),
          chunk({}, 'tool_calls'),
          DONE,
        ],
      }),
    );
    expect(keyed.kind).toBe('invalid_response');
    const odd = failure(
      await run({ body: [chunk({}, `odd-${KEY_TEXT}-${'z'.repeat(500)}`), DONE] }),
    );
    expect(odd.kind).toBe('invalid_response');
  });
});

describe('4. a failure after the headers keeps the request id', () => {
  const headers = { 'content-type': 'text/event-stream', 'x-request-id': 'req-123' };

  it('on a timeout mid-stream', async () => {
    const f = failure(
      await run(
        { headers, body: [chunk({ content: 'hi' })], hang: true },
        { request: { deadlineAt: Date.now() + 80 } },
      ),
    );
    expect(f).toMatchObject({ kind: 'timeout', requestId: 'req-123' });
  });

  it('on an abort mid-stream', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 40);
    const f = failure(
      await run(
        { headers, body: [chunk({ content: 'hi' })], hang: true },
        { request: { signal: controller.signal } },
      ),
    );
    expect(f).toMatchObject({ kind: 'aborted', requestId: 'req-123' });
  });

  it('on a timeout while reading an error body', async () => {
    const f = failure(
      await run(
        {
          status: 500,
          headers: { 'content-type': 'application/json', 'x-request-id': 'req-789' },
          body: ['{"error":'],
          hang: true,
        },
        { request: { deadlineAt: Date.now() + 80 } },
      ),
    );
    expect(f).toMatchObject({ kind: 'timeout', status: 500, requestId: 'req-789' });
  });
});

describe('5. tool calls are never merged into one', () => {
  const calls = async (body: string[]) =>
    toolCallsOf(reply(await run({ body: [...body, chunk({}, 'tool_calls'), DONE] })).content);

  it('starts a new call when a new id arrives at an open index', async () => {
    const got = await calls([
      chunk({ tool_calls: [{ index: 0, id: 'a', function: { name: 'f', arguments: '{}' } }] }),
      chunk({ tool_calls: [{ index: 0, id: 'b', function: { name: 'g', arguments: '{"n":1}' } }] }),
    ]);
    expect(got.map((c) => [c.id, c.name, c.rawArguments])).toEqual([
      ['a', 'f', '{}'],
      ['b', 'g', '{"n":1}'],
    ]);
  });

  it('still joins fragments at one index that repeat the same id', async () => {
    const got = await calls([
      chunk({ tool_calls: [{ index: 0, id: 'a', function: { name: 'f', arguments: '{"x"' } }] }),
      chunk({ tool_calls: [{ index: 0, id: 'a', function: { arguments: ':1}' } }] }),
    ]);
    expect(got.map((c) => [c.id, c.name, c.rawArguments])).toEqual([['a', 'f', '{"x":1}']]);
  });

  it('fails invalid_response on two whole calls with the same id and no index', async () => {
    const body = [
      chunk({
        tool_calls: [
          { id: 'x', function: { name: 'f', arguments: { a: 1 } } },
          { id: 'x', function: { name: 'g', arguments: { b: 2 } } },
        ],
      }),
      chunk({}, 'tool_calls'),
      DONE,
    ];
    const f = failure(await run({ body }));
    expect(f.kind).toBe('invalid_response');
    expect(f.message).toMatch(/same id/);
  });

  it('appends a nameless delta with no index to the open call of its id', async () => {
    const got = await calls([
      chunk({ tool_calls: [{ id: 'x', function: { name: 'f', arguments: '{"a"' } }] }),
      chunk({ tool_calls: [{ id: 'x', function: { arguments: ':1}' } }] }),
    ]);
    expect(got.map((c) => [c.id, c.name, c.rawArguments])).toEqual([['x', 'f', '{"a":1}']]);
  });

  it('joins a name sent in pieces, and ignores a piece that repeats the name so far', async () => {
    const pieces = await calls([
      chunk({ tool_calls: [{ index: 0, id: 'c', function: { name: 'get_', arguments: '' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { name: 'price', arguments: '{}' } }] }),
    ]);
    expect(pieces.map((c) => c.name)).toEqual(['get_price']);
    const repeated = await calls([
      chunk({ tool_calls: [{ index: 0, id: 'c', function: { name: 'f', arguments: '{"a"' } }] }),
      chunk({ tool_calls: [{ index: 0, id: 'c', function: { name: 'f', arguments: ':1}' } }] }),
    ]);
    expect(repeated.map((c) => [c.name, c.rawArguments])).toEqual([['f', '{"a":1}']]);
  });
});

describe('6 and 7. provider strings in a failure are capped, whole characters only', () => {
  const errorStep = (body: unknown): Step => ({
    status: 400,
    headers: { 'content-type': 'application/json' },
    body: [JSON.stringify(body)],
  });

  it('caps the error type, the error code and a body request id at 200 characters', async () => {
    // Three 20,000-character strings: inside the 64 KiB read of an error body.
    const big = 'x'.repeat(20_000);
    const f = failure(
      await run(errorStep({ error: { message: 'm', type: big, code: big }, request_id: big })),
    );
    expect([f.providerErrorType, f.providerErrorCode, f.requestId].map((s) => s?.length)).toEqual([
      200, 200, 200,
    ]);
  });

  it('never cuts a character in two, and leaves no lone surrogate', async () => {
    const f = failure(
      await run(errorStep({ error: { message: `${'a'.repeat(999)}😀tail`, type: 't' } })),
    );
    expect(f.message?.isWellFormed()).toBe(true);
    expect(f.message?.length).toBeLessThanOrEqual(1000);
    const lone = failure(
      await run({
        status: 400,
        headers: { 'content-type': 'application/json' },
        body: ['{"error":{"message":"bad \\ud800 text","type":"t\\udc00"}}'],
      }),
    );
    expect(lone.message?.isWellFormed()).toBe(true);
    expect(lone.providerErrorType?.isWellFormed()).toBe(true);
  });

  it('still scrubs a key that straddles the cap', async () => {
    const f = failure(
      await run(errorStep({ error: { message: `${'a'.repeat(995)}${KEY_TEXT}`, type: 't' } })),
    );
    expect(f.message?.startsWith('a'.repeat(995))).toBe(true);
  });
});

describe('8. a key a header cannot carry fails auth before anything is sent', () => {
  for (const [name, text] of [
    ['a newline', 'sk-test-abcd\nefghijklmnop'],
    ['a leading space', ' sk-test-abcdefghijklmnop'],
    ['a trailing space', 'sk-test-abcdefghijklmnop '],
    ['a non-ASCII letter', 'sk-test-abcdéfghijklmnop'],
    ['a control character', 'sk-test-abcd\u0007efghijklmnop'],
  ] as const) {
    it(`a key with ${name}`, async () => {
      const fetch = scripted({ body: textStream('hi') });
      const result = await run(fetch, { endpoint: endpoint({}, { key: new EndpointKey(text) }) });
      expect(fetch.seen).toHaveLength(0);
      expect(result).toMatchObject({
        ok: false,
        failure: {
          kind: 'auth',
          retryable: false,
          message: 'the endpoint key holds characters a header cannot carry',
        },
      });
      expect(JSON.stringify(result)).not.toContain('abcd');
    });
  }

  it('still sends a request with no key at all', async () => {
    const fetch = scripted({ body: textStream('hi') });
    expect((await run(fetch, { endpoint: endpoint({}, { key: null }) })).ok).toBe(true);
    expect(fetch.seen).toHaveLength(1);
  });
});

describe('10. base URLs', () => {
  it('refuses a base URL with an empty query or fragment', () => {
    for (const baseUrl of [
      'http://host/v1#',
      'http://host/v1?',
      'http://host/v1?x',
      'http://host/#a',
    ]) {
      expect(chatCompletionsBaseUrlProblem(baseUrl)).not.toBeNull();
    }
  });

  it('refuses anthropic.com and every host under it, with the pointer to the Messages wire', async () => {
    for (const baseUrl of [
      'https://anthropic.com/v1',
      'https://eu.api.anthropic.com/v1',
      'https://API.ANTHROPIC.COM./v1',
      'https://api.anthropic.co%6d/v1',
    ]) {
      expect(chatCompletionsBaseUrlProblem(baseUrl)).toMatch(/Anthropic Messages wire/);
      const fetch = scripted({ body: textStream('hi') });
      expect(failure(await run(fetch, { endpoint: endpoint({}, { baseUrl }) })).kind).toBe(
        'not_found',
      );
      expect(fetch.seen).toHaveLength(0);
    }
    for (const baseUrl of ['https://notanthropic.com/v1', 'https://anthropic.com.example.net/v1']) {
      expect(chatCompletionsBaseUrlProblem(baseUrl)).toBeNull();
    }
  });
});

describe('11. stream shapes', () => {
  it('reads only usage from chunks after the finish reason', async () => {
    const r = reply(
      await run({
        body: [
          chunk({ content: 'a' }, 'stop'),
          chunk(
            { content: 'EXTRA', tool_calls: [{ index: 0, id: 'c', function: { name: 'f' } }] },
            'length',
          ),
          usageChunk({ prompt_tokens: 3, completion_tokens: 1 }),
          DONE,
        ],
      }),
    );
    expect(r.content).toEqual([{ type: 'text', text: 'a' }]);
    expect(r.stop).toEqual({ kind: 'end_turn' });
    expect(r.finishReasons).toEqual(['stop']);
    expect(r.usage['gen_ai.usage.input_tokens']).toBe(3);
  });

  it('ignores a choice whose index is not 0', async () => {
    const r = reply(
      await run({
        body: [
          data({
            choices: [
              { index: 1, delta: { content: 'B' } },
              { index: 0, delta: { content: 'A' } },
            ],
          }),
          data({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
          DONE,
        ],
      }),
    );
    expect(textOf(r.content)).toBe('A');
  });

  it('makes refusal text the refusal outcome whatever the finish reason', async () => {
    for (const finish of ['length', 'tool_calls', 'stop']) {
      const r = reply(await run({ body: [chunk({ refusal: 'I cannot' }, finish), DONE] }));
      expect(r.stop).toEqual({ kind: 'refusal', category: null, explanation: 'I cannot' });
    }
    const filtered = reply(
      await run({ body: [chunk({ refusal: 'No.' }, 'content_filter'), DONE] }),
    );
    expect(filtered.stop).toEqual({
      kind: 'refusal',
      category: 'content_filter',
      explanation: 'No.',
    });
  });

  it('reads content sent as an array of parts, text parts only, in order', async () => {
    const r = reply(
      await run({
        body: [
          chunk({
            content: [
              { type: 'text', text: 'Hel' },
              { type: 'image_url', image_url: {} },
            ],
          }),
          chunk({ content: [{ type: 'text', text: 'lo' }] }, 'stop'),
          DONE,
        ],
      }),
    );
    expect(r.content).toEqual([{ type: 'text', text: 'Hello' }]);
  });

  it('fails a legacy function_call finish, even with a call in the reply', async () => {
    const f = failure(
      await run({
        body: [
          chunk({ tool_calls: [{ index: 0, id: 'c', function: { name: 'f', arguments: '{}' } }] }),
          chunk({}, 'function_call'),
          DONE,
        ],
      }),
    );
    expect(f.kind).toBe('invalid_response');
    expect(f.message).toMatch(/legacy function calling/);
  });
});

describe('found while fixing', () => {
  it('keeps the counts of an earlier usage that a later, emptier usage leaves out', async () => {
    const r = reply(
      await run({
        body: [
          chunk({ content: 'a' }, 'stop', { usage: { prompt_tokens: 5, completion_tokens: 2 } }),
          'data: {"choices":[],"usage":{}}\n\n',
          DONE,
        ],
      }),
    );
    expect(r.usage['gen_ai.usage.input_tokens']).toBe(5);
    expect(r.usage['gen_ai.usage.output_tokens']).toBe(2);
  });

  it('reads an `event: error` whose data is plain text as the provider error it is', async () => {
    const f = failure(await run({ body: [`event: error\ndata: upstream failed ${KEY_TEXT}\n\n`] }));
    expect(f).toMatchObject({ kind: 'invalid_response', status: 200 });
    expect(f.message).toBe('upstream failed [REDACTED]');
  });

  it('fails invalid_response on two calls at different indexes with the same id', async () => {
    const body = [
      chunk({ tool_calls: [{ index: 0, id: 'dup', function: { name: 'f', arguments: '{}' } }] }),
      chunk({ tool_calls: [{ index: 1, id: 'dup', function: { name: 'g', arguments: '{}' } }] }),
      chunk({}, 'tool_calls'),
      DONE,
    ];
    const f = failure(await run({ body }));
    expect(f.kind).toBe('invalid_response');
    expect(f.message).toMatch(/same id/);
  });
});
