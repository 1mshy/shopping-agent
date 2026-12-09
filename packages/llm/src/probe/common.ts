// What both wires' probes ask: the prompts (the ones evals/wire recorded, so a replayed recording
// answers the same question), the tool and the schema, the output cap of every request, and the
// readings shared by both (a tool call, a product record, a verdict from a failure).
import type { CapabilityFlag, EndpointCapabilities } from '@agentic-dasher/shared';
import type { WireFailure } from '../seam/failure.ts';
import {
  type JsonValue,
  type Message,
  type TextPart,
  type ToolDefinition,
  textOf,
  toolCallsOf,
  type WireReply,
  type WireRequest,
} from '../seam/seam.ts';
import type { Outcome, ProbeRun } from './run.ts';

export const SYSTEM =
  'You are a terse assistant used to test an API client. Follow instructions exactly.';
export const READY = 'Reply with the single word: ready.';
export const COUNT = 'Count from 1 to 200, separated by spaces.';
export const PRICE_QUESTION = 'What does the Kindle Paperwhite cost at Amazon? Use the tool.';
export const PARALLEL_QUESTION =
  'Get the price of the Kindle Paperwhite at Amazon and at Best Buy, in parallel.';
export const PRIME_QUESTION = 'Is 391 a prime number? Answer yes or no.';
export const RECORD_QUESTION = 'Describe the Kindle Paperwhite as a product record.';
export const JSON_QUESTION =
  'Return a JSON object with keys "brand" and "model" for the Kindle Paperwhite.';
/** Step 7's prefix: 3,628 tokens on Claude Haiku 5.5 (evals/wire, messages-cache-first). */
export const LONG_PREFIX = [
  SYSTEM,
  ...Array.from(
    { length: 100 },
    (_, i) =>
      `Reference note ${String(i + 1).padStart(3, '0')}: a product listing is identified by brand, model, variant, condition and seller; keep these separate.`,
  ),
].join('\n');

export const GET_PRICE: ToolDefinition = {
  name: 'get_price',
  description: 'Look up the current listed price of a product at one store.',
  inputSchema: {
    type: 'object',
    properties: { product: { type: 'string' }, store: { type: 'string' } },
    required: ['product', 'store'],
    additionalProperties: false,
  },
  strict: false,
};

export const PRODUCT = {
  type: 'object',
  properties: { brand: { type: 'string' }, model: { type: 'string' } },
  required: ['brand', 'model'],
  additionalProperties: false,
} as const;

/**
 * The output cap of every probe request. A tool call costs about 80 output tokens on Claude Haiku
 * 5.5 and two parallel calls 148 (evals/wire), hence the larger caps there.
 */
export const PROBE_CAPS = {
  count: 16,
  developer: 32,
  tool: 128,
  toolResult: 64,
  forced: 256,
  none: 32,
  schema: 64,
  reasoning: 32,
  cache: 16,
} as const;

export const user = (text: string): Message => ({
  role: 'user',
  content: [{ type: 'text', text } satisfies TextPart],
});

/** A probe request under the run's current limits. */
export function ask(run: ProbeRun, over: Partial<WireRequest>): WireRequest {
  return {
    system: [{ text: SYSTEM }],
    messages: [user(READY)],
    tools: [],
    toolChoice: { type: 'auto' },
    output: null,
    effort: 'medium',
    maxOutputTokens: PROBE_CAPS.count,
    cachePrefix: false,
    ...run.limits(),
    ...over,
  };
}

export const replyOf = (r: Outcome): WireReply | null => (r.ok && 'reply' in r ? r.reply : null);
export const failureOf = (r: Outcome): WireFailure | null => (r.ok ? null : r.failure);
/** A request the endpoint refused as wrong (400, 422): what it does not take. */
export const refused = (r: Outcome) => failureOf(r)?.kind === 'bad_request';

/** Calls whose arguments parsed, in a reply; null without a reply. */
export const callsOf = (r: Outcome): number | null => {
  const reply = replyOf(r);
  return reply === null ? null : toolCallsOf(reply.content).filter((c) => c.argumentsParsed).length;
};

/** What every reply shows: the stop outcome, the usage, tool calls and text length. */
export function seenOf(r: Outcome): Record<string, JsonValue> {
  const reply = replyOf(r);
  if (reply === null) return {};
  return {
    stop: reply.stop.kind,
    toolCalls: toolCallsOf(reply.content).length,
    textChars: textOf(reply.content).length,
    inputTokens: reply.usage['gen_ai.usage.input_tokens'],
    outputTokens: reply.usage['gen_ai.usage.output_tokens'],
    reasoningTokens: reply.usage['gen_ai.usage.reasoning.output_tokens'],
    cacheReadTokens: reply.usage['gen_ai.usage.cache_read.input_tokens'],
    cacheWriteTokens: reply.usage['gen_ai.usage.cache_write.input_tokens'],
  };
}

/** Whether a finished reply's whole text is a product record ({brand, model} strings). */
export function isProduct(reply: WireReply): boolean {
  try {
    const v = JSON.parse(textOf(reply.content).trim()) as Record<string, unknown>;
    return typeof v?.brand === 'string' && typeof v.model === 'string';
  } catch {
    return false;
  }
}

/** A structured-output mode's verdict: a record back is yes, prose back or a refusal of the mode no. */
export function modeVerdict(r: Outcome): CapabilityFlag {
  const reply = replyOf(r);
  if (reply === null) return refused(r) ? 'no' : 'unknown';
  if (reply.stop.kind !== 'end_turn') return 'unknown';
  return isProduct(reply) ? 'yes' : 'no';
}

/** A tool step's verdict: a call back is yes, a refused request no, anything else unread. */
export const toolVerdict = (r: Outcome): CapabilityFlag =>
  (callsOf(r) ?? 0) > 0 ? 'yes' : refused(r) ? 'no' : 'unknown';

/** A rate in tokens per second as the record holds it: positive and finite, or null. */
export const rate = (r: Outcome): number | null => {
  const tps = replyOf(r)?.timing.outputTokensPerSecond ?? null;
  return tps !== null && Number.isFinite(tps) && tps > 0 ? tps : null;
};

/** Step 7's verdict from the repeated prefix's second reply. */
export function cacheVerdict(first: Outcome, second: Outcome): CapabilityFlag {
  const a = replyOf(first);
  const b = replyOf(second);
  if (a === null || b === null) return 'unknown';
  return (b.usage['gen_ai.usage.cache_read.input_tokens'] ?? 0) > 0 ? 'yes' : 'no';
}

export type StepFlags = Partial<EndpointCapabilities>;

export interface StepResult {
  readonly flags: StepFlags;
  readonly note?: string;
}

export interface ProbeStep {
  readonly name: string;
  run(caps: EndpointCapabilities): Promise<StepResult>;
}
