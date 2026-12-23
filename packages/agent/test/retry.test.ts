// Retries and the circuit breaker (S§5.7 "Reliability", failure.ts): a failure is retried only if
// its kind says so, inside the deadline, honouring retry-after, with bounded attempts and backoff
// on the injected clock; the breaker hears once per call.
import { type WireAdapter, wireFailure } from '@agentic-dasher/llm';
import { FakeAdapter, fakeReply } from '@agentic-dasher/llm/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ADAPTER_GRACE_MS,
  BREAKER_TIMEOUT_MIN_MS,
  type Clock,
  runAgent,
  startRun,
  systemClock,
} from '../src/index.ts';
import {
  agentOptions,
  budget,
  callEcho,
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

  it('gives the breaker the status of the attempt it reports, null when no answer came', async () => {
    for (const [failure, heard, delayMs = 0] of [
      [wireFailure('network'), ['network', null]],
      [wireFailure('network', { status: 200 }), ['network', 200]],
      [wireFailure('server_error', { status: 500 }), ['server_error', 500]],
      // It ends at the run's deadline: a timeout, of a server that had answered.
      [wireFailure('network', { status: 200 }), ['timeout', 200], 48_000],
    ] as const) {
      const attempt = { failure, delayMs };
      const endpoint = endpointFor(new FakeAdapter([attempt, attempt, attempt]));
      const reports: unknown[] = [];
      endpoint.breaker.recordFailure = (...report: unknown[]) => void reports.push(report);
      await drive(runAgent(agentOptions(endpoint)));
      expect(reports).toEqual([heard]);
    }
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

  it('hears the 500 of a call cancelled during the wait before a retry', async () => {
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
    // The 500 came before the cancel: it is evidence about the endpoint.
    expect(endpoint.breaker.log).toEqual(['failure:server_error']);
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

  it('hears a timeout from a call the run deadline cut after it ran 20 s or more', async () => {
    for (const [deadlineMs, log] of [
      [30_000, ['failure:timeout']],
      [20_000, ['failure:timeout']],
      [19_990, []],
    ] as const) {
      const fake = new FakeAdapter([{ reply: fakeReply('never'), delayMs: 60_000 }]);
      const endpoint = endpointFor(fake, { role: 'judge' });
      const run = startRun({ type: 'fast_search', budget: budget({ deadlineMs }) });
      const started = Date.now();
      const result = await drive(run.call(callSpec(endpoint)));
      run.end('completed');
      expect(result).toEqual({ kind: 'budget', budget: 'deadline' });
      expect(Date.now() - started).toBe(deadlineMs);
      expect(endpoint.breaker.log).toEqual(log);
    }
  });

  it('hears a timeout from a loop whose endpoint never answers, with no per-call limit', async () => {
    // A chat run of 90 s: the normal call hangs to the work deadline (75 s), the final call to 90 s.
    const fake = new FakeAdapter([
      { reply: fakeReply('never'), delayMs: 10_000_000 },
      { reply: fakeReply('never'), delayMs: 10_000_000 },
    ]);
    const endpoint = endpointFor(fake);
    const result = await drive(
      runAgent(agentOptions(endpoint, { budget: budget({ deadlineMs: 90_000 }) })),
    );
    expect(fake.calls.map((c) => c.request.deadlineAt - T0)).toEqual([75_000, 90_000]);
    expect(result.budgetHits).toEqual(['deadline']);
    expect(result.outcome).toMatchObject({ kind: 'finisher', finalCall: 'failed' });
    // The 75 s call is evidence of a dead endpoint; the 15 s final call is too short to be.
    expect(endpoint.breaker.log).toEqual(['failure:timeout']);
  });

  it('keeps the evidence of earlier attempts when the last one was cut short', async () => {
    const fake = new FakeAdapter([
      { failure: wireFailure('overloaded', { status: 529 }) },
      { failure: wireFailure('overloaded', { status: 529 }) },
      { reply: fakeReply('late'), delayMs: 100_000 },
    ]);
    const endpoint = endpointFor(fake, { role: 'judge' });
    const run = startRun({ type: 'fast_search', budget: budget({ deadlineMs: 10_000 }) });
    const result = await drive(run.call(callSpec(endpoint)));
    run.end('completed');
    expect(result).toEqual({ kind: 'budget', budget: 'deadline' });
    expect(fake.calls).toHaveLength(3);
    expect(endpoint.breaker.log).toEqual(['failure:overloaded']);
  });

  it.each(['network', 'bad_request', 'aborted'] as const)(
    'takes a %s failure at the deadline as the deadline',
    async (kind) => {
      // An adapter that reports its deadline as another kind of failure.
      const adapter: WireAdapter = {
        wire: 'chat_completions',
        call: (_endpoint, request) =>
          new Promise((resolve) => {
            setTimeout(
              () => resolve({ ok: false, failure: wireFailure(kind) }),
              request.deadlineAt - Date.now(),
            );
          }),
      };
      const endpoint = { ...endpointFor(new FakeAdapter()), adapter };
      const result = await drive(
        runAgent(agentOptions(endpoint, { budget: budget({ deadlineMs: 50_000 }) })),
      );
      // The normal call ends at the work deadline (40 s) as the deadline, not as a failed run: the
      // final call follows, and ends at the run deadline the same way.
      expect(result.status).toBe('completed');
      expect(result.budgetHits).toEqual(['deadline']);
      expect(eventsOf(result.events, 'model_call').map((e) => e.final)).toEqual([false, true]);
      expect(result.outcome).toMatchObject({
        kind: 'finisher',
        reason: { kind: 'budget', budget: 'deadline' },
        finalCall: 'failed',
      });
      // At its deadline, after 40 s, the first call is a timeout; the final call ran only 10 s.
      expect(endpoint.breaker.log).toEqual(['failure:timeout']);
    },
  );

  it.each([
    [24_000, 'completed', ['failure:timeout']],
    [23_990, 'failed', ['failure:timeout']],
  ] as const)(
    'with a per-call limit of %i ms against a 24 s work deadline, ends %s',
    async (perCallMs, status, log) => {
      const fake = new FakeAdapter([
        { reply: fakeReply('never'), delayMs: 10_000_000 },
        { reply: fakeReply('never'), delayMs: 10_000_000 },
      ]);
      const endpoint = endpointFor(fake);
      const result = await drive(
        runAgent(agentOptions(endpoint, { perCallMs, budget: budget({ deadlineMs: 30_000 }) })),
      );
      // A per-call limit equal to the work deadline is the deadline; an earlier one is a failed call.
      expect(result.status).toBe(status);
      expect(endpoint.breaker.log).toEqual(log);
      expect(fake.calls).toHaveLength(status === 'completed' ? 2 : 1);
    },
  );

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

  it('reports the earlier failure when a retry was squeezed into what was left of the limit', async () => {
    const fake = new FakeAdapter([
      { failure: wireFailure('server_error', { status: 500 }), delayMs: 18_000 },
      { reply: fakeReply('late'), delayMs: 10_000 },
    ]);
    const endpoint = endpointFor(fake, { role: 'judge' });
    const run = startRun({ type: 'fast_search', budget: budget(), perCallMs: 20_000 });
    const result = await drive(run.call(callSpec(endpoint)));
    run.end('completed');
    // The retry started at 19 s and was cut at 20 s: one second is no sign of a slow endpoint,
    // so the 500 before it is the call's evidence.
    expect(result).toMatchObject({ kind: 'failed', failure: { kind: 'timeout' } });
    expect(fake.calls).toHaveLength(2);
    expect(endpoint.breaker.log).toEqual(['failure:server_error']);
  });

  it('ends the run failed when the breaker refuses the final call of a run of one turn', async () => {
    const fake = new FakeAdapter([{ reply: fakeReply('never sent') }]);
    const endpoint = endpointFor(fake);
    endpoint.breaker.open = true;
    const result = await drive(
      runAgent(agentOptions(endpoint, { budget: budget({ maxTurns: 1 }) })),
    );
    expect(fake.calls).toHaveLength(0);
    expect(result.status).toBe('failed');
    expect(result.budgetHits).toEqual(['turns']);
    expect(result.outcome).toEqual({
      kind: 'finisher',
      reason: { kind: 'breaker_open' },
      finalCall: 'not_allowed',
      output: 'finisher:breaker_open',
    });
  });

  it('ends the run failed when the breaker opens before the final call', async () => {
    const fake = new FakeAdapter([{ reply: callEcho('c1', 'a') }, { reply: fakeReply('never') }]);
    const endpoint = endpointFor(fake);
    // Closed for the first call, open from then on.
    endpoint.breaker.isOpen = () => fake.calls.length > 0;
    const result = await drive(
      runAgent(agentOptions(endpoint, { budget: budget({ maxTurns: 2 }) })),
    );
    expect(fake.calls).toHaveLength(1);
    expect(result.status).toBe('failed');
    expect(result.outcome).toEqual({
      kind: 'finisher',
      reason: { kind: 'breaker_open' },
      finalCall: 'not_allowed',
      output: 'finisher:breaker_open',
    });
    expect(result.toolCalls.map((c) => c.content)).toEqual(['echo:a']);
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

describe('a breaker that fails or stalls', () => {
  const unavailable = (events: Parameters<typeof eventsOf>[0]) =>
    eventsOf(events, 'breaker_unavailable').map((e) => `${e.operation}:${e.reason}`);

  it('drops a record that throws, once noted, and the run goes on', async () => {
    const fake = new FakeAdapter([{ reply: callEcho('c1', 'a') }, { reply: fakeReply('done') }]);
    const endpoint = endpointFor(fake);
    endpoint.breaker.recordSuccess = () => {
      throw new Error('breaker store down');
    };
    const result = await drive(runAgent(agentOptions(endpoint)));
    expect(result.status).toBe('completed');
    expect(result.outcome.kind).toBe('answer');
    expect(unavailable(result.events)).toEqual(['record_success:failed']);
  });

  it('drops a failure record that rejects, and still records the budget hit', async () => {
    const fake = new FakeAdapter([
      { failure: wireFailure('overloaded', { status: 529 }), delayMs: 25_000 },
    ]);
    const endpoint = endpointFor(fake, { role: 'judge' });
    endpoint.breaker.recordFailure = () => Promise.reject(new Error('breaker store down'));
    const run = startRun({ type: 'fast_search', budget: budget({ deadlineMs: 25_000 }) });
    const result = await drive(run.call(callSpec(endpoint)));
    const totals = run.end('completed');
    expect(result).toEqual({ kind: 'budget', budget: 'deadline' });
    expect(totals.budgetHits).toEqual(['deadline']);
    expect(unavailable(run.events)).toEqual(['record_failure:failed']);
  });

  it('reads an isOpen that throws as closed', async () => {
    const fake = new FakeAdapter([{ reply: fakeReply('done') }]);
    const endpoint = endpointFor(fake);
    endpoint.breaker.isOpen = () => {
      throw new Error('breaker store down');
    };
    const result = await drive(runAgent(agentOptions(endpoint)));
    expect(fake.calls).toHaveLength(1);
    expect(result.outcome.kind).toBe('answer');
    expect(unavailable(result.events)).toEqual(['is_open:failed']);
  });

  it('stops waiting for a stalled breaker after the grace period', async () => {
    const fake = new FakeAdapter([{ reply: fakeReply('done') }]);
    const endpoint = endpointFor(fake);
    endpoint.breaker.isOpen = () => new Promise<boolean>(() => {});
    endpoint.breaker.recordSuccess = () => new Promise<void>(() => {});
    const result = await drive(runAgent(agentOptions(endpoint)));
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.request.deadlineAt).toBe(T0 + 48_000);
    expect(Date.now() - T0).toBe(2 * ADAPTER_GRACE_MS);
    expect(result.outcome.kind).toBe('answer');
    expect(unavailable(result.events)).toEqual(['is_open:late', 'record_success:late']);
  });

  it('notes each way a breaker failed once a run', async () => {
    const fake = new FakeAdapter([{ reply: fakeReply('a') }, { reply: fakeReply('b') }]);
    const endpoint = endpointFor(fake, { role: 'judge' });
    endpoint.breaker.recordSuccess = () => {
      throw new Error('down');
    };
    const run = startRun({ type: 'fast_search', budget: budget() });
    await drive(Promise.all([run.call(callSpec(endpoint)), run.call(callSpec(endpoint))]));
    run.end('completed');
    expect(unavailable(run.events)).toEqual(['record_success:failed']);
  });

  it('stops waiting for a stalled breaker when the run is cancelled', async () => {
    const controller = new AbortController();
    const fake = new FakeAdapter([{ reply: fakeReply('never sent') }]);
    const endpoint = endpointFor(fake);
    endpoint.breaker.isOpen = () => new Promise<boolean>(() => {});
    const pending = runAgent(agentOptions(endpoint, { signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    const result = await drive(pending);
    expect(Date.now() - T0).toBe(100);
    expect(fake.calls).toHaveLength(0);
    expect(result.status).toBe('cancelled');
  });
});
