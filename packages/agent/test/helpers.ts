// Shared test fixtures for the harness: a fake clock (Vitest's fake timers, which also drive the
// FakeAdapter's delays), one endpoint with simple prices, a recording breaker and an echo tool.

import {
  EndpointKey,
  type Message,
  toolCall,
  type Usage,
  type WireReply,
} from '@agentic-dasher/llm';
import { type FakeAdapter, fakeReply } from '@agentic-dasher/llm/testing';
import {
  type EndpointCapabilities,
  type EndpointPrices,
  type RunBudget,
  UNKNOWN_CAPABILITIES,
} from '@agentic-dasher/shared';
import { vi } from 'vitest';
import { z } from 'zod';
import {
  type AgentOptions,
  type CallSpec,
  defineTool,
  type EndpointBreaker,
  type RunEndpoint,
  type RunEvent,
} from '../src/index.ts';

export const T0 = Date.UTC(2026, 11, 7, 12, 0, 0);

export function useFakeClock(): void {
  vi.useFakeTimers({ now: T0 });
}

/** Every token costs 1,000 nano-units ($1 per million) in every part, so costs are easy to check. */
export const NANOS_PER_TOKEN = 1000;
export const PRICES: EndpointPrices = {
  currency: 'USD',
  standard: {
    inputNanosPerMTok: 1_000_000_000,
    outputNanosPerMTok: 1_000_000_000,
    cacheReadNanosPerMTok: 1_000_000_000,
    cacheWriteNanosPerMTok: 1_000_000_000,
  },
  longPrompt: null,
};
/** The cost of `fakeReply`'s usage (100 input, 20 output) at PRICES. */
export const REPLY_COST = 120 * NANOS_PER_TOKEN;

export class RecordingBreaker implements EndpointBreaker {
  open = false;
  readonly log: string[] = [];
  isOpen(): boolean | Promise<boolean> {
    return this.open;
  }
  recordSuccess(): void {
    this.log.push('success');
  }
  recordFailure(kind: string): void {
    this.log.push(`failure:${kind}`);
  }
}

export interface TestEndpoint extends RunEndpoint {
  readonly breaker: RecordingBreaker;
}

export function endpointFor(
  fake: FakeAdapter,
  patch: {
    prices?: EndpointPrices | null;
    capabilities?: Partial<EndpointCapabilities>;
    role?: RunEndpoint['role'];
  } = {},
): TestEndpoint {
  return {
    adapter: fake,
    endpoint: {
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'fake-model',
      key: null,
      capabilities: { ...UNKNOWN_CAPABILITIES, ...patch.capabilities },
    },
    role: patch.role ?? 'chat',
    prices: patch.prices === undefined ? PRICES : patch.prices,
    breaker: new RecordingBreaker(),
  };
}

export function budget(patch: Partial<RunBudget> = {}): RunBudget {
  return {
    maxTurns: 8,
    deadlineMs: 60_000,
    maxInputTokens: 1_000_000,
    maxSpend: { amountNanos: 1_000_000_000, currency: 'USD' },
    ...patch,
  };
}

export function usage(
  input: number | null,
  output: number | null,
  cacheRead: number | null = 0,
  cacheWrite: number | null = 0,
  reasoning: number | null = 0,
): Usage {
  return {
    'gen_ai.usage.input_tokens': input,
    'gen_ai.usage.cache_read.input_tokens': cacheRead,
    'gen_ai.usage.cache_write.input_tokens': cacheWrite,
    'gen_ai.usage.output_tokens': output,
    'gen_ai.usage.reasoning.output_tokens': reasoning,
  };
}

export const echo = defineTool({
  definition: {
    name: 'echo',
    description: 'Echoes its text.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    strict: true,
  },
  schema: z.strictObject({ text: z.string() }),
  execute: ({ text }) => `echo:${text}`,
});

/** A reply calling `echo` once. */
export function callEcho(id: string, text: string, overrides: Partial<WireReply> = {}): WireReply {
  return fakeReply([toolCall(id, 'echo', JSON.stringify({ text }))], overrides);
}

export const USER: readonly Message[] = [
  { role: 'user', content: [{ type: 'text', text: 'Find a kettle.' }] },
];

/** The finisher every test uses: its output names why it ran. */
export function finisher(state: { readonly reason: { readonly kind: string } }): string {
  return `finisher:${state.reason.kind}`;
}

/** A single call for `run.call`: a judge prompt over USER. */
export function callSpec(endpoint: RunEndpoint, patch: Partial<CallSpec> = {}): CallSpec {
  return {
    endpoint,
    promptVersion: 'judge-1',
    system: [{ text: 'Judge.' }],
    messages: USER,
    effort: 'low',
    maxOutputTokens: 300,
    ...patch,
  };
}

/** The endpoint with a key, as a saved endpoint row has one. */
export function withKey<E extends RunEndpoint>(endpoint: E, secret: string): E {
  return { ...endpoint, endpoint: { ...endpoint.endpoint, key: new EndpointKey(secret) } };
}

export function agentOptions(
  endpoint: RunEndpoint,
  patch: Partial<AgentOptions<string>> = {},
): AgentOptions<string> {
  return {
    type: 'chat',
    budget: budget(),
    endpoint,
    promptVersion: 'chat-1',
    system: [{ text: 'You help people shop.' }],
    messages: USER,
    tools: [echo],
    effort: 'low',
    maxOutputTokens: 1000,
    finisher,
    ...patch,
  };
}

/** Runs the fake timers until the promise settles, so delays and sleeps pass in fake time. */
export async function drive<T>(promise: Promise<T>): Promise<T> {
  let done = false;
  promise.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  for (let i = 0; i < 10_000; i++) {
    // Let every pending microtask and every timer due now run before moving the clock on.
    await vi.advanceTimersByTimeAsync(0);
    if (done) break;
    await vi.advanceTimersToNextTimerAsync();
  }
  return promise;
}

export function eventsOf<K extends RunEvent['type']>(
  events: readonly RunEvent[],
  type: K,
): Extract<RunEvent, { type: K }>[] {
  return events.filter((e): e is Extract<RunEvent, { type: K }> => e.type === type);
}

/** The costs each attempt of each model call settled at, in nano-units (null when unknown). */
export function attemptCosts(events: readonly RunEvent[]): (number | null)[][] {
  return eventsOf(events, 'model_call').map((e) =>
    e.attempts.map((a) => (a.cost.source === 'none' ? null : a.cost.amountNanos)),
  );
}
