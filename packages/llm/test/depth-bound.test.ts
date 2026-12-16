// P2-H2: the depth bound at the wire adapters (S§5.7). Nothing above the adapters holds a
// model-written value nested deeper than MODEL_VALUE_MAX_DEPTH: tool arguments deeper are kept
// unparsed (their text only), an opaque block deeper fails the reply as `invalid_response`, and
// depth is decided without recursion before anything recursive sees the value.
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ChatCompletionsAdapter } from '../src/chat-completions/index.ts';
import {
  type AssistantPart,
  askStructured,
  askStructuredBatch,
  EndpointKey,
  EXTRACT_LIMITS,
  MessagesAdapter,
  MODEL_VALUE_MAX_DEPTH,
  opaqueData,
  type ToolCallPart,
  toolCall,
  toolCallsOf,
  type WireEndpoint,
  type WireRequest,
  type WireResult,
} from '../src/index.ts';
import { jsonText, textDepthWithin } from '../src/seam/depth.ts';
import * as A from './anthropic/scripted.ts';
import * as C from './chat-completions/scripted.ts';
import { CC_TOOL } from './structured/helpers.ts';

const BOUND = MODEL_VALUE_MAX_DEPTH;

/** An object `n` deep: `{"a":{"a":…{}…}}`. */
const objects = (n: number) => `${'{"a":'.repeat(n - 1)}{}${'}'.repeat(n - 1)}`;
/** An object holding arrays, `n` deep in all: `{"a":[[…]]}`. */
const arrays = (n: number) => `{"a":${'['.repeat(n - 1)}${']'.repeat(n - 1)}}`;

function replyOf(result: WireResult) {
  if (!result.ok) throw new Error(`expected a reply, got ${JSON.stringify(result.failure)}`);
  return result.reply;
}
function failureOf(result: WireResult) {
  if (result.ok) throw new Error('expected a failure, got a reply');
  return result.failure;
}
const onlyCall = (content: readonly AssistantPart[]): ToolCallPart => {
  const [call] = toolCallsOf(content);
  if (call === undefined) throw new Error('no tool call');
  return call;
};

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
const anthropicRequest = (overrides: Partial<WireRequest> = {}): WireRequest => ({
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
  ...overrides,
});

const toolStart = (index: number, id: string) =>
  A.sse('content_block_start', {
    type: 'content_block_start',
    index,
    content_block: { type: 'tool_use', id, name: 'x', input: {} },
  });
const toolDelta = (index: number, partial: string) =>
  A.sse('content_block_delta', {
    type: 'content_block_delta',
    index,
    delta: { type: 'input_json_delta', partial_json: partial },
  });
const blockStop = (index: number) =>
  A.sse('content_block_stop', { type: 'content_block_stop', index });

/** A streamed Messages reply of tool calls, each argument text sent in two fragments. */
function messagesToolStream(args: readonly string[]): string[] {
  const blocks = args.flatMap((a, i) => {
    const half = Math.floor(a.length / 2);
    return [
      toolStart(i, `toolu_${i}`),
      toolDelta(i, ''),
      toolDelta(i, a.slice(0, half)),
      toolDelta(i, a.slice(half)),
      blockStop(i),
    ];
  });
  return [A.messageStart(), ...blocks, A.messageDelta('tool_use'), A.messageStop()];
}

const USAGE_TEXT =
  '{"input_tokens":20,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":7}';

/** A whole (not streamed) Messages reply, its content blocks given as JSON text. */
function messagesWhole(blocks: readonly string[], stop = 'tool_use'): A.ScriptedResponse {
  const body = `{"type":"message","id":"msg_1","model":"claude-haiku-5-5","role":"assistant","content":[${blocks.join(',')}],"stop_reason":"${stop}","stop_sequence":null,"usage":${USAGE_TEXT}}`;
  return { headers: { 'content-type': 'application/json' }, chunks: [body] };
}
const toolUseText = (id: string, input: string) =>
  `{"type":"tool_use","id":"${id}","name":"x","input":${input}}`;

async function messages(...script: A.ScriptedResponse[]) {
  const fetch = A.scriptedFetch(...script);
  return {
    fetch,
    result: await new MessagesAdapter({ fetch }).call(anthropicEndpoint, anthropicRequest()),
  };
}

// ---- The Chat Completions wire ----

function chatToolStream(args: readonly string[]): string[] {
  const calls = args.flatMap((a, i) => {
    const half = Math.floor(a.length / 2);
    return [
      C.chunk({
        role: 'assistant',
        tool_calls: [
          { index: i, id: `call_${i}`, type: 'function', function: { name: 'x', arguments: '' } },
        ],
      }),
      C.chunk({ tool_calls: [{ index: i, function: { arguments: a.slice(0, half) } }] }),
      C.chunk({ tool_calls: [{ index: i, function: { arguments: a.slice(half) } }] }),
    ];
  });
  return [
    ...calls,
    C.chunk({}, 'tool_calls'),
    C.usageChunk({ prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 }),
    C.DONE,
  ];
}

function chatWhole(message: Record<string, unknown>, finish: string): C.Step {
  const body = JSON.stringify({
    id: 'chatcmpl-1',
    object: 'chat.completion',
    model: 'test-model',
    choices: [{ index: 0, message, finish_reason: finish }],
    usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
  });
  return { headers: { 'content-type': 'application/json' }, body: [body] };
}
const chatWholeTools = (args: readonly string[], name = 'x') =>
  chatWhole(
    {
      role: 'assistant',
      content: null,
      tool_calls: args.map((a, i) => ({
        id: `call_${i}`,
        type: 'function',
        function: { name, arguments: a },
      })),
    },
    'tool_calls',
  );

async function chat(step: C.Step) {
  return new ChatCompletionsAdapter({ fetch: C.scripted(step) }).call(C.endpoint(), C.request());
}

/** The tool calls a reply gives on each wire, streamed and not. */
const READERS: readonly [string, (args: readonly string[]) => Promise<ToolCallPart[]>][] = [
  [
    'messages, streamed',
    async (args) =>
      toolCallsOf(replyOf((await messages({ chunks: messagesToolStream(args) })).result).content),
  ],
  [
    'messages, whole',
    async (args) =>
      toolCallsOf(
        replyOf(
          (await messages(messagesWhole(args.map((a, i) => toolUseText(`toolu_${i}`, a))))).result,
        ).content,
      ),
  ],
  [
    'chat completions, streamed',
    async (args) =>
      toolCallsOf(
        replyOf(await chat({ headers: C.SSE_HEADERS, body: chatToolStream(args) })).content,
      ),
  ],
  [
    'chat completions, whole',
    async (args) => toolCallsOf(replyOf(await chat(chatWholeTools(args))).content),
  ],
];

describe('the bound', () => {
  it('is one number: the ladder reads up to the depth the adapters parse', () => {
    expect(MODEL_VALUE_MAX_DEPTH).toBe(64);
    expect(EXTRACT_LIMITS.maxDepth).toBe(MODEL_VALUE_MAX_DEPTH);
  });
});

describe('A: tool arguments at the bound and one level deeper (the pure function)', () => {
  for (const [name, make] of [
    ['objects', objects],
    ['arrays', arrays],
  ] as const) {
    it(`${name}: ${BOUND} deep is parsed, ${BOUND + 1} deep is kept unparsed and verbatim`, () => {
      const at = toolCall('c', 'x', make(BOUND));
      expect(at.argumentsParsed).toBe(true);
      const raw = make(BOUND + 1);
      const over = toolCall('c', 'x', raw);
      expect(over).toEqual({
        type: 'tool_call',
        id: 'c',
        name: 'x',
        rawArguments: raw,
        argumentsParsed: false,
        arguments: null,
      });
      expect(over.rawArguments).toBe(raw);
    });
  }
});

describe('A and F: on both wires, streamed and not', () => {
  for (const [wire, read] of READERS) {
    it(`${wire}: at the bound parsed, one deeper unparsed with its text byte for byte`, async () => {
      const [at] = await read([objects(BOUND)]);
      expect(at?.argumentsParsed).toBe(true);
      const raw = arrays(BOUND + 1);
      const [over] = await read([raw]);
      expect(over?.argumentsParsed).toBe(false);
      expect(over?.arguments).toBeNull();
      expect(over?.rawArguments).toBe(raw);
    });

    it(`${wire}: F, a good call and an over-deep one keep their order and ids`, async () => {
      const deep = objects(5000);
      const calls = await read(['{"q":"kindle"}', deep]);
      expect(calls.map((c) => c.argumentsParsed)).toEqual([true, false]);
      expect(calls[0]?.arguments).toEqual({ q: 'kindle' });
      expect(calls[1]?.rawArguments).toBe(deep);
      expect(calls.map((c) => c.id)).toEqual(
        wire.startsWith('messages') ? ['toolu_0', 'toolu_1'] : ['call_0', 'call_1'],
      );
    });
  }
});

describe('B: arguments thousands deep', () => {
  const shapes: [string, (n: number) => string][] = [
    ['[[[[ unclosed', (n) => '['.repeat(n)],
    ['[[[[ closed', (n) => `${'['.repeat(n)}${']'.repeat(n)}`],
    ['{"a":{"a": unclosed', (n) => '{"a":'.repeat(n)],
    ['{"a":{"a": closed', objects],
  ];
  for (const n of [5000, 100_000]) {
    for (const [name, make] of shapes) {
      it(`${name}, ${n} deep: no throw, unparsed, in linear time`, () => {
        const raw = make(n);
        const started = performance.now();
        const call = toolCall('c', 'x', raw);
        expect(performance.now() - started).toBeLessThan(500);
        expect(call.argumentsParsed).toBe(false);
        expect(call.rawArguments).toBe(raw);
      });
    }
  }

  for (const [wire, read] of READERS) {
    it(`${wire}: 100,000 deep arrives unparsed, nothing thrown`, async () => {
      const raw = objects(100_000);
      const [call] = await read([raw]);
      expect(call?.argumentsParsed).toBe(false);
      expect(call?.rawArguments).toBe(raw);
    });
  }

  for (const n of [BOUND + 1, 500]) {
    it(`chat completions: arguments sent as an object ${n} deep are written out without recursion and kept unparsed`, async () => {
      const deep = JSON.parse(objects(n)) as unknown;
      const reply = replyOf(
        await chat(
          chatWhole(
            {
              role: 'assistant',
              content: null,
              tool_calls: [
                { id: 'call_0', type: 'function', function: { name: 'x', arguments: deep } },
              ],
            },
            'tool_calls',
          ),
        ),
      );
      const call = onlyCall(reply.content);
      expect(call.argumentsParsed).toBe(false);
      expect(call.rawArguments).toBe(objects(n));
    });
  }

  it('chat completions: a body itself 100,000 deep is refused before the cost reviver (P2-H3: BODY_MAX_DEPTH), nothing thrown', async () => {
    const deep = JSON.parse(objects(100_000)) as unknown;
    const result = await chat(
      chatWhole(
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'call_0', type: 'function', function: { name: 'x', arguments: deep } },
          ],
        },
        'tool_calls',
      ),
    );
    expect(failureOf(result)).toMatchObject({
      kind: 'invalid_response',
      message: 'the body nests deeper than 512 levels',
    });
  });
});

describe('C: brackets inside strings do not count', () => {
  it('200 brackets in a string are depth 1, parsed', () => {
    const raw = `{"a":"${'['.repeat(200)}"}`;
    expect(textDepthWithin(raw, 1)).toBe(true);
    expect(toolCall('c', 'x', raw)).toMatchObject({
      argumentsParsed: true,
      arguments: { a: '['.repeat(200) },
    });
  });

  it('escaped quotes and backslashes before brackets are read as the string they are in', () => {
    const value = {
      a: `x"${'['.repeat(200)}`,
      b: `\\${'{'.repeat(200)}`,
      c: `\\"${'['.repeat(200)}`,
    };
    const raw = JSON.stringify(value);
    expect(raw).toContain('\\"[');
    expect(raw).toContain('\\\\{');
    expect(textDepthWithin(raw, 1)).toBe(true);
    expect(toolCall('c', 'x', raw)).toMatchObject({ argumentsParsed: true, arguments: value });
  });
});

describe('jsonText', () => {
  it('writes what JSON.stringify writes', () => {
    const values = [
      { b: 1, a: [1, 'two', null, true, { z: -0, y: 1.5e300 }], '': {}, 'é"\\': [] },
      [],
      'text "quoted"',
      0,
      null,
      JSON.parse(objects(BOUND)),
    ];
    for (const v of values) expect(jsonText(v)).toBe(JSON.stringify(v));
  });
});

// ---- E: opaque blocks ----

/** An unknown block type, kept opaque: its data is `depth` deep in all. */
const unknownBlock = (depth: number) => `{"type":"future_block","payload":${objects(depth - 1)}}`;

describe('E: an opaque block on the Messages wire', () => {
  it('at the bound is kept and sent back unchanged in the next request', async () => {
    const block = unknownBlock(BOUND);
    const fetch = A.scriptedFetch(messagesWhole([block], 'end_turn'), {
      chunks: A.completeStream('ok'),
    });
    const adapter = new MessagesAdapter({ fetch });
    const first = replyOf(await adapter.call(anthropicEndpoint, anthropicRequest()));
    const [part] = first.content;
    expect(part?.type).toBe('opaque');
    if (part?.type !== 'opaque') return;
    expect(opaqueData(part)).toEqual(JSON.parse(block));
    replyOf(
      await adapter.call(
        anthropicEndpoint,
        anthropicRequest({
          messages: [
            { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
            { role: 'assistant', content: first.content },
            { role: 'user', content: [{ type: 'text', text: 'Again' }] },
          ],
        }),
      ),
    );
    const body = fetch.seen[1]?.body as { messages: { content: unknown[] }[] } | undefined;
    const sent = body?.messages[1]?.content[0];
    expect(sent).toEqual(JSON.parse(block));
  });

  for (const depth of [BOUND + 1, 5000]) {
    it(`${depth} deep, whole: an invalid_response failure, nothing thrown`, async () => {
      const { result } = await messages(messagesWhole([unknownBlock(depth)], 'end_turn'));
      expect(failureOf(result).kind).toBe('invalid_response');
    });

    it(`${depth} deep, streamed (its start, or its input fragments): an invalid_response failure`, async () => {
      const start = A.sse('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: JSON.parse(unknownBlock(depth)),
      });
      const viaStart = await messages({
        chunks: [
          A.messageStart(),
          start,
          blockStop(0),
          A.messageDelta('end_turn'),
          A.messageStop(),
        ],
      });
      expect(failureOf(viaStart.result).kind).toBe('invalid_response');
      const shallow = A.sse('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'future_block', input: {} },
      });
      const viaInput = await messages({
        chunks: [
          A.messageStart(),
          shallow,
          toolDelta(0, objects(depth - 1)),
          blockStop(0),
          A.messageDelta('end_turn'),
          A.messageStop(),
        ],
      });
      expect(failureOf(viaInput.result).kind).toBe('invalid_response');
    });
  }

  it('an unknown block whose input fragments reach exactly the bound is kept', async () => {
    const shallow = A.sse('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'future_block', input: {} },
    });
    const { result } = await messages({
      chunks: [
        A.messageStart(),
        shallow,
        toolDelta(0, objects(BOUND - 1)),
        blockStop(0),
        A.messageDelta('end_turn'),
        A.messageStop(),
      ],
    });
    expect(replyOf(result).content[0]?.type).toBe('opaque');
  });
});

describe('E: an opaque block on the Chat Completions wire (thinking_blocks)', () => {
  // The part's data is `{ field, blocks: [block] }`: two levels above the block.
  const thinking = (blockDepth: number) =>
    chatWhole(
      {
        role: 'assistant',
        content: 'hi',
        thinking_blocks: [JSON.parse(`{"type":"thinking","x":${objects(blockDepth - 1)}}`)],
      },
      'stop',
    );

  it('at the bound is kept', async () => {
    const reply = replyOf(await chat(thinking(BOUND - 2)));
    const part = reply.content.find((p) => p.type === 'opaque');
    expect(part).toBeDefined();
  });

  for (const blockDepth of [BOUND - 1, 5000]) {
    it(`one over the bound in all (${blockDepth}-deep block): an invalid_response failure, nothing thrown`, async () => {
      expect(failureOf(await chat(thinking(blockDepth))).kind).toBe('invalid_response');
    });
  }
});

// ---- G: through the ladder, from a scripted Chat Completions endpoint ----

describe('G: over-deep arguments through askStructured and askStructuredBatch (tool rung)', () => {
  /** A ladder call answered by the real adapter reading scripted bodies, one per call. */
  function endpointCall(bodies: readonly C.Step[]) {
    const seen: ToolCallPart[][] = [];
    let k = 0;
    const call = async () => {
      const step = bodies[k++];
      if (step === undefined) throw new Error('the script has no more replies');
      const reply = replyOf(await chat(step));
      seen.push(toolCallsOf(reply.content));
      return { ok: true as const, reply };
    };
    return { call, seen, calls: () => k };
  }

  for (const n of [BOUND + 1, 5000, 100_000]) {
    it(`one value, arguments ${n} deep: unparsed at the adapter, a miss, one repair, no rejection`, async () => {
      const e = endpointCall([
        chatWholeTools([`{"match":true,"x":${arrays(n)}}`]),
        chatWholeTools(['{"match":false}']),
      ]);
      const out = await askStructured({
        name: 'x',
        schema: z.object({ match: z.boolean() }),
        wire: 'chat_completions',
        capabilities: CC_TOOL,
        system: [],
        messages: [],
        call: e.call,
      });
      expect(e.seen[0]?.[0]?.argumentsParsed).toBe(false);
      expect(out).toMatchObject({ ok: true, value: { match: false }, repaired: true });
      expect(e.calls()).toBe(2);
    });

    it(`a batch, one item ${n} deep: a miss and one repair; the batch keeps its other items`, async () => {
      const e = endpointCall([
        chatWholeTools([
          `{"items":[{"id":"a","match":true},{"id":"b","match":true,"x":${arrays(n)}}]}`,
        ]),
        chatWholeTools(['{"items":[{"id":"a","match":true},{"id":"b","match":false}]}'], 'v'),
      ]);
      const out = await askStructuredBatch({
        name: 'v',
        batch: {
          item: z.object({ id: z.string(), match: z.boolean() }),
          idKey: 'id',
          ids: ['a', 'b'],
        },
        wire: 'chat_completions',
        capabilities: CC_TOOL,
        system: [],
        messages: [],
        call: e.call,
      });
      expect(e.seen[0]?.[0]?.argumentsParsed).toBe(false);
      expect(out).toMatchObject({
        complete: true,
        items: [
          { id: 'a', match: true },
          { id: 'b', match: false },
        ],
        repaired: true,
      });
      expect(e.calls()).toBe(2);
    });
  }
});
