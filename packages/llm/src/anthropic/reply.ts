// A Messages reply (an SSE stream, or a whole JSON message) as the neutral reply (seam.ts), read as
// S§5.7 says: the stop reason before any content, content by block type, the usage of the last
// `message_delta`. Event and field names are the SDK 1.12.0 types' (RawMessageStreamEvent,
// ContentBlock, MessageDeltaUsage, RefusalStopDetails, StopReason) and the recordings'.
import { depthWithin, jsonText, MODEL_VALUE_MAX_DEPTH, textDepthWithin } from '../seam/depth.ts';
import type { EndpointKey } from '../seam/key.ts';
import {
  type AssistantPart,
  type JsonObject,
  type JsonValue,
  opaquePart,
  type ReplyTiming,
  type StopOutcome,
  toolCall,
  type Usage,
  type WireReply,
} from '../seam/seam.ts';

type Obj = Record<string, unknown>;
const isObject = (x: unknown): x is Obj => typeof x === 'object' && x !== null && !Array.isArray(x);
const str = (x: unknown): string | null => (typeof x === 'string' ? x : null);
/**
 * A wire value's type for a problem message: a string, cut to 40 characters, else a fixed word.
 * A raw value of any other type is never stringified (an array 10,000 deep makes `join` throw).
 */
const typeName = (x: unknown): string => (typeof x === 'string' ? x.slice(0, 40) : 'untyped');
const count = (x: unknown): number | null =>
  typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 ? x : null;

/** The usage counts the wire reports, before normalisation. Null is "not reported". */
interface RawUsage {
  readonly input: number | null;
  readonly cacheRead: number | null;
  readonly cacheWrite: number | null;
  readonly output: number | null;
  readonly thinking: number | null;
}

function rawUsage(u: unknown): RawUsage | null {
  if (!isObject(u)) return null;
  const details = u.output_tokens_details;
  return {
    input: count(u.input_tokens),
    cacheRead: count(u.cache_read_input_tokens),
    cacheWrite: count(u.cache_creation_input_tokens),
    output: count(u.output_tokens),
    thinking: isObject(details) ? count(details.thinking_tokens) : null,
  };
}

/**
 * S§5.7 "Usage": `input_tokens` excludes cached tokens on this wire, so the normalised input is
 * `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`; output is
 * `output_tokens` (thinking included); reasoning is `output_tokens_details.thinking_tokens`.
 */
export function normaliseMessagesUsage(u: RawUsage): Usage {
  return {
    'gen_ai.usage.input_tokens':
      u.input === null ? null : u.input + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0),
    'gen_ai.usage.cache_read.input_tokens': u.cacheRead,
    'gen_ai.usage.cache_write.input_tokens': u.cacheWrite,
    'gen_ai.usage.output_tokens': u.output,
    'gen_ai.usage.reasoning.output_tokens': u.thinking,
  };
}

/** The final counts: each from the last `message_delta` where it has it, else `message_start`. */
function merged(start: RawUsage | null, delta: RawUsage | null): RawUsage | null {
  if (delta === null) return start;
  if (start === null) return delta;
  return {
    input: delta.input ?? start.input,
    cacheRead: delta.cacheRead ?? start.cacheRead,
    cacheWrite: delta.cacheWrite ?? start.cacheWrite,
    output: delta.output ?? start.output,
    thinking: delta.thinking ?? start.thinking,
  };
}

/** The neutral stop outcome of a stop reason, or null where the outcome cannot hold it. */
function stopOutcome(
  reason: string,
  details: unknown,
  key: EndpointKey | null,
): StopOutcome | null {
  switch (reason) {
    case 'end_turn':
      return { kind: 'end_turn' };
    case 'tool_use':
      return { kind: 'tool_use' };
    case 'max_tokens':
      return { kind: 'truncated', limit: 'max_output_tokens' };
    case 'model_context_window_exceeded':
      return { kind: 'truncated', limit: 'context_window' };
    case 'refusal': {
      const d = isObject(details) ? details : {};
      const explanation = str(d.explanation);
      return {
        kind: 'refusal',
        category: str(d.category),
        explanation: explanation === null || key === null ? explanation : key.scrub(explanation),
      };
    }
    default:
      // `pause_turn` (a server-tool turn, never asked for here), `stop_sequence` (no stop
      // sequences are sent) and any reason added later.
      return null;
  }
}

/**
 * One content block as it accumulates. Opaque blocks keep every field the wire sent. `unknown`
 * says the block's type is none this adapter reads (S§5.7): it is held opaque all the same, and
 * `json` gathers its `input_json_delta` fragments.
 */
type Block =
  | { readonly kind: 'text'; text: string }
  | {
      readonly kind: 'tool';
      readonly id: string;
      readonly name: string;
      json: string;
      readonly start: unknown;
    }
  | {
      readonly kind: 'opaque';
      readonly data: Obj;
      readonly unknown: boolean;
      json: string;
      /** The block's own list of citations, once a delta has added one. */
      citations: unknown[] | null;
    };

const opaque = (block: Obj, unknown = false): Block => ({
  kind: 'opaque',
  data: { ...block },
  unknown,
  json: '',
  citations: null,
});

/** A block of a server-side tool: its call (`server_tool_use`, `mcp_…`) or its result. */
const isServerToolBlock = (type: string) =>
  type === 'server_tool_use' || type.startsWith('mcp_') || type.endsWith('_tool_result');

function startBlock(block: unknown): Block | string {
  if (!isObject(block)) return 'a content block that is not an object';
  switch (block.type) {
    case 'text':
      return { kind: 'text', text: str(block.text) ?? '' };
    case 'tool_use': {
      const id = str(block.id);
      const name = str(block.name);
      if (id === null || name === null) return 'a tool_use block without an id or a name';
      return { kind: 'tool', id, name, json: '', start: block.input };
    }
    case 'thinking':
      if (str(block.thinking) === null || str(block.signature) === null) {
        return 'a thinking block without its text or signature';
      }
      return opaque(block);
    case 'redacted_thinking':
      if (str(block.data) === null) return 'a redacted_thinking block without data';
      return opaque(block);
    default:
      if (typeof block.type !== 'string' || block.type === '') {
        return 'a content block without a type';
      }
      // S§5.7: no server-side tools are ever asked for, so one of their blocks is a wrong
      // answer, never kept or sent back.
      if (isServerToolBlock(block.type)) {
        return `a ${block.type} block, from a server-side tool this adapter never asks for`;
      }
      // A block type added later is kept in its place, opaque, and goes back unchanged: failing
      // the call on it would fail every call to an endpoint that sends it, and open the breaker.
      return opaque(block, true);
  }
}

/**
 * A delta on a block of a type this adapter does not read, folded into the raw block, or false
 * when it cannot be (a problem, as on a known block). Three shapes only:
 * - `input_json_delta`: its fragments gather into `json`, for `input` at the end (as a tool call's);
 * - `citations_delta`: its citation is added to `citations`;
 * - `<field>_delta` with exactly one other member, `<field>`, a string: appended to the block's own
 *   `<field>`, which must already be a string (`text_delta` → `text`). No field is ever added, and
 *   none is changed by a delta that does not name it.
 */
function applyUnknownDelta(block: Block & { kind: 'opaque' }, delta: Obj): boolean {
  if (delta.type === 'input_json_delta') {
    if (typeof delta.partial_json !== 'string') return false;
    block.json += delta.partial_json;
    return true;
  }
  if (delta.type === 'citations_delta') {
    if (delta.citation === undefined) return false;
    if (block.citations === null) {
      const sent = block.data.citations ?? [];
      if (!Array.isArray(sent)) return false;
      block.citations = [...sent];
      block.data.citations = block.citations;
    }
    block.citations.push(delta.citation);
    return true;
  }
  const field = typeof delta.type === 'string' ? /^(.+)_delta$/.exec(delta.type)?.[1] : undefined;
  if (field === undefined || field === 'type' || field === '__proto__') return false;
  const members = Object.keys(delta);
  if (members.length !== 2 || !Object.hasOwn(delta, field)) return false;
  const value = delta[field];
  if (typeof value !== 'string' || !Object.hasOwn(block.data, field)) return false;
  const current = block.data[field];
  if (typeof current !== 'string') return false;
  block.data[field] = `${current}${value}`;
  return true;
}

/** Whether a delta carries non-empty text, thinking text or tool-argument text. */
function carriesText(delta: unknown): boolean {
  if (!isObject(delta)) return false;
  const text =
    delta.type === 'text_delta'
      ? delta.text
      : delta.type === 'thinking_delta'
        ? delta.thinking
        : delta.type === 'input_json_delta'
          ? delta.partial_json
          : null;
  return typeof text === 'string' && text !== '';
}

/** Applies a delta; returns a problem in words, or null. */
function applyDelta(block: Block, delta: unknown): string | null {
  if (!isObject(delta)) return 'a delta that is not an object';
  const type = delta.type;
  if (block.kind === 'text' && type === 'text_delta' && typeof delta.text === 'string') {
    block.text += delta.text;
    return null;
  }
  if (
    block.kind === 'tool' &&
    type === 'input_json_delta' &&
    typeof delta.partial_json === 'string'
  ) {
    block.json += delta.partial_json;
    return null;
  }
  if (block.kind === 'opaque' && block.unknown && applyUnknownDelta(block, delta)) return null;
  if (block.kind === 'opaque' && block.data.type === 'thinking') {
    if (type === 'thinking_delta' && typeof delta.thinking === 'string') {
      block.data.thinking = `${String(block.data.thinking)}${delta.thinking}`;
      return null;
    }
    if (type === 'signature_delta' && typeof delta.signature === 'string') {
      block.data.signature = `${String(block.data.signature)}${delta.signature}`;
      return null;
    }
  }
  return `a ${typeName(type)} delta on a ${block.kind === 'opaque' ? typeName(block.data.type) : block.kind} block`;
}

function jsonObject(text: string): Obj | null {
  try {
    const value: unknown = JSON.parse(text);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * A block as a part, or a problem in words. An opaque block nested deeper than
 * MODEL_VALUE_MAX_DEPTH fails the reply: it cannot be held above the seam, and dropping it would
 * send the next turn without it. Depth is checked before anything recursive sees the block.
 */
function partOf(block: Block, model: string): AssistantPart | string {
  if (block.kind === 'text') return { type: 'text', text: block.text };
  if (block.kind === 'opaque') {
    // An unknown block's input fragments become its `input` when they parse to an object; when
    // they do not (a block cut by max_tokens), the block keeps the `input` it started with.
    if (block.json !== '') {
      if (!textDepthWithin(block.json, MODEL_VALUE_MAX_DEPTH)) return DEEP_BLOCK;
      const input = jsonObject(block.json);
      if (input !== null) block.data.input = input;
    }
    if (!depthWithin(block.data, MODEL_VALUE_MAX_DEPTH)) return DEEP_BLOCK;
    return opaquePart('anthropic_messages', model, block.data as JsonValue);
  }
  // Arguments arrive as `input_json_delta` fragments, the first one empty; a block that came
  // whole (a non-streamed reply) has its `input` already, written out without recursion (an
  // `input` too deep is then kept unparsed by toolCall's scan).
  if (block.json !== '') return toolCall(block.id, block.name, block.json);
  const start = block.start;
  const whole = isObject(start) && Object.keys(start).length > 0 ? jsonText(start) : '';
  return toolCall(block.id, block.name, whole);
}

const DEEP_BLOCK = `a content block nested deeper than ${MODEL_VALUE_MAX_DEPTH} levels`;

/** The blocks as parts, in order, or the first problem. */
function partsOf(blocks: readonly Block[], model: string): AssistantPart[] | string {
  const parts: AssistantPart[] = [];
  for (const block of blocks) {
    const part = partOf(block, model);
    if (typeof part === 'string') return part;
    parts.push(part);
  }
  return parts;
}

/** What ended the reading of a reply: a reply, or a problem with the usage seen so far. */
export type Finished =
  | { readonly ok: true; readonly reply: WireReply }
  | { readonly ok: false; readonly message: string; readonly usage: Usage | null };

export interface ReplyContext {
  /** The endpoint's model: opaque parts are bound to it. */
  readonly model: string;
  readonly key: EndpointKey | null;
  readonly requestId: string | null;
  /** `performance.now()` when the request was sent. */
  readonly sentAt: number;
}

/** Reads a Messages event stream one event at a time. */
export class StreamReader {
  readonly #ctx: ReplyContext;
  #id: string | null = null;
  #model: string | null = null;
  #startUsage: RawUsage | null = null;
  #deltaUsage: RawUsage | null = null;
  #stopReason: string | null = null;
  #stopDetails: unknown = null;
  #sawStart = false;
  #sawDelta = false;
  #sawStop = false;
  #firstTokenAt: number | null = null;
  #lastTokenAt: number | null = null;
  readonly #blocks = new Map<number, Block>();

  constructor(ctx: ReplyContext) {
    this.#ctx = ctx;
  }

  get started(): boolean {
    return this.#sawStart;
  }

  get stopped(): boolean {
    return this.#sawStop;
  }

  /** The usage seen so far, normalised; null before any. */
  usageSoFar(): Usage | null {
    const u = merged(this.#startUsage, this.#deltaUsage);
    return u === null ? null : normaliseMessagesUsage(u);
  }

  #token(now: number): void {
    if (this.#firstTokenAt === null) this.#firstTokenAt = now;
    this.#lastTokenAt = now;
  }

  /** Takes one event; returns a problem in words, or null. */
  handle(event: unknown, now: number): string | null {
    if (!isObject(event)) return 'an event that is not an object';
    if (this.#sawStop) return `an event after message_stop (${typeName(event.type)})`;
    if (event.type !== 'message_start' && !this.#sawStart) {
      return `${typeName(event.type)} before message_start`;
    }
    switch (event.type) {
      case 'message_start': {
        if (this.#sawStart) return 'a second message_start';
        this.#sawStart = true;
        const message = isObject(event.message) ? event.message : {};
        this.#id = str(message.id);
        this.#model = str(message.model);
        this.#startUsage = rawUsage(message.usage);
        return null;
      }
      case 'content_block_start': {
        const index = count(event.index);
        if (index === null || this.#blocks.has(index)) return 'a content block with a bad index';
        const block = startBlock(event.content_block);
        if (typeof block === 'string') return block;
        this.#blocks.set(index, block);
        if (block.kind === 'opaque' && block.data.type === 'redacted_thinking') this.#token(now);
        if (block.kind === 'text' && block.text !== '') this.#token(now);
        return null;
      }
      case 'content_block_delta': {
        const block = this.#blocks.get(count(event.index) ?? -1);
        if (block === undefined) return 'a delta for a content block that was not started';
        // Only a delta that carries text (text, thinking or tool-argument text) marks a token
        // time: an empty delta or a signature carries no token.
        if (carriesText(event.delta)) this.#token(now);
        return applyDelta(block, event.delta);
      }
      case 'content_block_stop':
        return null;
      case 'message_delta': {
        this.#sawDelta = true;
        const delta = isObject(event.delta) ? event.delta : {};
        this.#stopReason = str(delta.stop_reason) ?? this.#stopReason;
        // A later delta that carries no stop details keeps the earlier ones (a refusal's
        // category and explanation).
        if (delta.stop_details !== undefined && delta.stop_details !== null) {
          this.#stopDetails = delta.stop_details;
        }
        this.#deltaUsage = rawUsage(event.usage) ?? this.#deltaUsage;
        return null;
      }
      case 'message_stop':
        this.#sawStop = true;
        return null;
      default:
        // An event type added later carries nothing this reader needs.
        return null;
    }
  }

  /** The reply, once `message_stop` was read. */
  finish(now: number): Finished {
    const usage = this.usageSoFar();
    if (!this.#sawStart) return { ok: false, message: 'the reply is empty', usage };
    if (!this.#sawStop) {
      return { ok: false, message: 'the stream ended without message_stop', usage };
    }
    if (!this.#sawDelta || this.#deltaUsage === null) {
      return { ok: false, message: 'the stream had no message_delta with usage', usage };
    }
    const content = partsOf(
      [...this.#blocks.entries()].sort(([a], [b]) => a - b).map(([, block]) => block),
      this.#ctx.model,
    );
    if (typeof content === 'string') return { ok: false, message: content, usage };
    const firstTokenMs = this.#firstTokenAt === null ? null : this.#firstTokenAt - this.#ctx.sentAt;
    return finishReply(
      {
        stopReason: this.#stopReason,
        stopDetails: this.#stopDetails,
        content,
        usage: usage as Usage,
        id: this.#id,
        model: this.#model,
        firstTokenAt: this.#firstTokenAt,
        firstTokenMs,
        lastTokenMs: this.#lastTokenAt === null ? null : this.#lastTokenAt - this.#ctx.sentAt,
      },
      this.#ctx,
      now,
    );
  }
}

interface Read {
  readonly stopReason: string | null;
  readonly stopDetails: unknown;
  readonly content: readonly AssistantPart[];
  readonly usage: Usage;
  readonly id: string | null;
  readonly model: string | null;
  readonly firstTokenAt: number | null;
  readonly firstTokenMs: number | null;
  readonly lastTokenMs: number | null;
}

/**
 * ReplyTiming plus `lastTokenMs`: from sending the request to the last content or reasoning delta
 * (null if not streamed). The seam's ReplyTiming does not name it yet; it rides on the reply's
 * timing object, for the probe's rate (S§5.7).
 */
export interface MessagesReplyTiming extends ReplyTiming {
  readonly lastTokenMs: number | null;
}

/** The stop reason first: content is only taken once it maps to a neutral outcome. */
function finishReply(read: Read, ctx: ReplyContext, now: number): Finished {
  if (read.stopReason === null) {
    return { ok: false, message: 'the reply has no stop reason', usage: read.usage };
  }
  const stop = stopOutcome(read.stopReason, read.stopDetails, ctx.key);
  if (stop === null) {
    return {
      ok: false,
      message: `stop reason ${read.stopReason}, which the neutral outcome cannot hold`,
      usage: read.usage,
    };
  }
  if (stop.kind === 'tool_use' && !read.content.some((p) => p.type === 'tool_call')) {
    return { ok: false, message: 'stop reason tool_use with no tool call', usage: read.usage };
  }
  const output = read.usage['gen_ai.usage.output_tokens'];
  const generating = read.firstTokenAt === null ? 0 : (now - read.firstTokenAt) / 1000;
  const scrub = (s: string | null) => (s === null || ctx.key === null ? s : ctx.key.scrub(s));
  const timing: MessagesReplyTiming = {
    durationMs: now - ctx.sentAt,
    firstTokenMs: read.firstTokenMs,
    lastTokenMs: read.lastTokenMs,
    outputTokensPerSecond:
      output !== null && output > 0 && generating > 0 ? output / generating : null,
  };
  return {
    ok: true,
    reply: {
      stop,
      content: read.content,
      usage: read.usage,
      providerCost: null,
      responseId: scrub(read.id),
      responseModel: scrub(read.model),
      finishReasons: [read.stopReason],
      requestId: scrub(ctx.requestId),
      timing,
    },
  };
}

/** A whole JSON message (a 2xx that is not an event stream), read like a finished stream. */
export function readWholeMessage(text: string, ctx: ReplyContext, now: number): Finished {
  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    return { ok: false, message: 'the reply is neither an event stream nor JSON', usage: null };
  }
  if (!isObject(message) || message.type !== 'message' || !Array.isArray(message.content)) {
    return { ok: false, message: 'the JSON reply is not a message', usage: null };
  }
  const raw = rawUsage(message.usage);
  const usage = raw === null ? null : normaliseMessagesUsage(raw);
  if (usage === null) return { ok: false, message: 'the message has no usage', usage };
  const content: AssistantPart[] = [];
  for (const b of message.content as unknown[]) {
    const block = startBlock(b);
    if (typeof block === 'string') return { ok: false, message: block, usage };
    const part = partOf(block, ctx.model);
    if (typeof part === 'string') return { ok: false, message: part, usage };
    content.push(part);
  }
  return finishReply(
    {
      stopReason: str(message.stop_reason),
      stopDetails: message.stop_details ?? null,
      content,
      usage,
      id: str(message.id),
      model: str(message.model),
      firstTokenAt: null,
      firstTokenMs: null,
      lastTokenMs: null,
    },
    ctx,
    now,
  );
}

/** For the probe: a model record's fields, and its capability tree as sent. */
export interface MessagesModelRecord {
  readonly id: string;
  readonly displayName: string | null;
  /** `max_input_tokens`: the context window. */
  readonly maxInputTokens: number | null;
  /** `max_tokens`: the output cap. */
  readonly maxOutputTokens: number | null;
  /** The `capabilities.effort` levels marked supported, lowest first; null when not stated. */
  readonly effortLevels: readonly MessagesEffortLevel[] | null;
  /** `capabilities.thinking.types`: whether each is supported; null when not stated. */
  readonly thinkingTypes: {
    readonly adaptive: boolean | null;
    readonly disabled: boolean | null;
    readonly enabled: boolean | null;
    readonly betweenTools: boolean | null;
  };
  readonly structuredOutputs: boolean | null;
  /** The whole capability tree as the API sent it, for the probe. */
  readonly capabilities: JsonValue;
}

type MessagesEffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
const WIRE_LEVELS: readonly MessagesEffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];

const supported = (x: unknown): boolean | null =>
  isObject(x) && typeof x.supported === 'boolean' ? x.supported : null;

/** A model record (`GET /v1/models/{id}`, or one item of the list), or null if it is not one. */
export function modelRecord(raw: unknown): MessagesModelRecord | null {
  if (!isObject(raw)) return null;
  const id = str(raw.id);
  if (id === null) return null;
  const caps = isObject(raw.capabilities) ? raw.capabilities : null;
  const effort = caps !== null && isObject(caps.effort) ? caps.effort : null;
  const thinking = caps !== null && isObject(caps.thinking) ? caps.thinking : null;
  const types = thinking !== null && isObject(thinking.types) ? thinking.types : {};
  return {
    id,
    displayName: str(raw.display_name),
    maxInputTokens: count(raw.max_input_tokens),
    maxOutputTokens: count(raw.max_tokens),
    effortLevels:
      effort === null
        ? null
        : effort.supported === false
          ? []
          : WIRE_LEVELS.filter((level) => supported(effort[level]) === true),
    thinkingTypes: {
      adaptive: supported(types.adaptive),
      disabled: supported(types.disabled),
      enabled: supported(types.enabled),
      betweenTools: supported(types.between_tools),
    },
    structuredOutputs: caps === null ? null : supported(caps.structured_outputs),
    capabilities: (caps ?? null) as JsonObject | null,
  };
}
