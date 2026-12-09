// The ladder against the replies recorded from Claude Haiku 5.5 (evals/wire, 2026-11-24): what it
// sends matches what was recorded as sent, and what came back reads as the value.
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  askStructured,
  chooseRung,
  type Message,
  toolCall,
  type WireFailure,
  type WireReply,
} from '../../src/index.ts';
import { fakeReply } from '../../src/testing.ts';
import { caps, harness, MSG_FORMAT, MSG_TOOL_AUTO, MSG_TOOL_FORCED, step } from './helpers.ts';
import { chatReply, messagesReply, recorded } from './recorded.ts';

const Product = z.object({ brand: z.string(), model: z.string() });
const Price = z.object({ product: z.string(), store: z.string() });
const MESSAGES: readonly Message[] = [
  { role: 'user', content: [{ type: 'text', text: 'Describe the Kindle Paperwhite.' }] },
];
const KINDLE = { brand: 'Amazon', model: 'Kindle Paperwhite' };

/** Anthropic's compatibility endpoint as its probe would leave it (README, 2026-11-24). */
const COMPAT = caps({
  supportsJsonSchema: 'yes',
  supportsStrictMode: 'yes',
  supportsJsonObject: 'no',
  supportsTools: 'yes',
  supportsForcedToolChoice: 'yes',
});

const dig = (v: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>((at, k) => (at as Record<string, unknown> | undefined)?.[k], v);

function stepOf(path: string): {
  body: Record<string, unknown>;
  step: { reply: WireReply } | { failure: WireFailure };
} {
  const r = recorded(path);
  return { body: r.body, step: r.outcome };
}

describe('recorded replies', () => {
  it('messages-json-schema: the format rung sends the recorded schema and reads the value', async () => {
    const { body, step: s } = stepOf('anthropic/claude-haiku-5-5/messages-json-schema.json');
    const h = harness([s], MSG_FORMAT, 'anthropic_messages');
    const r = await askStructured({
      name: 'product_record',
      schema: Product,
      wire: 'anthropic_messages',
      capabilities: MSG_FORMAT,
      system: [],
      messages: MESSAGES,
      call: h.call,
    });
    expect(r).toMatchObject({ ok: true, value: KINDLE, repaired: false });
    expect(h.requests()[0]?.output?.schema).toEqual(dig(body, 'output_config', 'format', 'schema'));
    expect(r.usage[0]?.['gen_ai.usage.output_tokens']).toBe(29);
  });

  it('json-schema-strict: the Chat Completions json_schema rung, name and schema as recorded', async () => {
    const { body, step: s } = stepOf('anthropic-compat/claude-haiku-5-5/json-schema-strict.json');
    expect(chooseRung('chat_completions', COMPAT).rung).toBe('json_schema');
    const h = harness([s], COMPAT);
    const r = await askStructured({
      name: 'product_record',
      schema: Product,
      wire: 'chat_completions',
      capabilities: COMPAT,
      system: [],
      messages: MESSAGES,
      call: h.call,
    });
    expect(r).toMatchObject({ ok: true, value: KINDLE });
    const output = h.requests()[0]?.output;
    expect(output?.name).toBe(dig(body, 'response_format', 'json_schema', 'name'));
    expect(output?.schema).toEqual(dig(body, 'response_format', 'json_schema', 'schema'));
  });

  it('json-object: refused with a 400; with a wrong flag the failure passes through, no step down', async () => {
    const { step: s } = stepOf('anthropic-compat/claude-haiku-5-5/json-object.json');
    if (!('failure' in s)) throw new Error('the recording is a 400');
    const wrongFlag = caps({ supportsJsonObject: 'yes' });
    const h = harness([s], wrongFlag);
    const r = await askStructured({
      name: 'product_record',
      schema: Product,
      wire: 'chat_completions',
      capabilities: wrongFlag,
      system: [],
      messages: MESSAGES,
      call: h.call,
    });
    expect(r.ok).toBe(false);
    if (r.ok || r.miss.kind !== 'no_reply') throw new Error('expected no_reply');
    expect(r.miss.reason).toBe(s.failure);
    expect(r.miss.reason.status).toBe(400);
    expect(h.fake.calls).toHaveLength(1);
  });

  it('messages-tool-auto: the auto tool rung sends the recorded input schema and reads the call', async () => {
    const { body, step: s } = stepOf('anthropic/claude-haiku-5-5/messages-tool-auto.json');
    const h = harness([s], MSG_TOOL_AUTO, 'anthropic_messages');
    const r = await askStructured({
      name: 'get_price',
      schema: Price,
      wire: 'anthropic_messages',
      capabilities: MSG_TOOL_AUTO,
      system: [],
      messages: MESSAGES,
      call: h.call,
    });
    expect(r).toMatchObject({ ok: true, value: { product: 'Kindle Paperwhite', store: 'Amazon' } });
    const req = h.requests()[0];
    expect(req?.toolChoice).toEqual({ type: 'auto' });
    const tools = (body.tools as unknown[])[0];
    expect(req?.tools[0]?.inputSchema).toEqual(dig(tools, 'input_schema'));
  });

  for (const [path, wire, capabilities] of [
    [
      'anthropic/claude-haiku-5-5/messages-tool-choice-any-parallel.json',
      'anthropic_messages',
      MSG_TOOL_FORCED,
    ],
    [
      'anthropic-compat/claude-haiku-5-5/tool-required-parallel.json',
      'chat_completions',
      compatTool(),
    ],
  ] as const) {
    it(`${path.split('/').at(-1)}: two differing forced calls are repaired, both answered`, async () => {
      const { step: s } = stepOf(path);
      if (!('reply' in s)) throw new Error('the recording is a reply');
      const one = fakeReply([
        toolCall('t9', 'get_price', '{"product":"Kindle Paperwhite","store":"Amazon"}'),
      ]);
      const h = harness([s, step(one)], capabilities, wire);
      const r = await askStructured({
        name: 'get_price',
        schema: Price,
        wire,
        capabilities,
        system: [],
        messages: MESSAGES,
        call: h.call,
      });
      expect(r).toMatchObject({ ok: true, repaired: true, value: { store: 'Amazon' } });
      const second = h.requests()[1];
      const ids = s.reply.content.flatMap((p) => (p.type === 'tool_call' ? [p.id] : []));
      expect(ids).toHaveLength(2);
      const answered = second?.messages.flatMap((m) =>
        m.role === 'tool_result' ? [m.callId] : [],
      );
      expect(answered).toEqual(ids);
      expect(second?.messages[MESSAGES.length]).toEqual({
        role: 'assistant',
        content: s.reply.content,
      });
    });
  }

  it('messages-stream-max-tokens: a cut reply is a typed truncation, not repaired', async () => {
    const { step: s } = stepOf('anthropic/claude-haiku-5-5/messages-stream-max-tokens.json');
    const h = harness([s], caps(), 'anthropic_messages');
    const r = await askStructured({
      name: 'count',
      schema: z.array(z.int()),
      wire: 'anthropic_messages',
      capabilities: caps(),
      system: [],
      messages: MESSAGES,
      call: h.call,
    });
    expect(r).toMatchObject({ ok: false, miss: { kind: 'truncated', limit: 'max_output_tokens' } });
    expect(h.fake.calls).toHaveLength(1);
  });

  it('messages-thinking-summarized: the thinking block goes back unchanged in the repair', async () => {
    const { step: s } = stepOf('anthropic/claude-haiku-5-5/messages-thinking-summarized.json');
    if (!('reply' in s)) throw new Error('the recording is a reply');
    const [thinking, text] = s.reply.content;
    expect(thinking?.type).toBe('opaque');
    expect(text).toEqual({ type: 'text', text: 'No' });
    const h = harness([s, step(fakeReply('{"prime": false}'))], caps(), 'anthropic_messages');
    const r = await askStructured({
      name: 'prime',
      schema: z.object({ prime: z.boolean() }),
      wire: 'anthropic_messages',
      capabilities: caps(),
      system: [],
      messages: MESSAGES,
      call: h.call,
    });
    expect(r).toMatchObject({ ok: true, value: { prime: false }, repaired: true });
    const sentBack = h.requests()[1]?.messages[MESSAGES.length];
    expect(JSON.stringify(sentBack)).toBe(
      JSON.stringify({ role: 'assistant', content: s.reply.content }),
    );
    expect(JSON.stringify(sentBack)).toContain('"signature":"CAQSjwUK');
  });

  it('the reader gives a refusal stop, and the ladder never repairs it', async () => {
    const events = [
      { type: 'message_start', message: { model: 'claude-haiku-5-5' } },
      {
        type: 'message_delta',
        delta: { stop_reason: 'refusal', stop_details: { category: 'cyber' } },
      },
    ];
    const reply = messagesReply(events);
    expect(reply.stop).toEqual({ kind: 'refusal', category: 'cyber', explanation: null });
    expect(chatReply([{ choices: [{ delta: {}, finish_reason: 'content_filter' }] }]).stop).toEqual(
      {
        kind: 'refusal',
        category: 'content_filter',
        explanation: null,
      },
    );
    const h = harness(
      [{ reply }, step(fakeReply('{"prime": false}'))],
      caps(),
      'anthropic_messages',
    );
    const r = await askStructured({
      name: 'prime',
      schema: z.object({ prime: z.boolean() }),
      wire: 'anthropic_messages',
      capabilities: caps(),
      system: [],
      messages: MESSAGES,
      call: h.call,
    });
    expect(r).toMatchObject({ ok: false, miss: { kind: 'refusal', category: 'cyber' } });
    expect(h.fake.calls).toHaveLength(1);
  });
});

/** The compatibility endpoint without its json_schema mode, so the forced tool rung is chosen. */
function compatTool() {
  return caps({ ...COMPAT, supportsJsonSchema: 'no', supportsStrictMode: 'no' });
}
