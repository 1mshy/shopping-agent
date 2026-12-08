// Property-style runs: random scripts, budgets and cancel times from a seeded generator, each
// checked against the invariants the harness promises (S§2.6, S§5.7, S§6).

import {
  type AssistantPart,
  toolCall,
  WIRE_FAILURE_KINDS,
  type WireReply,
  wireFailure,
} from '@agentic-dasher/llm';
import { FakeAdapter, type FakeStep, fakeReply } from '@agentic-dasher/llm/testing';
import { RunRecord, RunStep } from '@agentic-dasher/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineTool, foldRun, runAgent } from '../src/index.ts';
import {
  agentOptions,
  budget,
  drive,
  echo,
  endpointFor,
  eventsOf,
  PRICES,
  usage,
  useFakeClock,
} from './helpers.ts';

beforeEach(useFakeClock);
afterEach(() => {
  vi.useRealTimers();
});

/** mulberry32: a small seeded generator, so a failing seed can be replayed. */
function generator(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)] as T;
  return { next, int, pick };
}

const sleepy = defineTool({
  definition: {
    name: 'sleepy',
    description: 'Sleeps.',
    inputSchema: { type: 'object' },
    strict: false,
  },
  schema: z.object({ ms: z.number() }),
  sequential: true,
  execute: async ({ ms }, context) => {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      context.signal.addEventListener('abort', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    return `slept ${ms}`;
  },
});

function randomScript(g: ReturnType<typeof generator>, knownCost: boolean, maxOut: number) {
  const steps: FakeStep[] = [];
  for (let i = 0; i < 40; i++) {
    const delayMs = g.pick([0, 0, 100, 2000, 9000]);
    const input = g.int(1, 100);
    const output = g.int(0, maxOut);
    const u = knownCost || g.next() < 0.7 ? usage(input, output) : usage(null, output);
    const roll = g.next();
    let reply: WireReply;
    if (roll < 0.2) {
      const failureUsage = g.next() < 0.5 ? null : usage(input, g.int(0, maxOut));
      const kind = g.pick(WIRE_FAILURE_KINDS.filter((k) => k !== 'aborted' && k !== 'timeout'));
      const retryAfterMs = g.pick([null, 500, 50_000]);
      steps.push({ failure: wireFailure(kind, { usage: failureUsage, retryAfterMs }), delayMs });
      continue;
    } else if (roll < 0.6) {
      const calls: AssistantPart[] = [];
      for (let c = 0; c < g.int(1, 3); c++) {
        const id = `c${i}_${c}`;
        const which = g.next();
        if (which < 0.4)
          calls.push(toolCall(id, 'echo', JSON.stringify({ text: g.pick(['a', 'b']) })));
        else if (which < 0.6)
          calls.push(toolCall(id, 'sleepy', JSON.stringify({ ms: g.pick([10, 3000]) })));
        else if (which < 0.8) calls.push(toolCall(id, 'nope', '{}'));
        else calls.push(toolCall(id, 'echo', '{bad'));
      }
      reply = fakeReply(calls, { usage: u });
    } else if (roll < 0.75) {
      reply = fakeReply(g.pick(['', 'an answer']), { usage: u });
    } else if (roll < 0.85) {
      reply = fakeReply('cut', {
        usage: u,
        stop: { kind: 'truncated', limit: 'max_output_tokens' },
      });
    } else if (roll < 0.9) {
      reply = fakeReply('', {
        usage: u,
        stop: { kind: 'refusal', category: null, explanation: null },
      });
    } else {
      reply = fakeReply('fine', { usage: u });
    }
    steps.push({ reply, delayMs });
  }
  return steps;
}

describe('invariants over random runs', () => {
  it.each(Array.from({ length: 150 }, (_, i) => i + 1))('seed %i', async (seed) => {
    const g = generator(seed);
    const knownCost = g.next() < 0.6;
    const maxOutputTokens = g.int(20, 400);
    const fake = new FakeAdapter(randomScript(g, knownCost, maxOutputTokens));
    const endpoint = endpointFor(fake, {
      prices: g.next() < 0.9 ? PRICES : null,
      capabilities: { supportsToolChoiceNone: g.pick(['yes', 'no', 'unknown'] as const) },
    });
    endpoint.breaker.open = g.next() < 0.03;
    const maxSpend = { amountNanos: g.int(2_500_000, 20_000_000), currency: 'USD' as const };
    const theBudget = budget({
      maxTurns: g.int(1, 6),
      deadlineMs: g.int(1000, 40_000),
      maxInputTokens: g.int(50, 600),
      maxSpend,
    });
    const controller = new AbortController();
    const cancelAt = g.next() < 0.3 ? g.int(0, 30_000) : null;
    let callsAtCancel: number | null = null;
    if (cancelAt !== null) {
      setTimeout(() => {
        callsAtCancel = fake.calls.length;
        controller.abort();
      }, cancelAt);
    }
    const options = agentOptions(endpoint, {
      tools: [echo, sleepy],
      budget: theBudget,
      maxOutputTokens,
      // A fake reply does not honour a request's output cap, so the final call's cap is never
      // below the outputs the script holds (a real adapter's reply cannot pass its cap).
      finalMaxOutputTokens: g.pick([undefined, maxOutputTokens + 50]),
      perCallMs: g.pick([null, 5000]),
      signal: controller.signal,
      onTruncated: () => g.pick(['finisher', 'forced_finish', 'answer'] as const),
    });
    const result = await drive(runAgent(options));
    const events = result.events;

    // Turns never exceed the cap, and only model calls take turns.
    expect(result.turns).toBeLessThanOrEqual(theBudget.maxTurns);
    expect(eventsOf(events, 'model_call')).toHaveLength(result.turns);
    // Every adapter call is an attempt of a recorded step.
    const attempts = eventsOf(events, 'model_call').reduce((n, e) => n + e.attempts.length, 0);
    expect(fake.calls).toHaveLength(attempts);
    // No adapter call starts after the cancel.
    if (callsAtCancel !== null) expect(fake.calls).toHaveLength(callsAtCancel);
    if (controller.signal.aborted) expect(result.status).toBe('cancelled');
    // Spend: where every cost is known, what was settled never passes the cap.
    if (result.cost.source !== 'none') {
      expect(result.cost.amountNanos).toBeLessThanOrEqual(maxSpend.amountNanos);
    }
    if (endpoint.prices !== null) {
      // Attempts settle at their reservation at most, and never at zero.
      for (const e of eventsOf(events, 'model_call')) {
        for (const a of e.attempts) {
          if (a.reservation.source === 'none' || a.cost.source === 'none') continue;
          expect(a.cost.amountNanos).toBeLessThanOrEqual(a.reservation.amountNanos);
          expect(a.cost.amountNanos).toBeGreaterThan(0);
        }
      }
    }
    // Every started step has an end, and the run ends exactly once, last.
    const started = eventsOf(events, 'step_started').map((e) => e.index);
    const ended = [...eventsOf(events, 'model_call'), ...eventsOf(events, 'tool_call')].map(
      (e) => e.index,
    );
    // (A tool step starts when it runs, so steps of one reply may start out of index order.)
    const byIndex = (x: number, y: number) => x - y;
    expect([...ended].sort(byIndex)).toEqual([...started].sort(byIndex));
    expect(new Set(started).size).toBe(started.length);
    expect(eventsOf(events, 'run_ended')).toHaveLength(1);
    expect(events.at(-1)?.type).toBe('run_ended');
    // Hits are distinct, and no spend hit stands where the cost is unknown.
    expect(new Set(result.budgetHits).size).toBe(result.budgetHits.length);
    if (result.cost.source === 'none') expect(result.budgetHits).not.toContain('spend');
    // The record and every step parse.
    const { record, steps } = foldRun(events, { runId: 1, profileId: 1, stepId: (i) => i + 1 });
    RunRecord.parse(record);
    for (const step of steps) RunStep.parse(step);
  });
});
