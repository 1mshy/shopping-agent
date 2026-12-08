// The four required budgets (S§2.6, S§5.7): each stops the loop at the call the code says, before
// that call is sent. Every count of adapter calls below is exact.

import { wireFailure } from '@agentic-dasher/llm';
import { FakeAdapter, fakeReply } from '@agentic-dasher/llm/testing';
import type { RunBudget } from '@agentic-dasher/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAgent, startRun } from '../src/index.ts';
import {
  agentOptions,
  attemptCosts,
  budget,
  callEcho,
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
  it('makes exactly maxTurns calls, then finishes deterministically', async () => {
    const fake = new FakeAdapter([
      { reply: callEcho('c1', 'a') },
      { reply: callEcho('c2', 'b') },
      { reply: callEcho('c3', 'c') },
      { reply: fakeReply('never sent') },
    ]);
    const options = agentOptions(endpointFor(fake), { budget: budget({ maxTurns: 3 }) });
    const result = await drive(runAgent(options));
    expect(fake.calls).toHaveLength(3);
    expect(fake.remaining).toBe(1);
    expect(result.turns).toBe(3);
    expect(result.status).toBe('completed');
    expect(result.budgetHits).toEqual(['turns']);
    expect(result.outcome).toEqual({
      kind: 'finisher',
      reason: { kind: 'budget', budget: 'turns' },
      finalCall: 'not_allowed',
      output: 'finisher:budget',
    });
    // The last turn's tools still ran: their results are run state for the finisher.
    expect(result.toolCalls.map((c) => c.content)).toEqual(['echo:a', 'echo:b', 'echo:c']);
  });

  it('ends with the reply when the model answers within the cap', async () => {
    const fake = new FakeAdapter([{ reply: callEcho('c1', 'a') }, { reply: fakeReply('done') }]);
    const options = agentOptions(endpointFor(fake), { budget: budget({ maxTurns: 2 }) });
    const result = await drive(runAgent(options));
    expect(fake.calls).toHaveLength(2);
    expect(result.budgetHits).toEqual([]);
    expect(result.outcome.kind).toBe('answer');
    expect(result.outcome.kind === 'answer' && result.outcome.forced).toBe(false);
  });
});

describe('deadline', () => {
  it('starts no call once the deadline has passed', async () => {
    const fake = new FakeAdapter([
      { reply: callEcho('c1', 'a'), delayMs: 5000 },
      { reply: callEcho('c2', 'b'), delayMs: 5000 },
      { reply: fakeReply('never sent') },
    ]);
    const options = agentOptions(endpointFor(fake), { budget: budget({ deadlineMs: 10_000 }) });
    const result = await drive(runAgent(options));
    expect(fake.calls).toHaveLength(2);
    expect(Date.now() - T0).toBe(10_000);
    expect(result.budgetHits).toEqual(['deadline']);
    expect(result.status).toBe('completed');
    expect(result.outcome.kind === 'finisher' && result.outcome.finalCall).toBe('not_allowed');
  });

  it('gives each call the run deadline, so a call in flight is cut at it', async () => {
    const fake = new FakeAdapter([
      { reply: callEcho('c1', 'a'), delayMs: 4000 },
      { reply: callEcho('c2', 'b'), delayMs: 4000 },
      { reply: callEcho('c3', 'c'), delayMs: 4000 },
    ]);
    const endpoint = endpointFor(fake);
    const options = agentOptions(endpoint, { budget: budget({ deadlineMs: 10_000 }) });
    const result = await drive(runAgent(options));
    expect(fake.calls).toHaveLength(3);
    expect(fake.calls[2]?.request.deadlineAt).toBe(T0 + 10_000);
    expect(Date.now() - T0).toBe(10_000);
    expect(result.budgetHits).toEqual(['deadline']);
    expect(result.status).toBe('completed');
    // The cut call is settled at its reservation, never at zero.
    const costs = attemptCosts(result.events);
    expect(costs[2]?.[0]).toBeGreaterThan(0);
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
    expect(endpoint.breaker.log).toEqual(['failure:timeout']);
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

  it('reserves the worst case before each call and refuses one the money left cannot cover', async () => {
    // A first run measures the reservation of call 1; the second run's cap is exactly that.
    const script = () => [{ reply: callEcho('c1', 'a') }, { reply: fakeReply('done') }];
    const probe = new FakeAdapter(script());
    const measured = await drive(runAgent(agentOptions(endpointFor(probe))));
    const r1 = reservations(measured.events)[0]?.[0] ?? 0;
    const r2 = reservations(measured.events)[1]?.[0] ?? 0;
    expect(r1).toBeGreaterThan(REPLY_COST);
    expect(r2).toBeGreaterThan(r1);

    const fake = new FakeAdapter(script());
    const cap = { amountNanos: r1, currency: 'USD' as const };
    const result = await drive(
      runAgent(agentOptions(endpointFor(fake), { budget: budget({ maxSpend: cap }) })),
    );
    // Call 2 needs REPLY_COST + r2 > r1, and so does the final call: no further call is sent.
    expect(fake.calls).toHaveLength(1);
    expect(result.budgetHits).toEqual(['spend']);
    expect(result.outcome).toMatchObject({
      kind: 'finisher',
      reason: { kind: 'budget', budget: 'spend' },
      finalCall: 'not_allowed',
    });
    expect(result.cost).toEqual({ source: 'settings', amountNanos: REPLY_COST, currency: 'USD' });
  });

  it('makes the final call when its smaller output cap fits the money left', async () => {
    // Normal calls reserve 4,000 output tokens, the final call 10. With the cap at call 1's
    // reservation, call 2 (a longer transcript, same output cap) cannot be covered, while the
    // final call (the same transcript, 3,990 fewer output tokens) can.
    const script = () => [
      { reply: callEcho('c1', 'a') },
      { reply: fakeReply('final words') },
      { reply: fakeReply('never sent') },
    ];
    const big = { maxOutputTokens: 4000, finalMaxOutputTokens: 10 };
    const probe = new FakeAdapter(script());
    const measured = await drive(runAgent(agentOptions(endpointFor(probe), big)));
    const r1 = reservations(measured.events)[0]?.[0] ?? 0;
    const cap = { amountNanos: r1, currency: 'USD' as const };

    const fake = new FakeAdapter(script());
    const endpoint = endpointFor(fake, { capabilities: { supportsToolChoiceNone: 'yes' } });
    const result = await drive(
      runAgent(agentOptions(endpoint, { ...big, budget: budget({ maxSpend: cap }) })),
    );
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[1]?.request.maxOutputTokens).toBe(10);
    expect(fake.calls[1]?.request.toolChoice).toEqual({ type: 'none' });
    expect(result.budgetHits).toEqual(['spend']);
    expect(result.outcome.kind === 'answer' && result.outcome.forced).toBe(true);
    expect(result.cost.source === 'settings' && result.cost.amountNanos).toBeLessThanOrEqual(
      cap.amountNanos,
    );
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

describe('unknown cost', () => {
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
    const probe = new FakeAdapter([{ reply: callEcho('c1', 'a') }]);
    const dry = await drive(
      runAgent(agentOptions(endpointFor(probe), { budget: budget({ maxTurns: 1 }) })),
    );
    const r1 = eventsOf(dry.events, 'model_call')[0]?.attempts[0]?.reservation;
    const cap = r1?.source === 'settings' ? r1.amountNanos : 0;
    const result = await drive(
      runAgent(
        agentOptions(endpointFor(fake), {
          budget: budget({ maxSpend: { amountNanos: cap, currency: 'USD' } }),
        }),
      ),
    );
    // The unknown cost stands at the reservation in the ledger, so call 2 cannot be covered.
    expect(fake.calls).toHaveLength(1);
    expect(result.cost).toEqual({ source: 'none' });
    expect(eventsOf(result.events, 'money_cap_unenforced').map((e) => e.reason)).toEqual([
      'cost_unknown',
    ]);
    // No spend hit can be recorded where the cost is unknown.
    expect(result.budgetHits).toEqual([]);
    expect(eventsOf(result.events, 'budget_hit').map((e) => e.budget)).toEqual(['spend']);
  });
});
