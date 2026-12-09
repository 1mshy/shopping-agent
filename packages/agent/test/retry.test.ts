// Retries and the circuit breaker (S§5.7 "Reliability", failure.ts): a failure is retried only if
// its kind says so, inside the deadline, honouring retry-after, with bounded attempts and backoff
// on the injected clock; the breaker hears once per call.
import { type WireAdapter, wireFailure } from '@agentic-dasher/llm';
import { FakeAdapter, fakeReply } from '@agentic-dasher/llm/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BREAKER_TIMEOUT_MIN_MS,
  type Clock,
  runAgent,
  startRun,
  systemClock,
} from '../src/index.ts';
import {
  agentOptions,
  budget,
  callSpec,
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
    const endpoint = endpointFor(fake, { role: 'judge' });
    const run = startRun({ type: 'fast_search', budget: budget({ deadlineMs: 10_000 }) });
    const result = await drive(run.call(callSpec(endpoint)));
    run.end('completed');
    expect(fake.calls).toHaveLength(1);
    expect(Date.now() - T0).toBe(9500);
    expect(result).toMatchObject({ kind: 'failed', failure: { kind: 'overloaded' } });
    expect(endpoint.breaker.log).toEqual(['failure:overloaded']);
  });

  it('stops retrying when the money left cannot cover another attempt', async () => {
    const dry = startRun({ type: 'fast_search', budget: budget() });
    await drive(dry.call(callSpec(endpointFor(new FakeAdapter([{ reply: fakeReply('x') }])))));
    dry.end('completed');
    const r = eventsOf(dry.events, 'model_call')[0]?.attempts[0]?.reservation;
    const cap = r?.source === 'settings' ? r.amountNanos : 0;
    const fake = new FakeAdapter([
      { failure: wireFailure('overloaded', { status: 529 }) },
      { reply: fakeReply('never sent') },
    ]);
    const run = startRun({
      type: 'fast_search',
      budget: budget({ maxSpend: { amountNanos: cap, currency: 'USD' } }),
    });
    const result = await drive(run.call(callSpec(endpointFor(fake))));
    const totals = run.end('completed');
    expect(result).toEqual({ kind: 'budget', budget: 'spend' });
    expect(fake.calls).toHaveLength(1);
    expect(totals.budgetHits).toEqual(['spend']);
    expect(totals.cost.source === 'settings' && totals.cost.amountNanos).toBe(cap);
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

  it('hears nothing of a call cancelled during the wait before a retry', async () => {
    const controller = new AbortController();
    const fake = new FakeAdapter([
      { failure: wireFailure('server_error', { status: 500 }) },
      { reply: fakeReply('never sent') },
    ]);
    const endpoint = endpointFor(fake);
    const pending = runAgent(agentOptions(endpoint, { signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    const result = await drive(pending);
    expect(result.status).toBe('cancelled');
    expect(fake.calls).toHaveLength(1);
    expect(endpoint.breaker.log).toEqual([]);
  });

  it.each(['network', 'timeout', 'server_error'] as const)(
    'hears nothing of a cancelled call an adapter ended as %s',
    async (kind) => {
      const controller = new AbortController();
      // An adapter that reports the abort as something else.
      const adapter: WireAdapter = {
        wire: 'chat_completions',
        call: (_endpoint, request) =>
          new Promise((resolve) => {
            request.signal.addEventListener('abort', () =>
              resolve({ ok: false, failure: wireFailure(kind) }),
            );
          }),
      };
      const endpoint = { ...endpointFor(new FakeAdapter()), adapter };
      const pending = runAgent(agentOptions(endpoint, { signal: controller.signal }));
      await vi.advanceTimersByTimeAsync(30_000);
      controller.abort();
      const result = await drive(pending);
      expect(result.status).toBe('cancelled');
      expect(eventsOf(result.events, 'model_call')[0]?.failure?.kind).toBe(kind);
      expect(endpoint.breaker.log).toEqual([]);
    },
  );

  it('hears nothing of calls the run deadline cut, however many', async () => {
    const fake = new FakeAdapter([
      { reply: fakeReply('a'), delayMs: 10_000 },
      { reply: fakeReply('b'), delayMs: 10_000 },
      { reply: fakeReply('c'), delayMs: 10_000 },
    ]);
    const endpoint = endpointFor(fake, { role: 'judge' });
    const run = startRun({ type: 'fast_search', budget: budget({ deadlineMs: 3000 }) });
    const spec = callSpec(endpoint);
    const results = await drive(Promise.all([run.call(spec), run.call(spec), run.call(spec)]));
    run.end('completed');
    expect(results).toEqual([
      { kind: 'budget', budget: 'deadline' },
      { kind: 'budget', budget: 'deadline' },
      { kind: 'budget', budget: 'deadline' },
    ]);
    expect(endpoint.breaker.log).toEqual([]);
  });

  it('hears nothing of a call that ended as the run deadline, however long it ran', async () => {
    const fake = new FakeAdapter([{ reply: fakeReply('never'), delayMs: 60_000 }]);
    const endpoint = endpointFor(fake, { role: 'judge' });
    const run = startRun({ type: 'fast_search', budget: budget({ deadlineMs: 30_000 }) });
    const result = await drive(run.call(callSpec(endpoint)));
    run.end('completed');
    expect(result).toEqual({ kind: 'budget', budget: 'deadline' });
    expect(Date.now() - T0).toBe(30_000);
    expect(endpoint.breaker.log).toEqual([]);
  });

  it('counts a timeout only after the attempt ran the per-call limit or 20 s, whichever is less', async () => {
    expect(BREAKER_TIMEOUT_MIN_MS).toBe(20_000);
    const cases = [
      // No per-call limit: the adapter's own timeout after 25 s counts, after 5 s it does not.
      { perCallMs: null, delayMs: 25_000, log: ['failure:timeout'] },
      { perCallMs: null, delayMs: 5000, log: [] },
      // A 5 s per-call limit that cuts a black-holed endpoint counts.
      { perCallMs: 5000, delayMs: 60_000, log: ['failure:timeout'] },
      // A 30 s per-call limit: 20 s is enough.
      { perCallMs: 30_000, delayMs: 20_000, log: ['failure:timeout'] },
      { perCallMs: 30_000, delayMs: 19_999, log: [] },
    ] as const;
    for (const { perCallMs, delayMs, log } of cases) {
      const fake = new FakeAdapter([{ failure: wireFailure('timeout'), delayMs }]);
      const endpoint = endpointFor(fake, { role: 'judge' });
      const run = startRun({ type: 'fast_search', budget: budget(), perCallMs });
      const result = await drive(run.call(callSpec(endpoint)));
      run.end('completed');
      expect(result).toMatchObject({ kind: 'failed', failure: { kind: 'timeout' } });
      expect(endpoint.breaker.log).toEqual(log);
    }
  });

  it('does not count a timeout of a retry squeezed into what was left of the per-call limit', async () => {
    const fake = new FakeAdapter([
      { failure: wireFailure('server_error', { status: 500 }), delayMs: 18_000 },
      { reply: fakeReply('late'), delayMs: 10_000 },
    ]);
    const endpoint = endpointFor(fake, { role: 'judge' });
    const run = startRun({ type: 'fast_search', budget: budget(), perCallMs: 20_000 });
    const result = await drive(run.call(callSpec(endpoint)));
    run.end('completed');
    // The retry started at 19 s and was cut at 20 s: one second is no sign of a slow endpoint.
    expect(result).toMatchObject({ kind: 'failed', failure: { kind: 'timeout' } });
    expect(fake.calls).toHaveLength(2);
    expect(endpoint.breaker.log).toEqual([]);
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
