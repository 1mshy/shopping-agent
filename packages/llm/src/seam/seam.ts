// The WireAdapter seam (S§5.7): one neutral request and one neutral reply. Each adapter maps them
// to one wire; nothing above this file needs a provider's name. Content is read by part type,
// never by position, and the stop outcome is read before any content.
import {
  EFFORT_LEVELS,
  type EndpointCapabilities,
  effortRank,
  type LlmWire,
  type ReasoningEffort,
  type RunStep,
} from '@agentic-dasher/shared';
import { MODEL_VALUE_MAX_DEPTH, textDepthWithin } from './depth.ts';
import type { WireFailure } from './failure.ts';
import type { EndpointKey } from './key.ts';

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };
export type JsonObject = { readonly [key: string]: JsonValue };

// ---- Content parts ----

export interface TextPart {
  readonly type: 'text';
  readonly text: string;
}

interface ToolCallBase {
  readonly type: 'tool_call';
  readonly id: string;
  readonly name: string;
  /** The arguments as the wire sent them (stream fragments joined), for the record. */
  readonly rawArguments: string;
}

/**
 * A tool call. `arguments` is the parsed JSON object; when the text did not parse as one,
 * `argumentsParsed` is false and `arguments` null (the harness counts it as an invalid call). An
 * adapter sending such a call back sends its raw text where the wire takes text, else `{}`.
 */
export type ToolCallPart = ToolCallBase &
  (
    | { readonly argumentsParsed: true; readonly arguments: JsonObject }
    | { readonly argumentsParsed: false; readonly arguments: null }
  );

declare const opaqueBrand: unique symbol;
/** Wire data only its adapter reads. At run time it is plain JSON, so a run record can hold it. */
export type OpaqueData = { readonly [opaqueBrand]: true };

/**
 * Content an adapter must send back unchanged in a later turn and that nothing above the seam may
 * parse, show or summarise: thinking blocks with their signature, redacted thinking, a reasoning
 * record. It is bound to the wire and model that wrote it: an adapter drops a part whose `wire`
 * is not its own or whose `model` is not the endpoint's (a transcript moved to another endpoint).
 */
export interface OpaquePart {
  readonly type: 'opaque';
  readonly wire: LlmWire;
  readonly model: string;
  readonly data: OpaqueData;
}

export type AssistantPart = TextPart | ToolCallPart | OpaquePart;

// ---- Request ----

export interface SystemBlock {
  readonly text: string;
}

export interface UserMessage {
  readonly role: 'user';
  readonly content: readonly TextPart[];
}

/**
 * A model turn, sent back exactly as the reply gave it (transcripts are append-only). An adapter
 * never sends an assistant message with no content (an empty reply, or one left empty once it has
 * dropped opaque parts not its own): it leaves the message out.
 */
export interface AssistantMessage {
  readonly role: 'assistant';
  readonly content: readonly AssistantPart[];
}

/** The result of one tool call. An adapter groups consecutive results where its wire wants. */
export interface ToolResultMessage {
  readonly role: 'tool_result';
  readonly callId: string;
  /** The tool's name: some servers require it on the result (`requiresToolResultName`). */
  readonly name: string;
  readonly content: string;
  readonly isError: boolean;
}

export type Message = UserMessage | AssistantMessage | ToolResultMessage;

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  /** A JSON schema for the arguments, with an object at its root. */
  readonly inputSchema: JsonObject;
  readonly strict: boolean;
}

/** `tool` forces one named tool; `required` forces some tool; `none` forbids tools. */
export type ToolChoice =
  | { readonly type: 'auto' }
  | { readonly type: 'required' }
  | { readonly type: 'none' }
  | { readonly type: 'tool'; readonly name: string };

/**
 * The structured-output ladder (S§5.7), best first. The ladder picks the rung; only the first two
 * reach an adapter as `output`. The tool rung is built from `tools` and `toolChoice`, the text rung
 * is a plain request whose text the ladder extracts.
 */
export const STRUCTURED_OUTPUT_RUNGS = ['json_schema', 'json_object', 'tool', 'text'] as const;
export type StructuredOutputRung = (typeof STRUCTURED_OUTPUT_RUNGS)[number];

/**
 * A native structured-output mode. `json_schema` constrains the reply to `schema`; `json_object`
 * asks only for JSON (the schema goes in the prompt). A wire without the mode fails `unsupported`.
 */
export interface StructuredOutput {
  readonly rung: Extract<StructuredOutputRung, 'json_schema' | 'json_object'>;
  readonly name: string;
  readonly schema: JsonObject;
}

/**
 * One model call. There is no sampling parameter and no prefill (S§5.7): no field for them
 * exists. The budgets are the caller's; `maxOutputTokens` and the deadline are required here.
 */
export interface WireRequest {
  /** In order. The last block closes the cacheable prefix. */
  readonly system: readonly SystemBlock[];
  readonly messages: readonly Message[];
  readonly tools: readonly ToolDefinition[];
  readonly toolChoice: ToolChoice;
  readonly output: StructuredOutput | null;
  /** Always sent explicitly, since the default differs by model; see `effectiveEffort`. */
  readonly effort: ReasoningEffort;
  readonly maxOutputTokens: number;
  /**
   * Marks the tool list and the last system block as a cacheable prefix (S§5.7). The Messages
   * adapter puts its breakpoints there; a wire that caches on its own ignores it.
   */
  readonly cachePrefix: boolean;
  readonly signal: AbortSignal;
  /** The instant (ms since the epoch, as `Date.now()`) after which the call is a `timeout`. */
  readonly deadlineAt: number;
}

// ---- Reply ----

/** Read before any content. */
export type StopOutcome =
  | { readonly kind: 'end_turn' }
  | { readonly kind: 'tool_use' }
  /** Cut short by the output cap or the context window: handled like a truncated batch. */
  | { readonly kind: 'truncated'; readonly limit: 'max_output_tokens' | 'context_window' }
  /**
   * Never retried with the same input; not a circuit-breaker failure. A wire's content filter (a
   * `content_filter` finish) is a refusal with that category, never a failure.
   */
  | {
      readonly kind: 'refusal';
      readonly category: string | null;
      /** The model's own refusal text where the wire has one. Shown to no one as a figure. */
      readonly explanation: string | null;
    };

type ChatStep = Extract<RunStep, { 'gen_ai.operation.name': 'chat' }>;

/** The S§4.4 normalisation, under the run step's attribute names. */
export const USAGE_KEYS = [
  'gen_ai.usage.input_tokens',
  'gen_ai.usage.cache_read.input_tokens',
  'gen_ai.usage.cache_write.input_tokens',
  'gen_ai.usage.output_tokens',
  'gen_ai.usage.reasoning.output_tokens',
] as const satisfies readonly (keyof ChatStep)[];

/**
 * Normalised usage: input includes cache reads and writes, output includes reasoning. Null is
 * "not reported", never zero.
 */
export type Usage = { readonly [K in (typeof USAGE_KEYS)[number]]: number | null };

export interface ReplyTiming {
  /** From sending the request to the end of the reply. */
  readonly durationMs: number;
  /** From sending the request to the first content or reasoning byte; null if not streamed. */
  readonly firstTokenMs: number | null;
  /** Output tokens per second after the first token; null when it cannot be measured. */
  readonly outputTokensPerSecond: number | null;
}

export interface WireReply {
  readonly stop: StopOutcome;
  /** In wire order. Read by type: a reply can begin with opaque parts. */
  readonly content: readonly AssistantPart[];
  readonly usage: Usage;
  /**
   * The provider's own cost as its decimal text, never through a float; null if none.
   * An adapter takes the body's own number text where it can (a JSON parse that keeps it). Where
   * it cannot, it takes `String(number)`, the shortest round-trip text, which `nanosFromDecimal`
   * reads exactly and rounds up; but that number has already passed through a double, so it can
   * be below the provider's figure by under one nano-unit.
   */
  readonly providerCost: string | null;
  readonly responseId: string | null;
  readonly responseModel: string | null;
  /** The wire's stop or finish reasons as sent, for `gen_ai.response.finish_reasons`. */
  readonly finishReasons: readonly string[];
  /** The provider's request id, for the run step. */
  readonly requestId: string | null;
  readonly timing: ReplyTiming;
}

export type WireResult =
  | { readonly ok: true; readonly reply: WireReply }
  | { readonly ok: false; readonly failure: WireFailure };

// ---- Adapter ----

/** What an adapter needs of an endpoint row (S§4.4). */
export interface WireEndpoint {
  readonly baseUrl: string;
  readonly model: string;
  readonly key: EndpointKey | null;
  readonly capabilities: EndpointCapabilities;
}

/**
 * One wire. `call` resolves with a reply or a typed failure and never rejects; it honours the
 * request's AbortSignal and deadline, and does no retries (the harness owns them). The probe will
 * add its own entry points per wire; it is not part of this interface.
 */
export interface WireAdapter {
  readonly wire: LlmWire;
  call(endpoint: WireEndpoint, request: WireRequest): Promise<WireResult>;
}

// ---- Helpers for both sides of the seam ----

/** The tool calls of a reply's content, in order. */
export function toolCallsOf(content: readonly AssistantPart[]): ToolCallPart[] {
  return content.filter((p): p is ToolCallPart => p.type === 'tool_call');
}

/** The text parts of a reply's content, joined. Opaque parts are skipped. */
export function textOf(content: readonly AssistantPart[]): string {
  return content
    .filter((p): p is TextPart => p.type === 'text')
    .map((p) => p.text)
    .join('');
}

/**
 * A tool call from its raw argument text. Empty text is `{}` (some servers send nothing for a tool
 * without arguments); anything that is not a JSON object did not parse, and neither does text that
 * nests deeper than MODEL_VALUE_MAX_DEPTH (decided by a scan of the text, before it is parsed).
 */
export function toolCall(id: string, name: string, rawArguments: string): ToolCallPart {
  const base = { type: 'tool_call', id, name, rawArguments } as const;
  if (rawArguments.trim() === '') return { ...base, argumentsParsed: true, arguments: {} };
  if (!textDepthWithin(rawArguments, MODEL_VALUE_MAX_DEPTH)) {
    return { ...base, argumentsParsed: false, arguments: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawArguments);
  } catch {
    return { ...base, argumentsParsed: false, arguments: null };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ...base, argumentsParsed: false, arguments: null };
  }
  return { ...base, argumentsParsed: true, arguments: parsed as JsonObject };
}

/** Wraps wire data as an opaque part, bound to the wire and model that wrote it. Adapters only. */
export function opaquePart(wire: LlmWire, model: string, data: JsonValue): OpaquePart {
  return { type: 'opaque', wire, model, data: data as unknown as OpaqueData };
}

/** The wire data of an opaque part. For the adapter of `part.wire` only. */
export function opaqueData(part: OpaquePart): JsonValue {
  return part.data as unknown as JsonValue;
}

/**
 * The effort to send to an endpoint, or null to send no effort field (only where the endpoint
 * lists no levels at all). A level the endpoint does not list becomes the next listed level up
 * (or its highest); `off` where reasoning cannot be switched off becomes the lowest listed level,
 * the floor, or the lowest neutral level (`minimal`) while the levels are unknown, for the adapter
 * to map. Otherwise unknown capabilities send what was asked and let the endpoint answer.
 */
export function effectiveEffort(
  requested: ReasoningEffort,
  capabilities: EndpointCapabilities,
): ReasoningEffort | null {
  const levels = capabilities.effortLevels;
  if (requested === 'off') {
    if (capabilities.supportsReasoningOff !== 'no') return 'off';
    if (levels === null) return EFFORT_LEVELS[0];
    return levels[0] ?? null;
  }
  if (levels === null) return requested;
  const up = levels.find((l) => effortRank(l) >= effortRank(requested));
  return up ?? levels.at(-1) ?? null;
}
