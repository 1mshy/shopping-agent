// Cancellation (S§6, plan Phase 2 exit criteria): the caller's AbortSignal ends the run as
// cancelled, no model call starts after it fires, in-flight work is aborted and settled, and the
// partial state comes back in the same result shape.
import { toolCall, type WireAdapter, wireFailure } from '@agentic-dasher/llm';
import { FakeAdapter, fakeReply } from '@agentic-dasher/llm/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ADAPTER_GRACE_MS, defineTool, foldRun, runAgent, startRun } from '../src/index.ts';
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
  withKey,
} from './helpers.ts';

beforeEach(useFakeClock);
afterEach(() => {
  vi.useRealTimers();
});

describe('an adapter that breaks its contract', () => {
  const hung: WireAdapter = { wire: 'chat_completions', call: () => new Promise(() => {}) };

  it('is given up a grace period after the cancel, settled at its reservation', async () => {
    const controller = new AbortController();
    const endpoint = { ...endpointFor(new FakeAdapter()), adapter: hung };
    const pending = runAgent(agentOptions(endpoint, { signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(1000);
    controller.abort();
    const result = await drive(pending);
    expect(Date.now() - T0).toBe(1000 + ADAPTER_GRACE_MS);
    expect(result.status).toBe('cancelled');
    const call = eventsOf(result.events, 'model_call')[0];
    expect(call?.failure?.kind).toBe('aborted');
    const held = call?.attempts[0]?.reservation;
    expect(call?.cost).toEqual(held);
    expect(held?.source).toBe('settings');
  });

  it('is given up a grace period after its deadline', async () => {
    const endpoint = { ...endpointFor(new FakeAdapter()), adapter: hung };
    const options = agentOptions(endpoint, { budget: budget({ deadlineMs: 10_000 }) });
    const result = await drive(runAgent(options));
    expect(Date.now() - T0).toBe(10_000 + ADAPTER_GRACE_MS);
    expect(result.budgetHits).toEqual(['deadline']);
    expect(result.status).toBe('completed');
  });

  it('that throws fails the call without a retry or a breaker report', async () => {
    const throwing: WireAdapter = {
      wire: 'chat_completions',
      call: () => Promise.reject(new Error('bug')),
    };
    const endpoint = { ...endpointFor(new FakeAdapter()), adapter: throwing };
    const result = await drive(runAgent(agentOptions(endpoint)));
    expect(result.status).toBe('failed');
    expect(result.outcome).toMatchObject({
      reason: { kind: 'model_failed', failure: 'invalid_response' },
    });
    expect(eventsOf(result.events, 'model_call')[0]?.attempts).toHaveLength(1);
    expect(endpoint.breaker.log).toEqual([]);
  });
});

describe('the endpoint key', () => {
  const secret = 'sk-ant-api03-SECRETSECRETSECRET';
  const leaked = (result: { readonly events: Parameters<typeof foldRun>[0] }) => {
    const { record, steps } = foldRun(result.events, {
      runId: 1,
      profileId: 1,
      stepId: (i) => i + 1,
    });
    const text = JSON.stringify([record, steps, result.events]);
    return text.includes('SECRETSE') || text.includes('ECRETSEC');
  };

  it('never reaches an event or the record when an adapter throws with it in its message', async () => {
    const throwing: WireAdapter = {
      wire: 'anthropic_messages',
      call: () => Promise.reject(new Error(`401 for key ${secret}`)),
    };
    const endpoint = withKey({ ...endpointFor(new FakeAdapter()), adapter: throwing }, secret);
    const result = await drive(runAgent(agentOptions(endpoint)));
    const failure = eventsOf(result.events, 'model_call')[0]?.failure;
    expect(failure?.message).toBe('the adapter threw: 401 for key [REDACTED]');
    expect(leaked(result)).toBe(false);
  });

  it('is scrubbed from a failure an adapter returned without scrubbing it', async () => {
    const careless: WireAdapter = {
      wire: 'chat_completions',
      call: async () => ({
        ok: false,
        failure: wireFailure('auth', {
          status: 401,
          message: `bad key ${secret}`,
          providerErrorType: secret,
          providerErrorCode: secret,
          requestId: secret,
        }),
      }),
    };
    const endpoint = withKey({ ...endpointFor(new FakeAdapter()), adapter: careless }, secret);
    const result = await drive(runAgent(agentOptions(endpoint)));
    expect(result.outcome).toMatchObject({ reason: { kind: 'model_failed', failure: 'auth' } });
    expect(eventsOf(result.events, 'model_call')[0]?.failure?.message).toBe('bad key [REDACTED]');
    expect(leaked(result)).toBe(false);
  });

  it('is scrubbed from a tool result before the model, an event or the record sees it', async () => {
    const nested = defineTool({
      definition: {
        name: 'nested',
        description: 'x',
        inputSchema: { type: 'object' },
        strict: false,
      },
      schema: z.object({}),
      execute: () => {
        throw new Error(`an inner model call failed for key ${secret}`);
      },
    });
    const fake = new FakeAdapter([
      { reply: fakeReply([toolCall('n1', 'nested', '{}')]) },
      { reply: fakeReply('done') },
    ]);
    const endpoint = withKey(endpointFor(fake), secret);
    const result = await drive(runAgent(agentOptions(endpoint, { tools: [nested] })));
    expect(result.toolCalls[0]?.content).toContain('[REDACTED]');
    expect(JSON.stringify(fake.calls[1]?.request.messages)).not.toContain('SECRETSE');
    expect(JSON.stringify(result.transcript)).not.toContain('SECRETSE');
    expect(leaked(result)).toBe(false);
  });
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
