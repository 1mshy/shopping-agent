import { UNKNOWN_CAPABILITIES } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import {
  FakeAdapter,
  fakeReply,
  toolCall,
  type WireEndpoint,
  type WireRequest,
  wireFailure,
} from '../src/index.ts';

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

  it('rejects a call past the end of its script', async () => {
    const fake = new FakeAdapter([]);
    await expect(fake.call(endpoint, request())).rejects.toThrow(/no scripted step/);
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
    expect(Date.now() - started).toBeLessThan(1000);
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
    expect(text.usage['gen_ai.usage.input_tokens']).toBe(100);
    expect(text.usage['gen_ai.usage.output_tokens']).toBe(20);
    const call = fakeReply([toolCall('call_1', 'search_products', '{"query":"kindle"}')]);
    expect(call.stop).toEqual({ kind: 'tool_use' });
    const truncated = fakeReply('1 2 3', {
      stop: { kind: 'truncated', limit: 'max_output_tokens' },
    });
    expect(truncated.stop.kind).toBe('truncated');
  });
});
