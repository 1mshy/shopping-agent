import { UNKNOWN_CAPABILITIES } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import {
  type Message,
  toolCall,
  type WireEndpoint,
  type WireRequest,
  wireFailure,
} from '../src/index.ts';
import { FakeAdapter, fakeReply } from '../src/testing.ts';

const endpoint: WireEndpoint = {
  baseUrl: 'http://127.0.0.1:8080/v1',
  model: 'fake-model',
  key: null,
  capabilities: UNKNOWN_CAPABILITIES,
};

function request(patch: Partial<WireRequest> = {}): WireRequest {
  return {
    system: [{ text: 'You judge listings.' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Judge these.' }] }],
    tools: [],
    toolChoice: { type: 'auto' },
    output: null,
    effort: 'medium',
    maxOutputTokens: 512,
    cachePrefix: false,
    signal: new AbortController().signal,
    deadlineAt: Date.now() + 10_000,
    ...patch,
  };
}

describe('FakeAdapter', () => {
  it('answers with the scripted steps in order and records every request', async () => {
    const fake = new FakeAdapter([
      { reply: fakeReply('first') },
      { failure: wireFailure('overloaded', { status: 529, retryAfterMs: 1000 }) },
    ]);
    fake.push({ reply: fakeReply('third') });
    const a = await fake.call(endpoint, request());
    const b = await fake.call(endpoint, request({ effort: 'low' }));
    const c = await fake.call(endpoint, request());
    expect(a.ok && a.reply.content).toEqual([{ type: 'text', text: 'first' }]);
    expect(!b.ok && b.failure.kind).toBe('overloaded');
    expect(!b.ok && b.failure.retryAfterMs).toBe(1000);
    expect(c.ok && c.reply.content).toEqual([{ type: 'text', text: 'third' }]);
    expect(fake.calls.map((x) => x.request.effort)).toEqual(['medium', 'low', 'medium']);
    expect(fake.calls[0]?.endpoint).toBe(endpoint);
    expect(fake.remaining).toBe(0);
  });

  it('records each request as it was at call time, not by reference', async () => {
    const messages: Message[] = [{ role: 'user', content: [{ type: 'text', text: 'one' }] }];
    const system = [{ text: 'Rules.' }];
    const tools = [
      { name: 'finish', description: 'End.', inputSchema: { type: 'object' }, strict: true },
    ];
    const fake = new FakeAdapter([{ reply: fakeReply('a') }, { reply: fakeReply('b') }]);
    await fake.call(endpoint, request({ messages, system, tools }));
    messages.push({ role: 'assistant', content: [{ type: 'text', text: 'a' }] });
    messages.push({ role: 'user', content: [{ type: 'text', text: 'two' }] });
    system.push({ text: 'More rules.' });
    tools.pop();
    await fake.call(endpoint, request({ messages, system, tools }));
    expect(fake.calls[0]?.request.messages).toHaveLength(1);
    expect(fake.calls[0]?.request.system).toHaveLength(1);
    expect(fake.calls[0]?.request.tools).toHaveLength(1);
    expect(fake.calls[1]?.request.messages).toHaveLength(3);
  });

  it('records a deep copy, so a message changed in place later does not change call 1', async () => {
    const content: { type: 'text'; text: string }[] = [{ type: 'text', text: 'one' }];
    const messages: Message[] = [{ role: 'user', content }];
    const schema: Record<string, unknown> = { type: 'object' };
    const tools = [{ name: 'finish', description: 'End.', inputSchema: schema, strict: true }];
    const controller = new AbortController();
    const fake = new FakeAdapter([{ reply: fakeReply('a') }]);
    await fake.call(
      endpoint,
      request({ messages, tools: tools as WireRequest['tools'], signal: controller.signal }),
    );
    content.push({ type: 'text', text: 'two' });
    schema.required = ['x'];
    const recorded = fake.calls[0]?.request;
    expect(recorded?.messages[0]).toEqual({
      role: 'user',
      content: [{ type: 'text', text: 'one' }],
    });
    expect(recorded?.tools[0]?.inputSchema).toEqual({ type: 'object' });
    expect(recorded?.signal).toBe(controller.signal);
  });

  it('rejects a call past the end of its script', async () => {
    const fake = new FakeAdapter([]);
    await expect(fake.call(endpoint, request())).rejects.toThrow(/no scripted step/);
  });

  it('rejects a deadline that is not a finite instant, as a bug in the test', async () => {
    for (const deadlineAt of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const fake = new FakeAdapter([{ reply: fakeReply('hi'), delayMs: 5 }]);
      await expect(fake.call(endpoint, request({ deadlineAt }))).rejects.toThrow(/deadline/);
    }
  });

  it('ends a delayed call as aborted when the signal fires', async () => {
    const fake = new FakeAdapter([{ reply: fakeReply('late'), delayMs: 5000 }]);
    const controller = new AbortController();
    const started = Date.now();
    const pending = fake.call(endpoint, request({ signal: controller.signal }));
    setTimeout(() => controller.abort(), 20);
    const result = await pending;
    expect(!result.ok && result.failure.kind).toBe('aborted');
    expect(!result.ok && result.failure.countsForBreaker).toBe(false);
    expect(!result.ok && result.failure.usage).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('waits out a delay of 2^31 ms or more instead of firing at once', async () => {
    const fake = new FakeAdapter([{ reply: fakeReply('late'), delayMs: 2 ** 32 }]);
    const controller = new AbortController();
    const deadlineAt = Date.now() + 2 ** 33;
    const pending = fake.call(endpoint, request({ signal: controller.signal, deadlineAt }));
    setTimeout(() => controller.abort(), 50);
    const result = await pending;
    expect(!result.ok && result.failure.kind).toBe('aborted');
  });

  it('ends at once on a signal aborted before the call', async () => {
    const controller = new AbortController();
    controller.abort();
    const fake = new FakeAdapter([{ reply: fakeReply('never') }]);
    const result = await fake.call(endpoint, request({ signal: controller.signal }));
    expect(!result.ok && result.failure.kind).toBe('aborted');
  });

  it('ends a call that outlasts its deadline as a timeout, at the deadline', async () => {
    const fake = new FakeAdapter([
      { reply: fakeReply('late'), delayMs: 5000 },
      { reply: fakeReply('never') },
    ]);
    const started = Date.now();
    const late = await fake.call(endpoint, request({ deadlineAt: started + 30 }));
    expect(!late.ok && late.failure.kind).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(1000);
    const passed = await fake.call(endpoint, request({ deadlineAt: started - 1 }));
    expect(!passed.ok && passed.failure.kind).toBe('timeout');
  });

  it('replies after its delay within the deadline', async () => {
    const fake = new FakeAdapter([{ reply: fakeReply('ok'), delayMs: 10 }]);
    const result = await fake.call(endpoint, request());
    expect(result.ok).toBe(true);
  });
});

describe('fakeReply', () => {
  it('carries usage and a stop outcome that matches its content', () => {
    const text = fakeReply('done');
    expect(text.stop).toEqual({ kind: 'end_turn' });
    expect(text.finishReasons).toEqual(['end_turn']);
    expect(text.usage['gen_ai.usage.input_tokens']).toBe(100);
    expect(text.usage['gen_ai.usage.output_tokens']).toBe(20);
    const call = fakeReply([toolCall('call_1', 'search_products', '{"query":"kindle"}')]);
    expect(call.stop).toEqual({ kind: 'tool_use' });
    expect(call.finishReasons).toEqual(['tool_use']);
  });

  it('matches the finish reasons to an overridden stop outcome', () => {
    const truncated = fakeReply('1 2 3', {
      stop: { kind: 'truncated', limit: 'max_output_tokens' },
    });
    expect(truncated.stop.kind).toBe('truncated');
    expect(truncated.finishReasons).toEqual(['truncated']);
    const refusal = fakeReply('', {
      stop: { kind: 'refusal', category: 'cyber', explanation: null },
    });
    expect(refusal.finishReasons).toEqual(['refusal']);
    const given = fakeReply('x', { stop: { kind: 'end_turn' }, finishReasons: ['stop'] });
    expect(given.finishReasons).toEqual(['stop']);
  });
});
