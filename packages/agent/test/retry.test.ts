// Retries and the circuit breaker (S§5.7 "Reliability", failure.ts): a failure is retried only if
// its kind says so, inside the deadline, honouring retry-after, with bounded attempts and backoff
// on the injected clock; the breaker hears once per call.
import { wireFailure } from '@agentic-dasher/llm';
import { FakeAdapter, fakeReply } from '@agentic-dasher/llm/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Clock, runAgent, startRun, systemClock } from '../src/index.ts';
import {
  agentOptions,
  budget,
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

/**
 * A clock that records its sleeps. Besides backoff, the run sleeps on its clock as a watchdog over
 * each call, until the call's deadline (here about 60 s away); those are left out of `sleeps`.
 */
function recordingClock(): { clock: Clock; sleeps: number[] } {
  const sleeps: number[] = [];
  const clock: Clock = {
    now: () => systemClock.now(),
    sleep: (ms, signal) => {
      if (ms < 30_000) sleeps.push(ms);
      return systemClock.sleep(ms, signal);
    },
  };
  return { clock, sleeps };
}

const waits = (events: Parameters<typeof eventsOf>[0]) =>
  eventsOf(events, 'model_call').map((e) => e.attempts.map((a) => a.waitedMs));

describe('retries', () => {
  it('retries a retryable failure with backoff on the injected clock; a retry is not a turn', async () => {
    const { clock, sleeps } = recordingClock();
    const fake = new FakeAdapter([
      { failure: wireFailure('overloaded', { status: 529 }) },
      { failure: wireFailure('network') },
      { reply: fakeReply('done') },
    ]);
    const endpoint = endpointFor(fake);
    const options = agentOptions(endpoint, {
      clock,
      retry: { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 30_000 },
    });
    const result = await drive(runAgent(options));
    expect(fake.calls).toHaveLength(3);
    expect(sleeps).toEqual([1000, 2000]);
    expect(waits(result.events)).toEqual([[0, 1000, 2000]]);
    expect(Date.now() - T0).toBe(3000);
    expect(result.turns).toBe(1);
    expect(result.status).toBe('completed');
    expect(eventsOf(result.events, 'model_call').map((e) => e.attempts.length)).toEqual([3]);
    expect(endpoint.breaker.log).toEqual(['success']);
  });

  it('honours retry-after when it asks for longer than the backoff', async () => {
    const { clock, sleeps } = recordingClock();
    const fake = new FakeAdapter([
      { failure: wireFailure('rate_limited', { status: 429, retryAfterMs: 7000 }) },
      { reply: fakeReply('done') },
    ]);
    const result = await drive(runAgent(agentOptions(endpointFor(fake), { clock })));
    expect(fake.calls).toHaveLength(2);
    expect(sleeps).toEqual([7000]);
    expect(waits(result.events)).toEqual([[0, 7000]]);
    expect(result.outcome.kind).toBe('answer');
  });

  it('does not retry when retry-after reaches past the deadline', async () => {
    const fake = new FakeAdapter([
      { failure: wireFailure('rate_limited', { status: 429, retryAfterMs: 60_000 }) },
      { reply: fakeReply('never sent') },
    ]);
    const endpoint = endpointFor(fake);
    const options = agentOptions(endpoint, { budget: budget({ deadlineMs: 30_000 }) });
    const result = await drive(runAgent(options));
    expect(fake.calls).toHaveLength(1);
    expect(Date.now() - T0).toBe(0);
    expect(result.status).toBe('failed');
    expect(result.outcome).toMatchObject({
      reason: { kind: 'model_failed', failure: 'rate_limited' },
    });
    // A 429 does not count for the breaker.
    expect(endpoint.breaker.log).toEqual([]);
  });

  it('does not retry a failure whose kind is not retryable', async () => {
    for (const [kind, log] of [
      ['bad_request', []],
      ['auth', ['failure:auth']],
      ['not_found', ['failure:not_found']],
      ['unsupported', []],
    ] as const) {
      const fake = new FakeAdapter([
        { failure: wireFailure(kind) },
        { reply: fakeReply('never sent') },
      ]);
      const endpoint = endpointFor(fake);
      const result = await drive(runAgent(agentOptions(endpoint)));
      expect(fake.calls).toHaveLength(1);
      expect(result.status).toBe('failed');
      expect(endpoint.breaker.log).toEqual(log);
    }
  });

  it('stops after the last attempt and tells the breaker once, by the last attempt kind', async () => {
    const fake = new FakeAdapter([
      { failure: wireFailure('rate_limited', { status: 429 }) },
      { failure: wireFailure('overloaded', { status: 529 }) },
      { failure: wireFailure('server_error', { status: 500 }) },
      { reply: fakeReply('never sent') },
    ]);
    const endpoint = endpointFor(fake);
    const result = await drive(runAgent(agentOptions(endpoint)));
    expect(fake.calls).toHaveLength(3);
    expect(endpoint.breaker.log).toEqual(['failure:server_error']);
    expect(result.outcome).toMatchObject({
      reason: { kind: 'model_failed', failure: 'server_error' },
    });
    // Every attempt was settled, none at zero.
    const attempts = eventsOf(result.events, 'model_call')[0]?.attempts ?? [];
    expect(attempts.map((a) => a.cost.source === 'settings' && a.cost.amountNanos > 0)).toEqual([
      true,
      true,
      true,
    ]);
  });

  it('does not sleep past the deadline between attempts', async () => {
    const fake = new FakeAdapter([
      { failure: wireFailure('overloaded', { status: 529 }), delayMs: 9500 },
      { reply: fakeReply('never sent') },
    ]);
    const options = agentOptions(endpointFor(fake), { budget: budget({ deadlineMs: 10_000 }) });
    const result = await drive(runAgent(options));
    expect(fake.calls).toHaveLength(1);
    expect(Date.now() - T0).toBe(9500);
    expect(result.outcome).toMatchObject({
      reason: { kind: 'model_failed', failure: 'overloaded' },
    });
  });

  it('stops retrying when the money left cannot cover another attempt', async () => {
    const probe = new FakeAdapter([{ reply: fakeReply('x') }]);
    const dry = await drive(runAgent(agentOptions(endpointFor(probe))));
    const r = eventsOf(dry.events, 'model_call')[0]?.attempts[0]?.reservation;
    const cap = r?.source === 'settings' ? r.amountNanos : 0;
    const fake = new FakeAdapter([
      { failure: wireFailure('overloaded', { status: 529 }) },
      { reply: fakeReply('never sent') },
    ]);
    const options = agentOptions(endpointFor(fake), {
      budget: budget({ maxSpend: { amountNanos: cap, currency: 'USD' } }),
    });
    const result = await drive(runAgent(options));
    expect(fake.calls).toHaveLength(1);
    expect(result.budgetHits).toEqual(['spend']);
    expect(result.status).toBe('completed');
    expect(result.cost.source === 'settings' && result.cost.amountNanos).toBe(cap);
  });
});

describe('the breaker', () => {
  it('ends the run through the finisher with no call when the endpoint is open', async () => {
    const fake = new FakeAdapter([{ reply: fakeReply('never sent') }]);
    const endpoint = endpointFor(fake);
    endpoint.breaker.open = true;
    const result = await drive(runAgent(agentOptions(endpoint)));
    expect(fake.calls).toHaveLength(0);
    expect(result.status).toBe('failed');
    expect(result.turns).toBe(0);
    expect(result.outcome).toEqual({
      kind: 'finisher',
      reason: { kind: 'breaker_open' },
      finalCall: 'not_attempted',
      output: 'finisher:breaker_open',
    });
  });

  it('reports success once per call that got a reply, truncated and refused ones included', async () => {
    const fake = new FakeAdapter([
      { reply: fakeReply('cut', { stop: { kind: 'truncated', limit: 'context_window' } }) },
    ]);
    const endpoint = endpointFor(fake);
    await drive(runAgent(agentOptions(endpoint)));
    expect(endpoint.breaker.log).toEqual(['success']);
  });

  it('answers a single call on an open endpoint without calling it', async () => {
    const fake = new FakeAdapter([{ reply: fakeReply('never sent') }]);
    const endpoint = endpointFor(fake, { role: 'planner' });
    endpoint.breaker.open = true;
    const run = startRun({ type: 'fast_search', budget: budget() });
    const result = await drive(
      run.call({
        endpoint,
        promptVersion: 'plan-1',
        system: [{ text: 'Plan.' }],
        messages: USER,
        effort: 'low',
        maxOutputTokens: 300,
      }),
    );
    expect(result).toEqual({ kind: 'breaker_open' });
    expect(fake.calls).toHaveLength(0);
    expect(run.end('completed').turns).toBe(0);
  });
});
