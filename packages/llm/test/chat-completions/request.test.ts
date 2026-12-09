// The request the Chat Completions adapter sends, per capability flag (S§5.7): the cap field, the
// system role, tools and tool choice, strict mode, response_format, the effort level, the tool
// result's name, and what it refuses to send. Every server here is scripted, not recorded.
import { describe, expect, it } from 'vitest';
import {
  ChatCompletionsAdapter,
  chatCompletionsBaseUrlProblem,
} from '../../src/chat-completions/index.ts';
import type {
  AssistantMessage,
  ToolDefinition,
  WireEndpoint,
  WireRequest,
  WireResult,
} from '../../src/index.ts';
import { opaquePart, toolCall } from '../../src/index.ts';
import {
  endpoint,
  KEY_TEXT,
  request,
  type ScriptedFetch,
  scripted,
  textStream,
  user,
} from './scripted.ts';

const TOOL: ToolDefinition = {
  name: 'get_price',
  description: 'Look up a price.',
  inputSchema: { type: 'object', properties: { store: { type: 'string' } }, required: ['store'] },
  strict: false,
};
const STRICT_TOOL: ToolDefinition = { ...TOOL, name: 'report', strict: true };
const SCHEMA = { type: 'object', properties: { brand: { type: 'string' } }, required: ['brand'] };

async function send(
  ep: WireEndpoint,
  req: WireRequest,
): Promise<{ result: WireResult; fetch: ScriptedFetch; body: Record<string, unknown> | null }> {
  const fetch = scripted({ body: textStream('ok') });
  const result = await new ChatCompletionsAdapter({ fetch }).call(ep, req);
  return { result, fetch, body: fetch.seen[0]?.body ?? null };
}

async function bodyOf(ep: WireEndpoint, req: WireRequest): Promise<Record<string, unknown>> {
  const { result, body } = await send(ep, req);
  expect(result.ok).toBe(true);
  if (body === null) throw new Error('nothing was sent');
  return body;
}

async function refused(ep: WireEndpoint, req: WireRequest) {
  const { result, fetch } = await send(ep, req);
  expect(fetch.seen).toHaveLength(0);
  if (result.ok) throw new Error('the call was not refused');
  return result.failure;
}

describe('the request', () => {
  it('posts the neutral request to {baseUrl}/chat/completions, streamed, with no sampling field', async () => {
    const { result, fetch } = await send(
      endpoint({}, { baseUrl: 'http://127.0.0.1:11434/v1/' }),
      request(),
    );
    expect(result.ok).toBe(true);
    const seen = fetch.seen[0];
    expect(seen?.url).toBe('http://127.0.0.1:11434/v1/chat/completions');
    expect(seen?.method).toBe('POST');
    expect(seen?.redirect).toBe('manual');
    expect(seen?.headers).toMatchObject({
      authorization: `Bearer ${KEY_TEXT}`,
      'content-type': 'application/json',
      accept: 'text/event-stream',
    });
    expect(seen?.body).toEqual({
      model: 'test-model',
      messages: [
        { role: 'system', content: 'You are terse.' },
        { role: 'user', content: 'Say hi.' },
      ],
      max_tokens: 256,
      stream: true,
      stream_options: { include_usage: true },
      reasoning_effort: 'medium',
    });
  });

  it('sends no Authorization header for an endpoint without a key', async () => {
    const { fetch } = await send(endpoint({}, { key: null }), request());
    expect(fetch.seen[0]?.headers.authorization).toBeUndefined();
  });

  it('caps output with the field the endpoint takes, max_tokens while unknown', async () => {
    const field = async (maxTokensField: 'max_tokens' | 'max_completion_tokens' | 'unknown') => {
      const body = await bodyOf(endpoint({ maxTokensField }), request({ maxOutputTokens: 77 }));
      return [body.max_tokens, body.max_completion_tokens];
    };
    expect(await field('max_completion_tokens')).toEqual([undefined, 77]);
    expect(await field('max_tokens')).toEqual([77, undefined]);
    expect(await field('unknown')).toEqual([77, undefined]);
  });

  it('sends the system text as a developer message only where the role is accepted', async () => {
    const role = async (supportsDeveloperRole: 'yes' | 'no' | 'unknown') => {
      const body = await bodyOf(endpoint({ supportsDeveloperRole }), request());
      return (body.messages as { role: string }[])[0]?.role;
    };
    expect(await role('yes')).toBe('developer');
    expect(await role('no')).toBe('system');
    expect(await role('unknown')).toBe('system');
  });

  it('joins several system blocks into one message, and sends none without any', async () => {
    const two = await bodyOf(endpoint(), request({ system: [{ text: 'A.' }, { text: 'B.' }] }));
    expect((two.messages as unknown[])[0]).toEqual({ role: 'system', content: 'A.\n\nB.' });
    const none = await bodyOf(endpoint(), request({ system: [] }));
    expect(none.messages).toEqual([{ role: 'user', content: 'Say hi.' }]);
  });

  it('sends a user turn of several text parts as content parts', async () => {
    const body = await bodyOf(
      endpoint(),
      request({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'One.' },
              { type: 'text', text: 'Two.' },
            ],
          },
        ],
      }),
    );
    expect((body.messages as unknown[])[1]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'One.' },
        { type: 'text', text: 'Two.' },
      ],
    });
  });

  it('ignores the cacheable-prefix mark: this wire caches on its own', async () => {
    const plain = await bodyOf(endpoint(), request());
    const marked = await bodyOf(endpoint(), request({ cachePrefix: true }));
    expect(marked).toEqual(plain);
  });
});

describe('tools and tool choice', () => {
  it('sends function tools, strict only where asked, and no tool_choice for auto', async () => {
    const body = await bodyOf(endpoint(), request({ tools: [TOOL, STRICT_TOOL] }));
    expect(body.tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'get_price',
          description: 'Look up a price.',
          parameters: TOOL.inputSchema,
        },
      },
      {
        type: 'function',
        function: {
          name: 'report',
          description: 'Look up a price.',
          parameters: TOOL.inputSchema,
          strict: true,
        },
      },
    ]);
    expect(body).not.toHaveProperty('tool_choice');
    expect(body).not.toHaveProperty('parallel_tool_calls');
  });

  it('maps required, one named tool and none', async () => {
    const choice = async (toolChoice: WireRequest['toolChoice']) =>
      (await bodyOf(endpoint(), request({ tools: [TOOL], toolChoice }))).tool_choice;
    expect(await choice({ type: 'required' })).toBe('required');
    expect(await choice({ type: 'tool', name: 'get_price' })).toEqual({
      type: 'function',
      function: { name: 'get_price' },
    });
    expect(await choice({ type: 'none' })).toBe('none');
  });

  it('asks for parallel calls only where the probe saw them', async () => {
    const yes = await bodyOf(
      endpoint({ supportsParallelToolCalls: 'yes' }),
      request({ tools: [TOOL], toolChoice: { type: 'required' } }),
    );
    expect(yes.parallel_tool_calls).toBe(true);
    const unknown = await bodyOf(endpoint(), request({ tools: [TOOL] }));
    expect(unknown).not.toHaveProperty('parallel_tool_calls');
    const noTools = await bodyOf(endpoint({ supportsParallelToolCalls: 'yes' }), request());
    expect(noTools).not.toHaveProperty('parallel_tool_calls');
  });

  it('refuses, sending nothing, what the endpoint was probed not to do', async () => {
    const cases: [Partial<WireEndpoint['capabilities']>, Partial<WireRequest>][] = [
      [{ supportsTools: 'no' }, { tools: [TOOL] }],
      [{ supportsStrictMode: 'no' }, { tools: [STRICT_TOOL] }],
      [{ supportsForcedToolChoice: 'no' }, { tools: [TOOL], toolChoice: { type: 'required' } }],
      [
        { supportsForcedToolChoice: 'no' },
        { tools: [TOOL], toolChoice: { type: 'tool', name: 'get_price' } },
      ],
      [{ supportsToolChoiceNone: 'no' }, { tools: [TOOL], toolChoice: { type: 'none' } }],
      [{}, { toolChoice: { type: 'required' } }],
      [{}, { tools: [TOOL], toolChoice: { type: 'tool', name: 'not_a_tool' } }],
      [
        { supportsJsonSchema: 'no' },
        { output: { rung: 'json_schema', name: 'r', schema: SCHEMA } },
      ],
      [
        { supportsJsonObject: 'no' },
        { output: { rung: 'json_object', name: 'r', schema: SCHEMA } },
      ],
    ];
    for (const [caps, req] of cases) {
      const failure = await refused(endpoint(caps), request(req));
      expect(failure.kind).toBe('unsupported');
      expect(failure.status).toBeNull();
    }
  });

  it('sends tool_choice none with no tools as nothing at all', async () => {
    const body = await bodyOf(endpoint(), request({ toolChoice: { type: 'none' } }));
    expect(body).not.toHaveProperty('tool_choice');
    expect(body).not.toHaveProperty('tools');
  });
});

describe('structured output', () => {
  it('sends json_schema, strict unless the endpoint has no strict mode', async () => {
    const output = { rung: 'json_schema', name: 'product_record', schema: SCHEMA } as const;
    const strict = await bodyOf(endpoint(), request({ output }));
    expect(strict.response_format).toEqual({
      type: 'json_schema',
      json_schema: { name: 'product_record', schema: SCHEMA, strict: true },
    });
    const loose = await bodyOf(endpoint({ supportsStrictMode: 'no' }), request({ output }));
    expect(loose.response_format).toEqual({
      type: 'json_schema',
      json_schema: { name: 'product_record', schema: SCHEMA },
    });
  });

  it('sends json_object with the schema left to the prompt', async () => {
    const body = await bodyOf(
      endpoint(),
      request({ output: { rung: 'json_object', name: 'r', schema: SCHEMA } }),
    );
    expect(body.response_format).toEqual({ type: 'json_object' });
  });
});

describe('the effort level', () => {
  const effort = async (req: Partial<WireRequest>, caps: Partial<WireEndpoint['capabilities']>) =>
    (await bodyOf(endpoint(caps), request(req))).reasoning_effort;

  it('sends the level asked for while the levels are unknown, and off as none', async () => {
    expect(await effort({ effort: 'high' }, {})).toBe('high');
    expect(await effort({ effort: 'off' }, {})).toBe('none');
    expect(
      await effort(
        { effort: 'off' },
        { supportsReasoningOff: 'yes', reasoningOffSwitch: 'disabled' },
      ),
    ).toBe('none');
  });

  it('moves to a listed level, the floor where reasoning cannot be switched off', async () => {
    expect(await effort({ effort: 'medium' }, { effortLevels: ['low', 'high'] })).toBe('high');
    expect(
      await effort(
        { effort: 'off' },
        { supportsReasoningOff: 'no', reasoningOffSwitch: 'none', effortLevels: ['low', 'high'] },
      ),
    ).toBe('low');
  });

  it('sends no effort field to an endpoint that lists no levels', async () => {
    const body = await bodyOf(endpoint({ effortLevels: [] }), request({ effort: 'high' }));
    expect(body).not.toHaveProperty('reasoning_effort');
  });
});

describe('the transcript', () => {
  const callA = toolCall('call_a', 'get_price', '{"store":"A"}');
  const callB = toolCall('call_b', 'get_price', '{"store":');
  const empty = toolCall('call_c', 'get_price', '');
  const turn: AssistantMessage = {
    role: 'assistant',
    content: [
      opaquePart('chat_completions', 'test-model', { field: 'reasoning', text: 'hmm' }),
      { type: 'text', text: 'Looking.' },
      callA,
      callB,
      empty,
    ],
  };
  const results = (name: boolean) =>
    ['call_a', 'call_b', 'call_c'].map((id) => ({
      role: 'tool',
      tool_call_id: id,
      content: `result ${id}`,
      ...(name ? { name: 'get_price' } : {}),
    }));
  const transcript: WireRequest['messages'] = [
    user('Price?'),
    turn,
    ...['call_a', 'call_b', 'call_c'].map((callId) => ({
      role: 'tool_result' as const,
      callId,
      name: 'get_price',
      content: `result ${callId}`,
      isError: callId === 'call_b',
    })),
  ];

  it('sends tool calls back as their raw text, opaque parts dropped, one tool message per result', async () => {
    const body = await bodyOf(endpoint(), request({ tools: [TOOL], messages: transcript }));
    expect((body.messages as unknown[]).slice(1)).toEqual([
      { role: 'user', content: 'Price?' },
      {
        role: 'assistant',
        content: 'Looking.',
        tool_calls: [
          {
            id: 'call_a',
            type: 'function',
            function: { name: 'get_price', arguments: '{"store":"A"}' },
          },
          {
            id: 'call_b',
            type: 'function',
            function: { name: 'get_price', arguments: '{"store":' },
          },
          { id: 'call_c', type: 'function', function: { name: 'get_price', arguments: '{}' } },
        ],
      },
      ...results(false),
    ]);
  });

  it('names the tool on its result where the endpoint requires it', async () => {
    const body = await bodyOf(
      endpoint({ requiresToolResultName: 'yes' }),
      request({ tools: [TOOL], messages: transcript }),
    );
    expect((body.messages as unknown[]).slice(3)).toEqual(results(true));
  });

  it('sends a tool-call-only turn with null content, and leaves out a turn left empty', async () => {
    const messages: WireRequest['messages'] = [
      user('Q'),
      { role: 'assistant', content: [opaquePart('anthropic_messages', 'other', { x: 1 })] },
      { role: 'assistant', content: [] },
      user('Q again'),
      { role: 'assistant', content: [callA] },
    ];
    const body = await bodyOf(endpoint(), request({ messages }));
    expect((body.messages as unknown[]).slice(1)).toEqual([
      { role: 'user', content: 'Q' },
      { role: 'user', content: 'Q again' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_a',
            type: 'function',
            function: { name: 'get_price', arguments: '{"store":"A"}' },
          },
        ],
      },
    ]);
  });
});

describe('what is refused before anything is sent', () => {
  it("refuses Anthropic's OpenAI-compatibility endpoint with a pointer to the Messages wire", async () => {
    for (const baseUrl of [
      'https://api.anthropic.com/v1',
      'https://API.Anthropic.com/v1/',
      'https://api.anthropic.com./v1',
      'https://api.anthropic.com:443/v1',
    ]) {
      expect(chatCompletionsBaseUrlProblem(baseUrl)).toMatch(/Anthropic Messages wire/);
      const failure = await refused(endpoint({}, { baseUrl }), request());
      expect(failure.kind).toBe('not_found');
      expect(failure.message).toMatch(/anthropic_messages/);
    }
    for (const baseUrl of [
      'https://openrouter.ai/api/v1',
      'http://localhost:11434/v1',
      'https://anthropic.example.com/v1',
      'https://api.anthropic.com.example.net/v1',
    ]) {
      expect(chatCompletionsBaseUrlProblem(baseUrl)).toBeNull();
    }
  });

  it('refuses a base URL that is not plain http(s)', async () => {
    for (const baseUrl of [
      'ftp://host/v1',
      'not a url',
      'https://user:pw@host/v1',
      'https://host/v1?x=1',
    ]) {
      expect(chatCompletionsBaseUrlProblem(baseUrl)).not.toBeNull();
      expect((await refused(endpoint({}, { baseUrl }), request())).kind).toBe('not_found');
    }
  });

  it('sends nothing when the signal has already fired or the deadline has passed', async () => {
    const controller = new AbortController();
    controller.abort();
    expect((await refused(endpoint(), request({ signal: controller.signal }))).kind).toBe(
      'aborted',
    );
    expect((await refused(endpoint(), request({ deadlineAt: Date.now() - 1 }))).kind).toBe(
      'timeout',
    );
  });
});
