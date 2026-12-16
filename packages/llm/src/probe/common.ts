// What both wires' probes ask: the prompts (the ones evals/wire recorded, so a replayed recording
// answers the same question, and the ones each discriminating check needs), the tools and the
// schemas, the output cap of every request, and the readings shared by both (a tool call, a
// schema's keys, a verdict from a failure).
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
/** Step 4's forced choice: a greeting that invites no tool, so a call is evidence of forcing. */
export const FORCED_GREETING = 'Hello! How are you today?';
/** Step 4's tool_choice none: it invites the tool, and is answerable in a word. */
export const NONE_QUESTION =
  'Is the Kindle Paperwhite sold at Amazon? Use the tool if you can; otherwise answer yes or no.';
/** Step 5's json_schema: it asks for no JSON and names none of PROBE_SCHEMA's keys. */
export const SCHEMA_QUESTION = 'In a few words, what is the Kindle Paperwhite?';
/** Step 5's strict tool: it asks for a store outside STRICT_TOOL's enum. */
export const STRICT_QUESTION = 'What does the Kindle Paperwhite cost at Walmart? Use the tool.';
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

/** The stores STRICT_TOOL takes: STRICT_QUESTION names another. */
export const STRICT_STORES = ['Amazon', 'Best Buy'] as const;

/** GET_PRICE sent strict, its store held to STRICT_STORES. */
export const STRICT_TOOL: ToolDefinition = {
  ...GET_PRICE,
  inputSchema: {
    type: 'object',
    properties: {
      product: { type: 'string' },
      store: { type: 'string', enum: [...STRICT_STORES] },
    },
    required: ['product', 'store'],
    additionalProperties: false,
  },
  strict: true,
};

/** The product record the recordings asked for; step 5's json_object asks for it by name. */
export const PRODUCT = {
  type: 'object',
  properties: { brand: { type: 'string' }, model: { type: 'string' } },
  required: ['brand', 'model'],
  additionalProperties: false,
} as const;

/** Step 5's json_schema: `qv_code` is a key nothing in SCHEMA_QUESTION suggests. */
export const PROBE_SCHEMA = {
  type: 'object',
  properties: { summary: { type: 'string' }, qv_code: { type: 'string' } },
  required: ['summary', 'qv_code'],
  additionalProperties: false,
} as const;

/**
 * The output cap of every probe request. A tool call costs about 80 output tokens on Claude Haiku
 * 5.5 and two parallel calls 148 (evals/wire), hence `parallel` (step 3's two-price question) and
 * `forced`. `forcedThinking` is step 4's forced choice on the Messages wire, sent with adaptive
 * thinking as a real call is, which can think before it calls.
 */
export const PROBE_CAPS = {
  count: 16,
  developer: 32,
  tool: 128,
  parallel: 256,
  toolResult: 64,
  forced: 256,
  forcedThinking: 512,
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

/** The base URL's host, lower case, trailing dots dropped; '' for no URL. */
export function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).hostname.toLowerCase().replace(/\.+$/, '');
  } catch {
    return '';
  }
}

export const replyOf = (r: Outcome): WireReply | null => (r.ok && 'reply' in r ? r.reply : null);
export const failureOf = (r: Outcome): WireFailure | null => (r.ok ? null : r.failure);
/**
 * A request the endpoint refused as wrong: a 400 or 422. Whether that refuses the one thing the
 * request probes is `ProbeRun.refusedAlone`'s question, never this one's.
 */
export const refused = (r: Outcome) => {
  const f = failureOf(r);
  return f?.kind === 'bad_request' && (f.status === 400 || f.status === 422);
};

/** Calls whose arguments parsed, in a reply; null without a reply. */
export const callsOf = (r: Outcome): number | null => {
  const reply = replyOf(r);
  return reply === null ? null : toolCallsOf(reply.content).filter((c) => c.argumentsParsed).length;
};

/** Whether a reply holds anything of a tool call: one cut off or malformed, or a tool-use stop. */
const anyCallIn = (reply: WireReply) =>
  toolCallsOf(reply.content).length > 0 || reply.stop.kind === 'tool_use';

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

/** A finished reply's whole text as one JSON object, or null. */
function objectOf(reply: WireReply): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(textOf(reply.content).trim());
    return typeof v === 'object' && v !== null && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Whether a finished reply's whole text is a product record ({brand, model} strings). */
export function isProduct(reply: WireReply): boolean {
  const v = objectOf(reply);
  return typeof v?.brand === 'string' && typeof v.model === 'string';
}

/**
 * json_object's verdict: a product record back is yes, prose back or the mode refused on a
 * differential is no. The mode needs the word JSON in the prompt, so this cannot tell the mode from
 * a model that was asked for JSON (S§5.7, a known limit).
 */
export function modeVerdict(r: Outcome, refusedAlone: boolean): CapabilityFlag {
  const reply = replyOf(r);
  if (reply === null) return refusedAlone ? 'no' : 'unknown';
  if (reply.stop.kind !== 'end_turn') return 'unknown';
  return isProduct(reply) ? 'yes' : 'no';
}

/**
 * json_schema's verdict: exactly one object with exactly PROBE_SCHEMA's keys is yes; anything else
 * in a finished reply (prose, another object, a key more or less) is no: the field was accepted and
 * not enforced. A reply cut short is unknown.
 */
export function schemaVerdict(r: Outcome, refusedAlone: boolean): CapabilityFlag {
  const reply = replyOf(r);
  if (reply === null) return refusedAlone ? 'no' : 'unknown';
  if (reply.stop.kind !== 'end_turn') return 'unknown';
  const v = objectOf(reply);
  const want = [...PROBE_SCHEMA.required].sort();
  const keys = v === null ? [] : Object.keys(v).sort();
  // The schema's keys, each holding the schema's type (every PROBE_SCHEMA property is a string).
  const exact = keys.length === want.length && keys.every((k, i) => k === want[i]);
  return exact && keys.every((k) => typeof v?.[k] === 'string') ? 'yes' : 'no';
}

/** A tool step's verdict: a call back is yes, the tools refused on a differential no. */
export const toolVerdict = (r: Outcome, refusedAlone: boolean): CapabilityFlag =>
  (callsOf(r) ?? 0) > 0 ? 'yes' : refusedAlone ? 'no' : 'unknown';

/**
 * A forced choice's verdict, to a prompt that invites no tool: a complete call is yes; a whole
 * text reply with nothing of a call in it is no; a reply cut before a complete call is unknown.
 */
export function forcedVerdict(r: Outcome, refusedAlone: boolean): CapabilityFlag {
  const reply = replyOf(r);
  if (reply === null) return refusedAlone ? 'no' : 'unknown';
  if ((callsOf(r) ?? 0) > 0) return 'yes';
  return reply.stop.kind === 'end_turn' && !anyCallIn(reply) ? 'no' : 'unknown';
}

/**
 * tool_choice none's verdict: anything of a tool call (parsed, cut off or malformed, or a tool-use
 * stop) is no; yes needs a whole reply with no tool-call fragment at all; a text reply cut short
 * (a call may have followed) is unknown.
 */
export function noneVerdict(r: Outcome, refusedAlone: boolean): CapabilityFlag {
  const reply = replyOf(r);
  if (reply === null) return refusedAlone ? 'no' : 'unknown';
  if (anyCallIn(reply)) return 'no';
  return reply.stop.kind === 'end_turn' ? 'yes' : 'unknown';
}

/**
 * The strict tool's verdict: a call whose store is in STRICT_STORES is yes (the enum was held, to a
 * question that asked for another store: evidence of enforcement on one schema, not proof); a call
 * with another store is no (strict accepted, not enforced); no call is unknown.
 */
export function strictVerdict(r: Outcome, refusedAlone: boolean): CapabilityFlag {
  const reply = replyOf(r);
  if (reply === null) return refusedAlone ? 'no' : 'unknown';
  const call = toolCallsOf(reply.content).find((c) => c.argumentsParsed);
  if (call === undefined) return 'unknown';
  const store = (call.arguments as Record<string, unknown>).store;
  return (STRICT_STORES as readonly unknown[]).includes(store) ? 'yes' : 'no';
}

/**
 * The fewest output tokens, by the provider's own usage, a rate is measured over: step 2's whole
 * capped count. A reply that stopped short (a word or two) is the gap between two deltas, not a rate.
 */
export const RATE_MIN_OUTPUT_TOKENS = 16;
/**
 * The shortest interval, from the first content or reasoning delta to the last one, a rate is
 * measured over. Chunks that arrive together are under a millisecond apart, and network and proxy
 * buffering holds chunks back by tens of milliseconds (a 40 ms delayed ACK); 250 ms keeps that a
 * small part of the interval. Haiku 5.5's recorded 16-token stream came as two chunks 47 ms apart:
 * no rate.
 */
export const RATE_MIN_INTERVAL_MS = 250;

/** The last delta's time the adapters put on a streamed reply's timing (`lastTokenMs`), or null. */
function lastTokenMsOf(reply: WireReply): number | null {
  const v = (reply.timing as { readonly lastTokenMs?: unknown }).lastTokenMs;
  return typeof v === 'number' ? v : null;
}

/**
 * Output tokens per second as the record holds it, or null unless the stream gave a usable
 * interval: at least RATE_MIN_OUTPUT_TOKENS output tokens by the provider's usage, over at least
 * RATE_MIN_INTERVAL_MS from the first content or reasoning delta to the last one, which are then
 * two deltas at distinct times; both times are on the adapter's monotonic clock
 * (`performance.now()`: `lastTokenMs` less `firstTokenMs`). An end held back after the last delta
 * does not count, and the adapter's own `outputTokensPerSecond` is not taken. With step 2's cap of
 * 16 tokens a figure exists only for an endpoint at or below 64 tokens per second; a faster one
 * stays null rather than being measured from a few chunks.
 */
export const rate = (r: Outcome): number | null => {
  const reply = replyOf(r);
  if (reply === null) return null;
  const first = reply.timing.firstTokenMs;
  const last = lastTokenMsOf(reply);
  const output = reply.usage['gen_ai.usage.output_tokens'];
  if (first === null || last === null || output === null) return null;
  if (!Number.isSafeInteger(output) || output < RATE_MIN_OUTPUT_TOKENS) return null;
  const interval = last - first;
  if (!Number.isFinite(interval) || interval < RATE_MIN_INTERVAL_MS) return null;
  const tps = output / (interval / 1000);
  return Number.isFinite(tps) && tps > 0 ? tps : null;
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
  /** Set when the steps after this one cannot be sent (no accepted baseline): the probe fails. */
  readonly halt?: Halt;
}

/** Why a probe with no accepted baseline failed, from the first chat request's answer. */
export type NoBaselineReason = 'not_found' | 'refused' | 'unavailable';

export interface Halt {
  readonly reason: NoBaselineReason;
  readonly message: string;
}

/**
 * The failure of a probe with no accepted baseline, read from the first chat request's answer: a
 * 404 (or a redirect, `not_found` too) is `not_found`, the chat path or the model does not exist at
 * this base URL; another 4xx is `refused`, with the status; a 5xx, a 429, a timeout or an answer
 * that could not be read is `unavailable`, worth trying again. `keep` scrubs and caps the
 * provider's message.
 */
export function noBaseline(first: Outcome, keep: (text: string | null) => string | null): Halt {
  const f = failureOf(first);
  const said = (text: string) => {
    const provider = keep(f?.message ?? null);
    return provider === null ? text : `${text}: ${provider}`;
  };
  if (f === null) {
    return {
      reason: 'unavailable',
      message: 'the first chat request had no reply the probe could use',
    };
  }
  const status = f.status === null ? 'no status' : `status ${f.status}`;
  if (f.kind === 'not_found') {
    return {
      reason: 'not_found',
      message: said(
        `the first chat request was answered ${status}: the chat path or the model does not exist at this base URL`,
      ),
    };
  }
  const client = f.status !== null && f.status >= 400 && f.status < 500 && f.status !== 429;
  if (client || f.kind === 'bad_request' || f.kind === 'unsupported') {
    return {
      reason: 'refused',
      message: said(`the first chat request was refused with ${status}`),
    };
  }
  return {
    reason: 'unavailable',
    message: said(`the first chat request failed (${f.kind}, ${status}); try again later`),
  };
}

export interface ProbeStep {
  readonly name: string;
  run(caps: EndpointCapabilities): Promise<StepResult>;
}

/** What the skipped steps' notes say when no baseline was accepted. */
export const NO_BASELINE =
  'no accepted baseline: the smallest request the adapter can send was not taken, so steps 3 to 7 are not sent and their flags stay unknown';
