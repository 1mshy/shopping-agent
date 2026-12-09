// The four required budgets (S§2.6, S§5.7): each stops the loop at the call the code says, before
// that call is sent. Every count of adapter calls below is exact.

import { wireFailure } from '@agentic-dasher/llm';
import { FakeAdapter, fakeReply } from '@agentic-dasher/llm/testing';
import type { RunBudget } from '@agentic-dasher/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type AgentOptions, runAgent, startRun } from '../src/index.ts';
import {
  agentOptions,
  attemptCosts,
  budget,
  callEcho,
  callSpec,
  drive,
  endpointFor,
  eventsOf,
  NANOS_PER_TOKEN,
  PRICES,
  REPLY_COST,
  T0,
  USER,
  usage,
  useFakeClock,
} from './helpers.ts';

beforeEach(useFakeClock);
afterEach(() => {
  vi.useRealTimers();
});

describe('required budgets', () => {
  it('refuses to start a run whose budget is missing or out of range', () => {
    const { maxSpend: _, ...noSpend } = budget();
    const bad = [noSpend, budget({ deadlineMs: 0 }), budget({ maxTurns: 0 })];
    for (const b of bad) {
      expect(() => startRun({ type: 'chat', budget: b as RunBudget })).toThrow();
    }
  });

  it('takes the deadline from the run start on its clock', () => {
    const run = startRun({ type: 'chat', budget: budget({ deadlineMs: 5000 }) });
    expect(run.deadlineAt).toBe(T0 + 5000);
    run.end('completed');
  });
});

describe('turns', () => {
  it('keeps the last turn for the tool-less final call, and never passes maxTurns', async () => {
    const fake = new FakeAdapter([
      { reply: callEcho('c1', 'a') },
      { reply: callEcho('c2', 'b') },
      { reply: fakeReply('The best of what I found.') },
      { reply: fakeReply('never sent') },
    ]);
    const options = agentOptions(endpointFor(fake), { budget: budget({ maxTurns: 3 }) });
    const result = await drive(runAgent(options));
    expect(fake.calls).toHaveLength(3);
    expect(fake.remaining).toBe(1);
    expect(fake.calls[2]?.request.tools).toEqual([]);
    expect(result.turns).toBe(3);
    expect(result.status).toBe('completed');
    expect(result.budgetHits).toEqual(['turns']);
    expect(result.outcome.kind === 'answer' && result.outcome.forced).toBe(true);
    expect(eventsOf(result.events, 'forced_finish').map((e) => e.reason)).toEqual([
      { kind: 'budget', budget: 'turns' },
    ]);
    expect(result.toolCalls.map((c) => c.content)).toEqual(['echo:a', 'echo:b']);
  });

  it('finishes deterministically when the final call of the last turn does not answer', async () => {
    const fake = new FakeAdapter([
      { reply: callEcho('c1', 'a') },
      { reply: callEcho('c2', 'b') },
      { reply: fakeReply('never sent') },
    ]);
    const options = agentOptions(endpointFor(fake), { budget: budget({ maxTurns: 2 }) });
    const result = await drive(runAgent(options));
    expect(fake.calls).toHaveLength(2);
    expect(result.outcome).toEqual({
      kind: 'finisher',
      reason: { kind: 'budget', budget: 'turns' },
      finalCall: 'tool_call',
      output: 'finisher:budget',
    });
  });

  it('with one turn, makes only the tool-less final call', async () => {
    const fake = new FakeAdapter([{ reply: fakeReply('A short answer.') }]);
    const endpoint = endpointFor(fake, { capabilities: { supportsToolChoiceNone: 'yes' } });
    const result = await drive(
      runAgent(agentOptions(endpoint, { budget: budget({ maxTurns: 1 }) })),
    );
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.request.toolChoice).toEqual({ type: 'none' });
    expect(result.turns).toBe(1);
    expect(result.budgetHits).toEqual(['turns']);
    expect(result.outcome.kind === 'answer' && result.outcome.forced).toBe(true);
  });

  it('ends with the reply when the model answers within the cap', async () => {
    const fake = new FakeAdapter([{ reply: callEcho('c1', 'a') }, { reply: fakeReply('done') }]);
    const options = agentOptions(endpointFor(fake), { budget: budget({ maxTurns: 3 }) });
    const result = await drive(runAgent(options));
    expect(fake.calls).toHaveLength(2);
    expect(result.budgetHits).toEqual([]);
    expect(result.outcome.kind).toBe('answer');
    expect(result.outcome.kind === 'answer' && result.outcome.forced).toBe(false);
  });
});

describe('deadline', () => {
  it('keeps the last fifth of the deadline for the final call, which it then makes', async () => {
    const fake = new FakeAdapter([
      { reply: callEcho('c1', 'a'), delayMs: 5000 },
      { reply: callEcho('c2', 'b'), delayMs: 5000 },
      { reply: fakeReply('What I found so far.'), delayMs: 500 },
      { reply: fakeReply('never sent') },
    ]);
    const endpoint = endpointFor(fake);
    const options = agentOptions(endpoint, { budget: budget({ deadlineMs: 10_000 }) });
    const result = await drive(runAgent(options));
    expect(fake.calls).toHaveLength(3);
    // Normal calls work to 8 s; the second is cut there, and the final call has until 10 s.
    expect(fake.calls.map((c) => c.request.deadlineAt - T0)).toEqual([8000, 8000, 10_000]);
    expect(fake.calls[2]?.request.tools).toEqual([]);
    expect(Date.now() - T0).toBe(8500);
    expect(result.budgetHits).toEqual(['deadline']);
    expect(result.status).toBe('completed');
    expect(result.outcome.kind === 'answer' && result.outcome.forced).toBe(true);
    // The cut call is settled at its reservation, never at zero, and the breaker hears nothing.
    const costs = attemptCosts(result.events);
    expect(costs[1]?.[0]).toBeGreaterThan(0);
    expect(endpoint.breaker.log).toEqual(['success', 'success']);
  });

  it('keeps at most 15 s, or what finalCallMs says', async () => {
    for (const [deadlineMs, finalCallMs, expected] of [
      [300_000, undefined, 285_000],
      [60_000, undefined, 48_000],
      [60_000, 5000, 55_000],
      [60_000, 0, 60_000],
    ] as const) {
      const fake = new FakeAdapter([{ reply: fakeReply('done') }]);
      const options = agentOptions(endpointFor(fake), {
        budget: budget({ deadlineMs }),
        ...(finalCallMs === undefined ? {} : { finalCallMs }),
      });
      await drive(runAgent(options));
      expect(fake.calls[0]?.request.deadlineAt).toBe(Date.now() + expected);
    }
  });

  it('refuses a finalCallMs that is not a whole number below the deadline', async () => {
    for (const finalCallMs of [-1, 1.5, 10_000, 20_000]) {
      const fake = new FakeAdapter([{ reply: fakeReply('never sent') }]);
      const options = agentOptions(endpointFor(fake), {
        budget: budget({ deadlineMs: 10_000 }),
        finalCallMs,
      });
      await expect(runAgent(options)).rejects.toThrow(/finalCallMs/);
      expect(fake.calls).toHaveLength(0);
    }
  });

  it('cuts the final call at the deadline itself and starts nothing after it', async () => {
    const fake = new FakeAdapter([
      { reply: callEcho('c1', 'a'), delayMs: 7900 },
      { reply: fakeReply('late'), delayMs: 5000 },
      { reply: fakeReply('later'), delayMs: 5000 },
      { reply: fakeReply('never sent') },
    ]);
    const endpoint = endpointFor(fake);
    const options = agentOptions(endpoint, { budget: budget({ deadlineMs: 10_000 }) });
    const result = await drive(runAgent(options));
    // Call 1 ends at 7.9 s and its tool runs; call 2 is cut at 8 s; the final call at 10 s.
    expect(fake.calls).toHaveLength(3);
    expect(fake.calls.map((c) => c.request.deadlineAt - T0)).toEqual([8000, 8000, 10_000]);
    expect(Date.now() - T0).toBe(10_000);
    expect(result.budgetHits).toEqual(['deadline']);
    // The final call was sent, so it failed rather than was not allowed.
    expect(result.outcome).toMatchObject({ kind: 'finisher', finalCall: 'failed' });
    expect(endpoint.breaker.log).toEqual(['success']);
  });

  it('bounds each call by the per-call limit of the run type, retries included', async () => {
    const fake = new FakeAdapter([
      { failure: wireFailure('overloaded', { status: 529 }), delayMs: 15_000 },
      { reply: fakeReply('late'), delayMs: 10_000 },
    ]);
    const endpoint = endpointFor(fake);
    const options = agentOptions(endpoint, { perCallMs: 20_000 });
    const result = await drive(runAgent(options));
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[0]?.request.deadlineAt).toBe(T0 + 20_000);
    expect(fake.calls[1]?.request.deadlineAt).toBe(T0 + 20_000);
    expect(Date.now() - T0).toBe(20_000);
    expect(result.status).toBe('failed');
    expect(result.outcome).toMatchObject({
      kind: 'finisher',
      reason: { kind: 'model_failed', failure: 'timeout' },
    });
    expect(result.budgetHits).toEqual([]);
    // The retry that timed out had run 4 s of the 20 s limit, which is no evidence: the overloaded
    // first attempt is (retry.test.ts).
    expect(endpoint.breaker.log).toEqual(['failure:overloaded']);
  });
});

describe('input tokens', () => {
  it('starts no normal call once the cumulative input reaches the cap, then forces a finish', async () => {
    const fake = new FakeAdapter([
      { reply: callEcho('c1', 'a') },
      { reply: callEcho('c2', 'b') },
      { reply: callEcho('c3', 'c') },
      { reply: fakeReply('my summary') },
      { reply: fakeReply('never sent') },
    ]);
    const endpoint = endpointFor(fake, { capabilities: { supportsToolChoiceNone: 'yes' } });
    const options = agentOptions(endpoint, { budget: budget({ maxInputTokens: 250 }) });
    const result = await drive(runAgent(options));
    // 0, 100 and 200 are below 250; at 300 the fourth call is the tool-less final call.
    expect(fake.calls).toHaveLength(4);
    expect(result.budgetHits).toEqual(['input_tokens']);
    expect(result.status).toBe('completed');
    expect(result.outcome.kind === 'answer' && result.outcome.forced).toBe(true);
    const final = fake.calls[3]?.request;
    expect(final?.toolChoice).toEqual({ type: 'none' });
    expect(final?.tools).toHaveLength(1);
    expect(result.usage['gen_ai.usage.input_tokens']).toBe(400);
  });

  it('sends no tools at all on the final call where tool choice none is not known to work', async () => {
    const fake = new FakeAdapter([{ reply: callEcho('c1', 'a') }, { reply: fakeReply('sum') }]);
    const options = agentOptions(endpointFor(fake), { budget: budget({ maxInputTokens: 100 }) });
    const result = await drive(runAgent(options));
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[1]?.request.tools).toEqual([]);
    expect(result.outcome.kind === 'answer' && result.outcome.forced).toBe(true);
  });

  it('counts the input of a reply that reported none at the reservation bound', async () => {
    const fake = new FakeAdapter([
      { reply: callEcho('c1', 'a', { usage: usage(null, 20) }) },
      { reply: fakeReply('never sent') },
    ]);
    const options = agentOptions(endpointFor(fake), {
      budget: budget({ maxInputTokens: 2000, maxTurns: 1 }),
    });
    const result = await drive(runAgent(options));
    expect(fake.calls).toHaveLength(1);
    expect(result.inputTokensCharged).toBeGreaterThanOrEqual(2000);
  });
});

describe('spend', () => {
  /** The reservation of each attempt of each call in nano-units, from a run's events. */
  function reservations(events: Parameters<typeof attemptCosts>[0]): (number | null)[][] {
    return eventsOf(events, 'model_call').map((e) =>
      e.attempts.map((a) => (a.reservation.source === 'none' ? null : a.reservation.amountNanos)),
    );
  }

  /**
   * What the first call of a run with these options reserves: a normal call (8 turns), and the
   * final call that a run of one turn makes instead.
   */
  async function firstReservations(
    patch: Partial<AgentOptions<string>> = {},
    toolChoiceNone: 'yes' | 'unknown' = 'unknown',
  ): Promise<{ normal: number; final: number }> {
    const capabilities = { supportsToolChoiceNone: toolChoiceNone };
    const first = async (maxTurns: number) => {
      const fake = new FakeAdapter([{ reply: fakeReply('x') }]);
      const options = agentOptions(endpointFor(fake, { capabilities }), {
        ...patch,
        budget: budget({ maxTurns }),
      });
      return reservations((await drive(runAgent(options))).events)[0]?.[0] ?? 0;
    };
    return { normal: await first(8), final: await first(1) };
  }

  const usd = (amountNanos: number) => ({ amountNanos, currency: 'USD' as const });

  it('reserves the worst case before each call and settles it to the cost after', async () => {
    const fake = new FakeAdapter([{ reply: callEcho('c1', 'a') }, { reply: fakeReply('done') }]);
    const result = await drive(runAgent(agentOptions(endpointFor(fake))));
    const [r1, r2] = reservations(result.events).map((r) => r[0] ?? 0);
    expect(r1).toBeGreaterThan(REPLY_COST);
    expect(r2).toBeGreaterThan(r1 ?? 0);
    expect(attemptCosts(result.events)).toEqual([[REPLY_COST], [REPLY_COST]]);
  });

  it('refuses a normal call unless the money left covers it and a final call too', async () => {
    const { normal, final } = await firstReservations();
    expect(final).toBeLessThan(normal);
    const fake = new FakeAdapter([
      { reply: fakeReply('What I can say now.') },
      { reply: fakeReply('never sent') },
    ]);
    const options = agentOptions(endpointFor(fake), { budget: budget({ maxSpend: usd(normal) }) });
    const result = await drive(runAgent(options));
    // Call 1 alone would fit, but not with a final call behind it: the final call is made at once.
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.request.tools).toEqual([]);
    expect(result.budgetHits).toEqual(['spend']);
    expect(result.outcome.kind === 'answer' && result.outcome.forced).toBe(true);
    expect(result.cost).toEqual({ source: 'settings', amountNanos: REPLY_COST, currency: 'USD' });
  });

  it('makes the final call after a spend stop where it has the normal call shape', async () => {
    // Tool choice none keeps the tools, so a final call reserves what a normal call on the same
    // transcript does: without the hold-back the call that is refused is also the final call.
    const { normal, final } = await firstReservations({}, 'yes');
    expect(final).toBe(normal);
    const fake = new FakeAdapter([
      { reply: callEcho('c1', 'a') },
      { reply: fakeReply('Final words.') },
      { reply: fakeReply('never sent') },
    ]);
    const endpoint = endpointFor(fake, { capabilities: { supportsToolChoiceNone: 'yes' } });
    const cap = 2 * normal;
    const result = await drive(
      runAgent(agentOptions(endpoint, { budget: budget({ maxSpend: usd(cap) }) })),
    );
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[1]?.request.toolChoice).toEqual({ type: 'none' });
    expect(result.budgetHits).toEqual(['spend']);
    expect(result.outcome.kind === 'answer' && result.outcome.forced).toBe(true);
    expect(result.cost.source === 'settings' && result.cost.amountNanos).toBeLessThanOrEqual(cap);
  });

  it('makes the final call when its smaller output cap fits the money left', async () => {
    // Normal calls reserve 4,000 output tokens, the final call 10. The cap covers call 1 and a
    // final call on the first transcript; call 2 and its final call do not fit, the final call does.
    const big = { maxOutputTokens: 4000, finalMaxOutputTokens: 10 };
    const { normal, final } = await firstReservations(big, 'yes');
    const cap = normal + final;
    const fake = new FakeAdapter([
      { reply: callEcho('c1', 'a') },
      { reply: fakeReply('final words') },
      { reply: fakeReply('never sent') },
    ]);
    const endpoint = endpointFor(fake, { capabilities: { supportsToolChoiceNone: 'yes' } });
    const result = await drive(
      runAgent(agentOptions(endpoint, { ...big, budget: budget({ maxSpend: usd(cap) }) })),
    );
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls.map((c) => c.request.maxOutputTokens)).toEqual([4000, 10]);
    expect(fake.calls[1]?.request.toolChoice).toEqual({ type: 'none' });
    expect(result.budgetHits).toEqual(['spend']);
    expect(result.outcome.kind === 'answer' && result.outcome.forced).toBe(true);
    expect(result.cost.source === 'settings' && result.cost.amountNanos).toBeLessThanOrEqual(cap);
    // The hold-back was a check: nothing stayed reserved for the final call while call 1 ran.
    expect(reservations(result.events)).toEqual([[normal], [expect.any(Number)]]);
  });

  it('finishes alone when the transcript grew past what the money left can cover', async () => {
    const { normal } = await firstReservations({}, 'yes');
    const cap = 2 * normal;
    const fake = new FakeAdapter([
      { reply: callEcho('c1', 'x'.repeat(20_000)) },
      { reply: fakeReply('never sent') },
    ]);
    const endpoint = endpointFor(fake, { capabilities: { supportsToolChoiceNone: 'yes' } });
    const result = await drive(
      runAgent(agentOptions(endpoint, { budget: budget({ maxSpend: usd(cap) }) })),
    );
    expect(fake.calls).toHaveLength(1);
    expect(result.budgetHits).toEqual(['spend']);
    expect(result.outcome).toMatchObject({
      kind: 'finisher',
      reason: { kind: 'budget', budget: 'spend' },
      finalCall: 'not_allowed',
    });
    expect(result.cost.source === 'settings' && result.cost.amountNanos).toBeLessThanOrEqual(cap);
  });

  it('shares one ledger between concurrent calls, so two started together cannot overshoot', async () => {
    const spec = (endpoint: ReturnType<typeof endpointFor>) => ({
      endpoint,
      promptVersion: 'judge-1',
      system: [{ text: 'Judge.' }],
      messages: USER,
      effort: 'low' as const,
      maxOutputTokens: 500,
    });
    const probe = new FakeAdapter([{ reply: fakeReply('ok') }]);
    const dry = startRun({ type: 'fast_search', budget: budget() });
    await drive(dry.call(spec(endpointFor(probe))));
    dry.end('completed');
    const r = reservations(dry.events)[0]?.[0] ?? 0;

    for (const [cap, expected] of [
      [r, 1],
      [2 * r - 1, 1],
      [2 * r, 2],
    ] as const) {
      const fake = new FakeAdapter([
        { reply: fakeReply('a'), delayMs: 100 },
        { reply: fakeReply('b'), delayMs: 100 },
      ]);
      const endpoint = endpointFor(fake, { role: 'judge' });
      const run = startRun({
        type: 'fast_search',
        budget: budget({ maxSpend: { amountNanos: cap, currency: 'USD' } }),
      });
      const both = Promise.all([run.call(spec(endpoint)), run.call(spec(endpoint))]);
      const results = await drive(both);
      const totals = run.end('completed');
      expect(fake.calls).toHaveLength(expected);
      expect(results.filter((x) => x.kind === 'reply')).toHaveLength(expected);
      if (expected === 1) {
        expect(results.filter((x) => x.kind === 'budget')).toEqual([
          { kind: 'budget', budget: 'spend' },
        ]);
        expect(totals.budgetHits).toEqual(['spend']);
      }
      expect(totals.cost.source === 'settings' && totals.cost.amountNanos).toBeLessThanOrEqual(cap);
    }
  });

  it('settles a successful call at its cost from the prices', async () => {
    const fake = new FakeAdapter([{ reply: fakeReply('done', { usage: usage(300, 40, 200, 0) }) }]);
    const result = await drive(runAgent(agentOptions(endpointFor(fake))));
    expect(attemptCosts(result.events)).toEqual([[340 * NANOS_PER_TOKEN]]);
    expect(result.cost).toEqual({
      source: 'settings',
      amountNanos: 340 * NANOS_PER_TOKEN,
      currency: 'USD',
    });
  });

  it('settles a failed attempt with no usage at its full reservation, never at zero', async () => {
    const fake = new FakeAdapter([
      { failure: wireFailure('server_error', { status: 500 }) },
      { reply: fakeReply('done') },
    ]);
    const result = await drive(runAgent(agentOptions(endpointFor(fake))));
    const reserved = eventsOf(result.events, 'model_call')[0]?.attempts[0]?.reservation;
    expect(reserved?.source).toBe('settings');
    const r = reserved?.source === 'settings' ? reserved.amountNanos : 0;
    expect(attemptCosts(result.events)).toEqual([[r, REPLY_COST]]);
    expect(result.cost.source === 'settings' && result.cost.amountNanos).toBe(r + REPLY_COST);
    expect(result.turns).toBe(1);
  });

  it('settles a failed attempt with usage at that usage with output raised to the cap', async () => {
    const fake = new FakeAdapter([
      { failure: wireFailure('invalid_response', { usage: usage(150, 5) }) },
      { reply: fakeReply('done') },
    ]);
    const result = await drive(runAgent(agentOptions(endpointFor(fake), { maxOutputTokens: 700 })));
    expect(attemptCosts(result.events)).toEqual([[(150 + 700) * NANOS_PER_TOKEN, REPLY_COST]]);
    // The failed attempt's reported input counts against the token budget too.
    expect(result.usage['gen_ai.usage.input_tokens']).toBe(250);
  });
});

describe('spend past the cap', () => {
  it('records a spend hit when a reply billed past its output cap settles above maxSpend', async () => {
    const cap = 3_000_000;
    const fake = new FakeAdapter([
      // 5,000 output tokens on a request capped at 300: the reservation could not cover it.
      { reply: fakeReply('x', { usage: usage(100, 5000) }) },
      { reply: fakeReply('never sent') },
    ]);
    const endpoint = endpointFor(fake, { role: 'judge' });
    const run = startRun({
      type: 'fast_search',
      budget: budget({ maxSpend: { amountNanos: cap, currency: 'USD' } }),
    });
    expect((await drive(run.call(callSpec(endpoint)))).kind).toBe('reply');
    // Recorded as the call settles, not only when a later call is refused.
    expect(run.budgetHits).toEqual(['spend']);
    expect(run.totals('completed').budgetHits).toEqual(['spend']);
    expect(await drive(run.call(callSpec(endpoint)))).toEqual({ kind: 'budget', budget: 'spend' });
    const totals = run.end('completed');
    expect(fake.calls).toHaveLength(1);
    expect(totals.cost).toEqual({
      source: 'settings',
      amountNanos: 5100 * NANOS_PER_TOKEN,
      currency: 'USD',
    });
    expect(totals.budgetHits).toEqual(['spend']);
    expect(eventsOf(run.events, 'budget_hit').map((e) => e.budget)).toEqual(['spend']);
  });
});

describe('input tokens of failed attempts', () => {
  it('charges a failed attempt that reported no usage no input tokens, and its reservation in money', async () => {
    // Every attempt sends the whole prompt, but with no usage the run cannot know what was read:
    // turns and attempts bound it, and the money cap has charged the reservation already.
    const fake = new FakeAdapter([
      { failure: wireFailure('network') },
      { failure: wireFailure('network') },
      { failure: wireFailure('network') },
    ]);
    const run = startRun({ type: 'fast_search', budget: budget({ maxInputTokens: 1 }) });
    const result = await drive(run.call(callSpec(endpointFor(fake, { role: 'judge' }))));
    const totals = run.end('completed');
    expect(result).toMatchObject({ kind: 'failed', failure: { kind: 'network' } });
    expect(fake.calls).toHaveLength(3);
    expect(totals.inputTokensCharged).toBe(0);
    const attempts = eventsOf(run.events, 'model_call')[0]?.attempts ?? [];
    for (const a of attempts) expect(a.cost).toEqual(a.reservation);
  });
});

describe('usage totals', () => {
  it('are null in a count a reply did not report, for the step and the run', async () => {
    const fake = new FakeAdapter([
      { reply: callEcho('c1', 'a') },
      { reply: fakeReply('done', { usage: usage(null, null, null, null, null) }) },
    ]);
    const result = await drive(runAgent(agentOptions(endpointFor(fake, { prices: null }))));
    expect(result.turns).toBe(2);
    expect(eventsOf(result.events, 'model_call')[1]?.usage).toEqual(
      usage(null, null, null, null, null),
    );
    expect(result.usage).toEqual(usage(null, null, null, null, null));
  });

  it('take nothing from a failed attempt that saw no usage', async () => {
    const fake = new FakeAdapter([
      { failure: wireFailure('server_error', { status: 500 }) },
      { reply: fakeReply('done', { usage: usage(150, 30) }) },
    ]);
    const result = await drive(runAgent(agentOptions(endpointFor(fake))));
    expect(eventsOf(result.events, 'model_call')[0]?.usage).toEqual(usage(150, 30));
    expect(result.usage).toEqual(usage(150, 30));
  });
});

describe('unknown cost', () => {
  it('does not enforce the cap where an endpoint has a currency but no output price', async () => {
    // The worst case is unknown, so nothing is reserved, and an unknown cost books nothing.
    const prices = { ...PRICES, standard: { ...PRICES.standard, outputNanosPerMTok: null } };
    const fake = new FakeAdapter([
      { reply: callEcho('c1', 'a') },
      { reply: callEcho('c2', 'b') },
      { reply: fakeReply('done') },
    ]);
    const options = agentOptions(endpointFor(fake, { prices }), {
      budget: budget({ maxSpend: { amountNanos: 1, currency: 'USD' } }),
    });
    const result = await drive(runAgent(options));
    expect(fake.calls).toHaveLength(3);
    expect(result.cost).toEqual({ source: 'none' });
    expect(result.budgetHits).toEqual([]);
    expect(eventsOf(result.events, 'money_cap_unenforced').map((e) => e.reason)).toEqual([
      'no_prices',
      'cost_unknown',
    ]);
  });

  it('keeps turns, time and tokens, records cost none and says the money cap was not enforced', async () => {
    const fake = new FakeAdapter([
      { reply: callEcho('c1', 'a') },
      { reply: callEcho('c2', 'b') },
      { reply: fakeReply('never sent') },
    ]);
    const options = agentOptions(endpointFor(fake, { prices: null }), {
      budget: budget({ maxTurns: 2, maxSpend: { amountNanos: 1, currency: 'USD' } }),
    });
    const result = await drive(runAgent(options));
    expect(fake.calls).toHaveLength(2);
    expect(result.cost).toEqual({ source: 'none' });
    expect(result.budgetHits).toEqual(['turns']);
    const unenforced = eventsOf(result.events, 'money_cap_unenforced');
    expect(unenforced.map((e) => e.reason)).toEqual(['no_prices']);
  });

  it('does not enforce or record spend in another currency than the cap', async () => {
    const fake = new FakeAdapter([{ reply: fakeReply('done') }]);
    const options = agentOptions(endpointFor(fake, { prices: { ...PRICES, currency: 'EUR' } }), {
      budget: budget({ maxSpend: { amountNanos: 1, currency: 'USD' } }),
    });
    const result = await drive(runAgent(options));
    expect(fake.calls).toHaveLength(1);
    expect(result.cost).toEqual({ source: 'none' });
    expect(eventsOf(result.events, 'money_cap_unenforced').map((e) => e.reason)).toEqual([
      'currency_mismatch',
    ]);
  });

  it('records cost none when the usage cannot be costed, and still holds the cap with the reservation', async () => {
    const fake = new FakeAdapter([
      { reply: callEcho('c1', 'a', { usage: usage(100, null) }) },
      { reply: fakeReply('never sent') },
    ]);
    // The cap covers call 1 and a final call on the first transcript, no more.
    const probe = new FakeAdapter([{ reply: fakeReply('x') }]);
    const dry = await drive(runAgent(agentOptions(endpointFor(probe))));
    const r1 = eventsOf(dry.events, 'model_call')[0]?.attempts[0]?.reservation;
    const lone = new FakeAdapter([{ reply: fakeReply('x') }]);
    const finalOnly = await drive(
      runAgent(agentOptions(endpointFor(lone), { budget: budget({ maxTurns: 1 }) })),
    );
    const f1 = eventsOf(finalOnly.events, 'model_call')[0]?.attempts[0]?.reservation;
    const cap =
      (r1?.source === 'settings' ? r1.amountNanos : 0) +
      (f1?.source === 'settings' ? f1.amountNanos : 0);
    const result = await drive(
      runAgent(
        agentOptions(endpointFor(fake), {
          budget: budget({ maxSpend: { amountNanos: cap, currency: 'USD' } }),
        }),
      ),
    );
    // The unknown cost stands at the reservation in the ledger, so neither call 2 nor the final
    // call (both on a longer transcript) can be covered.
    expect(fake.calls).toHaveLength(1);
    expect(result.outcome).toMatchObject({ finalCall: 'not_allowed' });
    expect(result.cost).toEqual({ source: 'none' });
    expect(eventsOf(result.events, 'money_cap_unenforced').map((e) => e.reason)).toEqual([
      'cost_unknown',
    ]);
    // No spend hit can be recorded where the cost is unknown.
    expect(result.budgetHits).toEqual([]);
    expect(eventsOf(result.events, 'budget_hit').map((e) => e.budget)).toEqual(['spend']);
  });
});
