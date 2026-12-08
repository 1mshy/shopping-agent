// Cancellation (S§6, plan Phase 2 exit criteria): the caller's AbortSignal ends the run as
// cancelled, no model call starts after it fires, in-flight work is aborted and settled, and the
// partial state comes back in the same result shape.
import { toolCall } from '@agentic-dasher/llm';
import { FakeAdapter, fakeReply } from '@agentic-dasher/llm/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineTool, runAgent, startRun } from '../src/index.ts';
import {
  agentOptions,
  attemptCosts,
  budget,
  callEcho,
  drive,
  endpointFor,
  eventsOf,
  T0,
  USER,
  useFakeClock,
} from './helpers.ts';

beforeEach(useFakeClock);
afterEach(() => {
  vi.useRealTimers();
});

describe('cancellation', () => {
  it('makes no call when the signal fired before the run', async () => {
    const controller = new AbortController();
    controller.abort();
    const fake = new FakeAdapter([{ reply: fakeReply('never sent') }]);
    const options = agentOptions(endpointFor(fake), { signal: controller.signal });
    const result = await drive(runAgent(options));
    expect(fake.calls).toHaveLength(0);
    expect(result.status).toBe('cancelled');
    expect(result.outcome).toEqual({
      kind: 'finisher',
      reason: { kind: 'cancelled' },
      finalCall: 'not_attempted',
      output: 'finisher:cancelled',
    });
  });

  it('aborts the call in flight, settles it at its failed-call cost and starts no other', async () => {
    const controller = new AbortController();
    const fake = new FakeAdapter([
      { reply: callEcho('c1', 'a') },
      { reply: callEcho('c2', 'b'), delayMs: 5000 },
      { reply: fakeReply('never sent') },
      { reply: fakeReply('never sent') },
    ]);
    const endpoint = endpointFor(fake);
    const pending = runAgent(agentOptions(endpoint, { signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(fake.calls).toHaveLength(2);
    controller.abort();
    const result = await drive(pending);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fake.calls).toHaveLength(2);
    expect(fake.remaining).toBe(2);
    expect(Date.now() - T0).toBe(61_000);
    expect(result.status).toBe('cancelled');
    expect(result.turns).toBe(2);
    // The aborted call reported no usage: it settles at its full reservation.
    const second = eventsOf(result.events, 'model_call')[1];
    expect(second?.failure?.kind).toBe('aborted');
    expect(attemptCosts(result.events)[1]).toEqual([
      second?.attempts[0]?.reservation.source === 'settings'
        ? second.attempts[0].reservation.amountNanos
        : -1,
    ]);
    // Partial state: the first turn's tool result is there for the finisher.
    expect(result.toolCalls.map((c) => c.content)).toEqual(['echo:a']);
    expect(endpoint.breaker.log).toEqual(['success']);
    expect(result.events.at(-1)?.type).toBe('run_ended');
  });

  it('aborts a tool in flight and starts no further call', async () => {
    const controller = new AbortController();
    let toolSignal: AbortSignal | null = null;
    const waits = defineTool({
      definition: {
        name: 'waits',
        description: 'Waits.',
        inputSchema: { type: 'object' },
        strict: false,
      },
      schema: z.object({}),
      execute: async (_args, context) => {
        toolSignal = context.signal;
        controller.abort();
        await new Promise((resolve) => setTimeout(resolve, 30_000));
        return 'late';
      },
    });
    const fake = new FakeAdapter([
      { reply: fakeReply([toolCall('w1', 'waits', '{}')]) },
      { reply: fakeReply('never sent') },
    ]);
    const options = agentOptions(endpointFor(fake), { tools: [waits], signal: controller.signal });
    const result = await drive(runAgent(options));
    expect(fake.calls).toHaveLength(1);
    expect(result.status).toBe('cancelled');
    expect((toolSignal as AbortSignal | null)?.aborted).toBe(true);
    expect(result.toolCalls[0]).toMatchObject({ callId: 'w1', isError: true });
    expect(Date.now() - T0).toBeLessThan(30_000);
    const started = eventsOf(result.events, 'step_started').length;
    const ended =
      eventsOf(result.events, 'model_call').length + eventsOf(result.events, 'tool_call').length;
    expect(ended).toBe(started);
  });

  it('cancels a single call and ends its run as cancelled', async () => {
    const controller = new AbortController();
    const fake = new FakeAdapter([{ reply: fakeReply('late'), delayMs: 5000 }]);
    const run = startRun({ type: 'fast_search', budget: budget(), signal: controller.signal });
    const pending = run.call({
      endpoint: endpointFor(fake, { role: 'judge' }),
      promptVersion: 'judge-1',
      system: [{ text: 'Judge.' }],
      messages: USER,
      effort: 'low',
      maxOutputTokens: 300,
    });
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    expect(await drive(pending)).toEqual({ kind: 'cancelled' });
    const after = run.call({
      endpoint: endpointFor(fake, { role: 'judge' }),
      promptVersion: 'judge-1',
      system: [{ text: 'Judge.' }],
      messages: USER,
      effort: 'low',
      maxOutputTokens: 300,
    });
    expect(await drive(after)).toEqual({ kind: 'cancelled' });
    expect(fake.calls).toHaveLength(1);
    expect(run.end('completed').status).toBe('cancelled');
  });
});
