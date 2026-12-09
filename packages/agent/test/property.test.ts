// Property-style runs: random scripts, budgets, prices and cancel times from a seeded generator,
// each checked against the invariants the harness promises (S§2.6, S§5.7, S§6) and against small
// reference models (the breaker's reports, the usage sums) written here apart from the code.
//
// Every timer in these runs falls on a multiple of 10 ms (script delays, tool sleeps, backoff,
// retry-after, deadlines and the final call's slice), and a cancel always falls 5 ms past one, so
// a cancel never ties with another event and the reference models can tell before from after.

import {
  type AssistantPart,
  textOf,
  toolCall,
  type Usage,
  WIRE_FAILURE_KINDS,
  type WireAdapter,
  type WireFailureKind,
  type WireReply,
  wireFailure,
} from '@agentic-dasher/llm';
import { FakeAdapter, type FakeStep, fakeReply } from '@agentic-dasher/llm/testing';
import { type EndpointPrices, RunRecord, RunStep } from '@agentic-dasher/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  type CallResult,
  defineTool,
  foldRun,
  type ModelCallEvent,
  type RunEvent,
  runAgent,
  startRun,
} from '../src/index.ts';
import {
  agentOptions,
  budget,
  callSpec,
  drive,
  echo,
  endpointFor,
  eventsOf,
  PRICES,
  T0,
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
type Generator = ReturnType<typeof generator>;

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

/** Known prices, none, another currency, and a currency with no output price (worst case unknown). */
const PRICE_CHOICES: readonly (EndpointPrices | null)[] = [
  PRICES,
  PRICES,
  PRICES,
  PRICES,
  null,
  { ...PRICES, currency: 'EUR' },
  { ...PRICES, standard: { ...PRICES.standard, outputNanosPerMTok: null } },
];

/** An output count: mostly within the request's cap, sometimes past it (a provider that overran). */
function outputCount(g: Generator, maxOut: number): number {
  // Far past it at times, so the settled cost passes the reservation and the cap.
  return g.next() < 0.12 ? g.int(maxOut + 1, g.pick([maxOut * 3, 30_000])) : g.int(0, maxOut);
}

/**
 * A script of 40 steps. `ties` are delays that land a call started at the run's start, or at the
 * work deadline, exactly on a deadline, so replies and failures at a deadline are on the grid.
 */
function randomScript(
  g: Generator,
  knownCost: boolean,
  maxOut: number,
  tools: boolean,
  ties: readonly number[],
) {
  const steps: FakeStep[] = [];
  for (let i = 0; i < 40; i++) {
    // 60 s is a black-holed endpoint: some deadline or per-call limit cuts it.
    const delayMs = g.pick([0, 0, 100, 2000, 9000, 9000, 60_000, ...ties]);
    const input = g.int(1, 100);
    const u = knownCost || g.next() < 0.7 ? usage(input, outputCount(g, maxOut)) : usage(null, 5);
    const roll = g.next();
    let reply: WireReply;
    if (roll < 0.22) {
      const failureUsage = g.next() < 0.5 ? null : usage(input, g.int(0, maxOut));
      const kind = g.pick(WIRE_FAILURE_KINDS);
      const retryAfterMs = g.pick([null, 500, 50_000]);
      steps.push({ failure: wireFailure(kind, { usage: failureUsage, retryAfterMs }), delayMs });
      continue;
    } else if (tools && roll < 0.6) {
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
    } else if (roll < 0.72) {
      reply = fakeReply(g.pick(['', ' ', 'an answer']), { usage: u });
    } else if (roll < 0.8) {
      reply = fakeReply('cut', {
        usage: u,
        stop: { kind: 'truncated', limit: 'max_output_tokens' },
      });
    } else if (roll < 0.85) {
      reply = fakeReply('', {
        usage: u,
        stop: { kind: 'refusal', category: null, explanation: null },
      });
    } else if (roll < 0.9) {
      reply = fakeReply('fine', { usage: usage(null, null, null, null, null) });
    } else {
      reply = fakeReply('fine', { usage: u });
    }
    steps.push({ reply, delayMs });
  }
  return steps;
}

/**
 * The adapter, recording when each call started on the fake clock. Some runs get an adapter that
 * reports a cancel as another kind (a network error, a timeout), as a real one may.
 */
function timed(
  g: Generator,
  fake: FakeAdapter,
): { adapter: WireAdapter; starts: number[]; abortAs: WireFailureKind } {
  const starts: number[] = [];
  const abortAs = g.pick(['aborted', 'aborted', 'network', 'timeout'] as const);
  const adapter: WireAdapter = {
    wire: fake.wire,
    call: async (endpoint, request) => {
      starts.push(Date.now());
      const result = await fake.call(endpoint, request);
      if (!result.ok && result.failure.kind === 'aborted' && request.signal.aborted) {
        return { ok: false, failure: wireFailure(abortAs) };
      }
      return result;
    },
  };
  return { adapter, starts, abortAs };
}

/**
 * Arms a cancel 5 ms past a multiple of 10 ms (see the top of this file), early in the run more
 * often than not; records when it fired.
 */
function maybeCancel(g: Generator, controller: AbortController, maxMs: number) {
  const fired: { at: number | null } = { at: null };
  if (g.next() < 0.35) {
    const within = g.pick([3000, 10_000, maxMs]);
    setTimeout(
      () => {
        fired.at = Date.now();
        controller.abort();
      },
      g.int(0, within / 10) * 10 + 5,
    );
  }
  return fired;
}

// ---- Reference models, written from the spec, not from the code under test ----

const KEYS = [
  'gen_ai.usage.input_tokens',
  'gen_ai.usage.cache_read.input_tokens',
  'gen_ai.usage.cache_write.input_tokens',
  'gen_ai.usage.output_tokens',
  'gen_ai.usage.reasoning.output_tokens',
] as const;

/** The request a model call recorded, as the harness sent it. */
const requested = (e: ModelCallEvent) =>
  e.request as unknown as { readonly maxOutputTokens: number; readonly deadlineAt: number };

const unreported = (u: Usage) => KEYS.every((k) => u[k] === null);

function plus(a: Usage | null, b: Usage): Usage {
  if (a === null) return b;
  const out: Record<string, number | null> = {};
  for (const k of KEYS) {
    const x = a[k];
    const y = b[k];
    out[k] = x === null || y === null ? null : x + y;
  }
  return out as Usage;
}

/** A step's usage: every reply counts (unreported counts make nulls); a failure only if it saw any. */
function stepUsage(e: ModelCallEvent): Usage {
  let sum: Usage | null = null;
  for (const a of e.attempts) {
    if (a.reply !== null) sum = plus(sum, a.reply.usage);
    else if (a.failure?.usage != null && !unreported(a.failure.usage)) {
      sum = plus(sum, a.failure.usage);
    }
  }
  return sum ?? usage(null, null, null, null, null);
}

/** A run's usage: the steps' sum; a step that failed having seen no usage adds nothing. */
function runUsage(calls: readonly ModelCallEvent[]): Usage {
  if (calls.length === 0) return usage(0, 0, 0, 0, 0);
  let sum: Usage | null = null;
  for (const e of calls) {
    if (e.reply === null && unreported(e.usage)) continue;
    sum = plus(sum, e.usage);
  }
  return sum ?? usage(null, null, null, null, null);
}

const COUNTS_FOR_BREAKER: ReadonlySet<WireFailureKind> = new Set([
  'overloaded',
  'server_error',
  'auth',
  'not_found',
  'timeout',
  'network',
  'invalid_response',
]);

/**
 * What one failed attempt tells about the endpoint (S§5.7 "Reliability"), from the rule: nothing
 * once the cancel had fired; at or past the deadline it worked to, a timeout if it ran 20 s (or the
 * per-call limit, if less), whatever kind it came back as; before it, its kind if that kind counts,
 * a timeout again only after that long.
 */
function evidence(
  attempt: { startedAt: number; endedAt: number; failure: { kind: WireFailureKind } | null },
  callDeadline: number,
  cancelledAt: number | null,
  perCallMs: number | null,
): WireFailureKind | null {
  if (attempt.failure === null) return null;
  // Cancels fall 5 ms off the grid: a failure at that very instant is the cancel's own doing.
  if (cancelledAt !== null && attempt.endedAt >= cancelledAt) return null;
  const ran = attempt.endedAt - attempt.startedAt;
  const long = ran >= Math.min(perCallMs ?? 20_000, 20_000);
  if (attempt.endedAt >= callDeadline) return long ? 'timeout' : null;
  const kind = attempt.failure.kind;
  if (!COUNTS_FOR_BREAKER.has(kind)) return null;
  return kind === 'timeout' && !long ? null : kind;
}

/** What the breaker should have heard: a success per reply, else a call's last evidence, if any. */
function expectedBreaker(
  events: readonly RunEvent[],
  cancelledAt: number | null,
  perCallMs: number | null,
): string[] {
  const log: string[] = [];
  for (const e of eventsOf(events, 'model_call')) {
    if (e.reply !== null) {
      log.push('success');
      continue;
    }
    const kinds = e.attempts
      .map((a) => evidence(a, requested(e).deadlineAt, cancelledAt, perCallMs))
      .filter((k) => k !== null);
    const last = kinds.at(-1);
    if (last !== undefined) log.push(`failure:${last}`);
  }
  return log;
}

/**
 * The most a call could cost at PRICES ($1 per million tokens of every kind), restated from S§5.7:
 * the request's UTF-8 JSON size plus 2,048 tokens of overhead, and its output cap.
 */
function worstAtPrices(
  request: { system: unknown; tools: unknown; toolChoice: unknown; output: unknown },
  messages: unknown,
  maxOutputTokens: number,
): number {
  const json = JSON.stringify([
    request.system,
    messages,
    request.tools,
    request.toolChoice,
    request.output,
  ]);
  return (Buffer.byteLength(json, 'utf8') + 2048 + maxOutputTokens) * 1000;
}

/** The invariants every run keeps, loop or single calls. */
function checkCommon(
  events: readonly RunEvent[],
  totals: {
    turns: number;
    usage: Usage;
    cost: { source: string; amountNanos?: number };
    budgetHits: readonly string[];
  },
  maxTurns: number,
  cap: number,
  fake: FakeAdapter,
  starts: readonly number[],
  deadlineAt: number,
  pricesKnown: boolean,
) {
  const calls = eventsOf(events, 'model_call');
  // Turns never exceed the cap, and only model calls take turns.
  expect(totals.turns).toBeLessThanOrEqual(maxTurns);
  expect(calls).toHaveLength(totals.turns);
  // Every adapter call is an attempt of a recorded step, and none starts at or after the deadline.
  expect(fake.calls).toHaveLength(calls.reduce((n, e) => n + e.attempts.length, 0));
  for (const at of starts) expect(at).toBeLessThan(deadlineAt);
  for (const c of fake.calls) expect(c.request.deadlineAt).toBeLessThanOrEqual(deadlineAt);
  // Spend: where every cost is known and no reply overran its output cap, the cap holds; where
  // the settled cost passed it anyway, a spend hit says so.
  const overran = calls.some((e) =>
    e.attempts.some(
      (a) =>
        a.reply !== null &&
        (a.reply.usage['gen_ai.usage.output_tokens'] ?? 0) > requested(e).maxOutputTokens,
    ),
  );
  if (totals.cost.source !== 'none') {
    const cost = totals.cost.amountNanos ?? 0;
    if (!overran) expect(cost).toBeLessThanOrEqual(cap);
    if (cost > cap) expect(totals.budgetHits).toContain('spend');
  }
  // A spend hit is recorded as the money passes the cap, not only when a later call is refused:
  // by the time the calls ended so far have settled more than the cap, the hit is in the events.
  if (calls.every((e) => e.cost.source !== 'none' && e.cost.currency === 'USD')) {
    let settled = 0;
    for (const e of calls) {
      settled += e.cost.source === 'none' ? 0 : e.cost.amountNanos;
      if (settled <= cap) continue;
      const before = events.slice(0, events.indexOf(e));
      expect(before.some((x) => x.type === 'budget_hit' && x.budget === 'spend')).toBe(true);
      break;
    }
  }
  if (pricesKnown) {
    // Attempts settle at their reservation at most (unless the reply overran), never at zero.
    for (const e of calls) {
      const maxOut = requested(e).maxOutputTokens;
      for (const a of e.attempts) {
        if (a.reservation.source === 'none' || a.cost.source === 'none') continue;
        expect(a.cost.amountNanos).toBeGreaterThan(0);
        const out = a.reply?.usage['gen_ai.usage.output_tokens'] ?? 0;
        if (out <= maxOut)
          expect(a.cost.amountNanos).toBeLessThanOrEqual(a.reservation.amountNanos);
      }
    }
  }
  // Usage: each step and the run, against the reference sums.
  for (const e of calls) expect(e.usage).toEqual(stepUsage(e));
  expect(totals.usage).toEqual(runUsage(calls));
  // Every started step has an end, and the run ends exactly once, last.
  const started = eventsOf(events, 'step_started').map((e) => e.index);
  const ended = [...calls, ...eventsOf(events, 'tool_call')].map((e) => e.index);
  const byIndex = (x: number, y: number) => x - y;
  expect([...ended].sort(byIndex)).toEqual([...started].sort(byIndex));
  expect(new Set(started).size).toBe(started.length);
  expect(eventsOf(events, 'run_ended')).toHaveLength(1);
  expect(events.at(-1)?.type).toBe('run_ended');
  // Hits are distinct, and no spend hit stands where the cost is unknown.
  expect(new Set(totals.budgetHits).size).toBe(totals.budgetHits.length);
  if (totals.cost.source === 'none') expect(totals.budgetHits).not.toContain('spend');
  // The record and every step parse, and the record's usage is the run's.
  const { record, steps } = foldRun(events, { runId: 1, profileId: 1, stepId: (i) => i + 1 });
  RunRecord.parse(record);
  for (const step of steps) RunStep.parse(step);
  for (const k of KEYS) expect(record[k]).toBe(totals.usage[k]);
}

describe('invariants over random loop runs', () => {
  it.each(Array.from({ length: 200 }, (_, i) => i + 1))('seed %i', async (seed) => {
    const g = generator(seed);
    const knownCost = g.next() < 0.6;
    const maxOutputTokens = g.int(20, 400);
    const deadlineMs = g.int(10, 400) * 100;
    const finalCallMs = Math.min(15_000, Math.floor(deadlineMs / 5));
    const workMs = deadlineMs - finalCallMs;
    // Ties: a first call landing on the work deadline, a final call landing on the run deadline.
    const script = randomScript(g, knownCost, maxOutputTokens, true, [workMs, finalCallMs]);
    const fake = new FakeAdapter(script);
    const { adapter, starts } = timed(g, fake);
    const choiceNone = g.pick(['yes', 'no', 'unknown'] as const);
    const base = endpointFor(fake, {
      prices: g.pick(PRICE_CHOICES),
      capabilities: { supportsToolChoiceNone: choiceNone },
    });
    const endpoint = { ...base, adapter };
    endpoint.breaker.open = g.next() < 0.03;
    const cap = g.int(2_500_000, 20_000_000);
    const theBudget = budget({
      maxTurns: g.int(1, 6),
      deadlineMs,
      maxInputTokens: g.int(50, 600),
      maxSpend: { amountNanos: cap, currency: 'USD' },
    });
    // A per-call limit equal to the work deadline is a tie too.
    const perCallMs = g.pick([null, 5000, workMs]);
    const controller = new AbortController();
    const cancel = maybeCancel(g, controller, 30_000);
    let callsAtCancel: number | null = null;
    controller.signal.addEventListener('abort', () => {
      callsAtCancel = fake.calls.length;
    });
    const finalMax = g.pick([undefined, maxOutputTokens + 50, 10]);
    const options = agentOptions(endpoint, {
      tools: [echo, sleepy],
      budget: theBudget,
      maxOutputTokens,
      finalMaxOutputTokens: finalMax,
      perCallMs,
      signal: controller.signal,
      onTruncated: () => g.pick(['finisher', 'forced_finish', 'answer'] as const),
    });
    const result = await drive(runAgent(options));
    const events = result.events;
    const deadlineAt = T0 + deadlineMs;
    const softDeadline = deadlineAt - finalCallMs;
    const calls = eventsOf(events, 'model_call');

    checkCommon(
      events,
      result,
      theBudget.maxTurns,
      cap,
      fake,
      starts,
      deadlineAt,
      endpoint.prices === PRICES,
    );
    // No adapter call starts after the cancel, and a cancelled run says so.
    if (callsAtCancel !== null) expect(fake.calls).toHaveLength(callsAtCancel);
    if (cancel.at !== null) expect(result.status).toBe('cancelled');
    // Normal calls work to the deadline less the final call's slice; only the final call has more.
    for (const e of calls) {
      const sentBy = requested(e).deadlineAt;
      expect(sentBy).toBeLessThanOrEqual(e.final ? deadlineAt : softDeadline);
    }
    // The breaker heard what the reference says, once per call.
    expect(endpoint.breaker.log).toEqual(expectedBreaker(events, cancel.at, perCallMs));

    // The forced finish: at most one final call, the last, after its forced_finish event.
    const finals = calls.filter((e) => e.final);
    const forced = eventsOf(events, 'forced_finish');
    expect(finals.length).toBeLessThanOrEqual(1);
    expect(forced.length).toBeLessThanOrEqual(1);
    if (finals.length === 1) {
      expect(calls.at(-1)?.final).toBe(true);
      expect(events.indexOf(forced[0] as RunEvent)).toBeLessThan(
        events.indexOf(finals[0] as RunEvent),
      );
    }
    // After a turns or deadline stop the final call is made, unless the run was cancelled, the
    // endpoint was open, or the money left could not cover it (a spend hit then says why).
    const reason = forced[0]?.reason;
    if (
      reason?.kind === 'budget' &&
      (reason.budget === 'turns' || reason.budget === 'deadline') &&
      cancel.at === null &&
      !endpoint.breaker.open
    ) {
      const spendHit = eventsOf(events, 'budget_hit').some((e) => e.budget === 'spend');
      expect(finals.length === 1 || spendHit).toBe(true);
      if (finals.length === 0) expect(result.outcome).toMatchObject({ finalCall: 'not_allowed' });
    }
    // The money kept back: before each normal call there was room for a final call on the
    // transcript as it stood. So where costs stay within their reservations, a final call after a
    // turns or deadline stop is refused only if its worst case on the final transcript exceeds the
    // one the last normal call's check covered.
    const normals = calls.filter((e) => !e.final);
    const lastNormal = normals.at(-1);
    const overran = calls.some((e) =>
      e.attempts.some(
        (a) =>
          a.reply !== null &&
          (a.reply.usage['gen_ai.usage.output_tokens'] ?? 0) > requested(e).maxOutputTokens,
      ),
    );
    if (
      reason?.kind === 'budget' &&
      (reason.budget === 'turns' || reason.budget === 'deadline') &&
      result.outcome.kind === 'finisher' &&
      result.outcome.finalCall === 'not_allowed' &&
      endpoint.prices === PRICES &&
      !overran &&
      cancel.at === null &&
      !endpoint.breaker.open &&
      lastNormal !== undefined
    ) {
      const sent = lastNormal.request as unknown as {
        system: unknown;
        messages: unknown;
        tools: unknown;
        output: unknown;
      };
      const shape = {
        system: sent.system,
        tools: choiceNone === 'yes' ? sent.tools : [],
        toolChoice: { type: choiceNone === 'yes' ? 'none' : 'auto' },
        output: sent.output,
      };
      const capOut = finalMax ?? maxOutputTokens;
      expect(worstAtPrices(shape, result.transcript, capOut)).toBeGreaterThan(
        worstAtPrices(shape, sent.messages, capOut),
      );
    }
    // A failure at or past the work deadline, whatever its kind, ends the call as the deadline:
    // a run fails on a model call only when that call failed before the work deadline.
    if (result.outcome.kind === 'finisher' && result.outcome.reason.kind === 'model_failed') {
      const last = calls.at(-1);
      expect(last?.final).toBe(false);
      expect(last?.endedAt).toBeLessThan(softDeadline);
    }
    // A forced finish happens only with a turn left for it.
    if (finals.length === 1) expect(result.turns).toBeLessThanOrEqual(theBudget.maxTurns);
    // An empty reply to a normal call is never the answer.
    if (result.outcome.kind === 'answer' && !result.outcome.forced) {
      expect(textOf(result.outcome.reply.content).trim()).not.toBe('');
    }
    if (result.outcome.kind === 'finisher' && result.outcome.reason.kind === 'empty_reply') {
      const last = calls.at(-1);
      expect(last?.final).toBe(false);
      expect(textOf(last?.reply?.content ?? []).trim()).toBe('');
    }
  });
});

describe('invariants over random concurrent single calls', () => {
  it.each(Array.from({ length: 150 }, (_, i) => i + 1))('seed %i', async (seed) => {
    const g = generator(seed + 10_000);
    const knownCost = g.next() < 0.6;
    const maxOutputTokens = g.int(20, 400);
    const deadlineMs = g.int(10, 120) * 100;
    // Ties: a call started with the run landing exactly on its deadline.
    const script = randomScript(g, knownCost, maxOutputTokens, false, [deadlineMs]);
    const fake = new FakeAdapter(script);
    const { adapter, starts } = timed(g, fake);
    const base = endpointFor(fake, { role: 'judge', prices: g.pick(PRICE_CHOICES) });
    const endpoint = { ...base, adapter };
    endpoint.breaker.open = g.next() < 0.03;
    const cap = g.int(2_000_000, 15_000_000);
    const theBudget = budget({
      maxTurns: g.int(1, 10),
      deadlineMs,
      maxInputTokens: g.int(50, 600),
      maxSpend: { amountNanos: cap, currency: 'USD' },
    });
    const perCallMs = g.pick([null, 4000, deadlineMs]);
    const controller = new AbortController();
    const run = startRun({
      type: 'fast_search',
      budget: theBudget,
      perCallMs,
      signal: controller.signal,
    });
    const cancel = maybeCancel(g, controller, deadlineMs);
    let callsAtCancel: number | null = null;
    controller.signal.addEventListener('abort', () => {
      callsAtCancel = fake.calls.length;
    });
    // Some calls start together, some later, all on the one run.
    const pending: Promise<CallResult>[] = [];
    for (let i = 0, n = g.int(1, 8); i < n; i++) {
      const spec = callSpec(endpoint, { maxOutputTokens });
      const startAfter = g.pick([0, 0, 0, 100, 1500, 5000]);
      pending.push(
        startAfter === 0
          ? run.call(spec)
          : new Promise((resolve) => setTimeout(resolve, startAfter)).then(() => run.call(spec)),
      );
    }
    const results = await drive(Promise.all(pending));
    const totals = run.end('completed');
    const deadlineAt = T0 + deadlineMs;

    checkCommon(
      run.events,
      totals,
      theBudget.maxTurns,
      cap,
      fake,
      starts,
      deadlineAt,
      endpoint.prices === PRICES,
    );
    if (callsAtCancel !== null) expect(fake.calls).toHaveLength(callsAtCancel);
    if (cancel.at !== null) expect(totals.status).toBe('cancelled');
    // Every call came back with a result, and as many replies as model calls that replied.
    expect(results).toHaveLength(pending.length);
    const replies = eventsOf(run.events, 'model_call').filter((e) => e.reply !== null);
    expect(results.filter((r) => r.kind === 'reply')).toHaveLength(replies.length);
    expect(endpoint.breaker.log).toEqual(expectedBreaker(run.events, cancel.at, perCallMs));
    // A failure at or past the run's deadline, whatever its kind, ends the call as the deadline
    // (calls refused at the gate add more such results), and a failed call failed before it.
    const failedCalls = eventsOf(run.events, 'model_call').filter((e) => e.reply === null);
    const live = (e: ModelCallEvent) => cancel.at === null || e.endedAt < cancel.at;
    const atDeadline = failedCalls.filter((e) => live(e) && e.endedAt >= deadlineAt).length;
    const beforeDeadline = failedCalls.filter((e) => e.endedAt < deadlineAt).length;
    const asDeadline = results.filter((r) => r.kind === 'budget' && r.budget === 'deadline');
    expect(asDeadline.length).toBeGreaterThanOrEqual(atDeadline);
    expect(results.filter((r) => r.kind === 'failed').length).toBeLessThanOrEqual(beforeDeadline);
  });
});
