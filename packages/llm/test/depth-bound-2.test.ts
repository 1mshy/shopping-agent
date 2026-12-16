// P2-H3: the lows of PR 84's review. (1) `textDepthWithin` on wide but shallow values; (2) no raw
// wire value of unknown type is stringified into a Messages problem message; (3) a Chat
// Completions body or event deeper than BODY_MAX_DEPTH is refused before the cost reviver runs.
import { describe, expect, it } from 'vitest';
import { ChatCompletionsAdapter } from '../src/chat-completions/index.ts';
import { BODY_MAX_DEPTH } from '../src/chat-completions/reply.ts';
import {
  EndpointKey,
  MessagesAdapter,
  MODEL_VALUE_MAX_DEPTH,
  toolCall,
  toolCallsOf,
  type WireEndpoint,
  type WireRequest,
  type WireResult,
} from '../src/index.ts';
import { textDepthWithin } from '../src/seam/depth.ts';
import * as A from './anthropic/scripted.ts';
import * as C from './chat-completions/scripted.ts';

const BOUND = MODEL_VALUE_MAX_DEPTH;
const objects = (n: number) => `${'{"a":'.repeat(n - 1)}{}${'}'.repeat(n - 1)}`;
function failureOf(result: WireResult) {
  if (result.ok) throw new Error('expected a failure, got a reply');
  return result.failure;
}
function replyOf(result: WireResult) {
  if (!result.ok) throw new Error(`expected a reply, got ${JSON.stringify(result.failure)}`);
  return result.reply;
}

describe('1: textDepthWithin on wide, shallow values', () => {
  const items = `{"items":[${Array.from({ length: 100 }, (_, i) => `{"n":"${i}"}`).join(',')}]}`;
  const siblings = `{"a":[${Array.from({ length: 100 }, () => '[]').join(',')}]}`;
  // A string closed right before a bracket, 70 times in a row: `["a"]` and `{"a":"b"}`.
  const afterStrings = `{"x":[${Array.from({ length: 70 }, (_, i) => (i % 2 ? '["a"]' : '{"a":"b"}')).join(',')}]}`;
  // Strings ending right before a closing bracket, nested: `[["a"],["a"],…]` 70 wide inside depth 3.
  const closers = `{"x":[${Array.from({ length: 70 }, () => '["a"]').join('')}]}`;

  it('100 items, 100 sibling arrays, 70 strings closed by a bracket: within, depth 3', () => {
    for (const t of [items, siblings, afterStrings]) {
      expect(textDepthWithin(t, 3), t.slice(0, 40)).toBe(true);
      expect(textDepthWithin(t, 2), t.slice(0, 40)).toBe(false);
      expect(textDepthWithin(t, BOUND)).toBe(true);
    }
    expect(textDepthWithin(closers, 3)).toBe(true);
  });

  it('through toolCall: each is parsed', () => {
    for (const t of [items, siblings, afterStrings]) {
      const call = toolCall('c', 'x', t);
      expect(call.argumentsParsed, t.slice(0, 40)).toBe(true);
      expect(call.arguments).toEqual(JSON.parse(t));
    }
  });

  it('an unterminated string within the bound is "within", then fails JSON.parse: unparsed', () => {
    const raw = `{"a":[[["b`;
    expect(textDepthWithin(raw, BOUND)).toBe(true);
    expect(textDepthWithin(raw, 1)).toBe(false);
    expect(textDepthWithin('{"a":"[[[[[[', 1)).toBe(true);
    const call = toolCall('c', 'x', `{"a":"${'['.repeat(BOUND + 10)}`);
    expect(call).toMatchObject({ argumentsParsed: false, arguments: null });
    expect(toolCall('c', 'x', '{"a":"b').argumentsParsed).toBe(false);
  });
});

// ---- The Messages wire ----

const anthropicEndpoint: WireEndpoint = {
  baseUrl: 'https://api.anthropic.com/v1',
  model: 'claude-haiku-5-5',
  key: new EndpointKey('sk-ant-test-0123456789abcdefghijklmnop'),
  capabilities: {
    ...C.endpoint().capabilities,
    effortLevels: ['low', 'medium', 'high'],
    supportsReasoningOff: 'yes',
    reasoningOffSwitch: 'disabled',
  },
};
const anthropicRequest = (): WireRequest => ({
  system: [{ text: 'Be terse.' }],
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
  tools: [],
  toolChoice: { type: 'auto' },
  output: null,
  effort: 'medium',
  maxOutputTokens: 256,
  cachePrefix: false,
  signal: new AbortController().signal,
  deadlineAt: Date.now() + 10_000,
});
async function messages(response: A.ScriptedResponse) {
  const fetch = A.scriptedFetch(response);
  return new MessagesAdapter({ fetch }).call(anthropicEndpoint, anthropicRequest());
}

describe('1: an unterminated input fragment on an unknown block (unchanged)', () => {
  it('keeps the input it started with', async () => {
    const start = A.sse('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'future_block', input: { kept: true } },
    });
    const delta = A.sse('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: '{"a":"b' },
    });
    const stop = A.sse('content_block_stop', { type: 'content_block_stop', index: 0 });
    const reply = replyOf(
      await messages({
        chunks: [A.messageStart(), start, delta, stop, A.messageDelta('end_turn'), A.messageStop()],
      }),
    );
    expect(reply.content[0]).toMatchObject({ type: 'opaque' });
    expect(JSON.stringify(reply.content[0])).toContain('"kept":true');
  });
});

describe('2: an event whose type is a value nested 10,000 deep', () => {
  const deepType = JSON.parse(`${'['.repeat(10_000)}${']'.repeat(10_000)}`) as unknown;

  it('before message_start: invalid_response from the reader, not the catch-all', async () => {
    const result = await messages({
      chunks: [A.sse('content_block_delta', { type: deepType })],
    });
    const failure = failureOf(result);
    expect(failure.kind).toBe('invalid_response');
    expect(failure.message).toBe('untyped before message_start');
  });

  it('after message_stop, and as a delta type: the same, and the stream is stopped', async () => {
    const after = await messages({
      chunks: [...A.completeStream('hi'), A.sse('content_block_delta', { type: deepType })],
    });
    expect(replyOf(after).content[0]).toMatchObject({ type: 'text', text: 'hi' });
    const start = A.sse('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    });
    const delta = A.sse('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: deepType },
    });
    const result = await messages({ chunks: [A.messageStart(), start, delta], hang: true });
    const failure = failureOf(result);
    expect(failure.kind).toBe('invalid_response');
    expect(failure.message).toBe('a untyped delta on a text block');
  });
});

// ---- The Chat Completions wire ----

async function chat(step: C.Step) {
  return new ChatCompletionsAdapter({ fetch: C.scripted(step) }).call(C.endpoint(), C.request());
}
function wholeWithArgs(args: unknown): C.Step {
  const body = JSON.stringify({
    id: 'chatcmpl-1',
    object: 'chat.completion',
    model: 'test-model',
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'call_0', type: 'function', function: { name: 'x', arguments: args } },
          ],
        },
        finish_reason: 'tool_calls',
      },
    ],
    usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
  });
  return { headers: { 'content-type': 'application/json' }, body: [body] };
}

describe('3: a Chat Completions body deeper than BODY_MAX_DEPTH', () => {
  it('is 512', () => expect(BODY_MAX_DEPTH).toBe(512));

  for (const n of [BOUND + 1, 200, 400]) {
    it(`object-form arguments ${n} deep (the body under the bound): read, the call unparsed`, async () => {
      const reply = replyOf(await chat(wholeWithArgs(JSON.parse(objects(n)))));
      const [call] = toolCallsOf(reply.content);
      expect(call).toMatchObject({ argumentsParsed: false, rawArguments: objects(n) });
    });
  }

  for (const n of [600, 100_000]) {
    it(`a body ${n} deep: invalid_response with its own message, in linear time`, async () => {
      const started = performance.now();
      const failure = failureOf(await chat(wholeWithArgs(JSON.parse(objects(n)))));
      expect(performance.now() - started).toBeLessThan(1000);
      expect(failure.kind).toBe('invalid_response');
      expect(failure.message).toBe(`the body nests deeper than ${BODY_MAX_DEPTH} levels`);
    });

    it(`a streamed chunk ${n} deep: invalid_response with its own message`, async () => {
      const deep = C.chunk({
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'call_0',
            type: 'function',
            function: { name: 'x', arguments: JSON.parse(objects(n)) },
          },
        ],
      });
      const failure = failureOf(await chat({ headers: C.SSE_HEADERS, body: [deep, C.DONE] }));
      expect(failure.kind).toBe('invalid_response');
      expect(failure.message).toBe(`an event nests deeper than ${BODY_MAX_DEPTH} levels`);
    });
  }

  it('a body exactly at the bound is read; one deeper is refused', async () => {
    // The body's envelope: body, choices, choice, message, tool_calls, call, function: 7 levels.
    const envelope = 7;
    const at = await chat(wholeWithArgs(JSON.parse(objects(BODY_MAX_DEPTH - envelope))));
    expect(at.ok).toBe(true);
    const over = failureOf(
      await chat(wholeWithArgs(JSON.parse(objects(BODY_MAX_DEPTH - envelope + 1)))),
    );
    expect(over.message).toBe(`the body nests deeper than ${BODY_MAX_DEPTH} levels`);
  });
});
