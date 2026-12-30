// A Chat Completions reply, streamed or whole, read into the neutral reply (S§5.7). Chunks are
// folded into one state: text, the wire's refusal text, reasoning from three field names
// (`reasoning`, `reasoning_content`, LiteLLM's `thinking_blocks`) and from a leading `<think>`
// block in the text, tool calls assembled by index, the finish reason, usage and the provider's
// cost. Only choice 0 is read (a choice with no index counts as 0), and after its finish reason
// only usage is read from later chunks. The stop outcome is decided from the refusal text and the
// finish reason before any content is read into parts.
//
// What this reader detects as an invalid response: an event or body that is not a JSON object (a
// bare `[]` included), a stream that ended with no finish reason (cut short), a `tool_calls`
// finish with no call, a call with no name, two calls with one id, an unknown finish reason, a
// legacy `function_call` finish (legacy function calling is not supported: tools are sent as
// `tools`), and more tool calls than the bound. A truncated reply (`length`) is a typed stop
// outcome, not a failure; whether a structured reply's items are all there is the
// structured-output ladder's to check.
import { nanosFromDecimal } from '../cost/cost.ts';
import { depthWithin, jsonText, MODEL_VALUE_MAX_DEPTH, textDepthWithin } from '../seam/depth.ts';
import {
  type AssistantPart,
  type JsonValue,
  opaquePart,
  type ReplyTiming,
  type StopOutcome,
  toolCall,
  type Usage,
  type WireReply,
} from '../seam/seam.ts';
import type { SseEvent } from './sse.ts';

/**
 * ReplyTiming plus `lastTokenMs`: from sending the request to the last content, reasoning or
 * tool-call delta (null if not streamed). The seam's ReplyTiming does not name it yet; it rides on
 * the reply's timing object, for the probe's rate (S§5.7).
 */
export interface ChatReplyTiming extends ReplyTiming {
  readonly lastTokenMs: number | null;
}

/** What ends a call: the reply is not one, or the provider sent an error inside a 2xx. */
export type ReplyProblem =
  | { readonly kind: 'invalid'; readonly message: string }
  | {
      readonly kind: 'provider_error';
      readonly type: string | null;
      readonly code: string | null;
      readonly message: string | null;
    };

type Obj = { readonly [key: string]: unknown };

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
/** A provider's string, or a number as its text (some send numeric error codes). */
export const str = (v: unknown): string | null =>
  typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : null;
const count = (v: unknown): number | null =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
const invalid = (message: string): ReplyProblem => ({ kind: 'invalid', message });

export const NO_USAGE: Usage = {
  'gen_ai.usage.input_tokens': null,
  'gen_ai.usage.cache_read.input_tokens': null,
  'gen_ai.usage.cache_write.input_tokens': null,
  'gen_ai.usage.output_tokens': null,
  'gen_ai.usage.reasoning.output_tokens': null,
};

/**
 * OpenAI-shaped usage, normalised: `prompt_tokens` already includes cached tokens, and
 * `completion_tokens` includes reasoning. A count that is absent or not a count is null.
 */
function usageOf(u: Obj): Usage {
  const prompt = isObj(u.prompt_tokens_details) ? u.prompt_tokens_details : {};
  const completion = isObj(u.completion_tokens_details) ? u.completion_tokens_details : {};
  return {
    'gen_ai.usage.input_tokens': count(u.prompt_tokens),
    'gen_ai.usage.cache_read.input_tokens': count(prompt.cached_tokens),
    'gen_ai.usage.cache_write.input_tokens': count(prompt.cache_write_tokens),
    'gen_ai.usage.output_tokens': count(u.completion_tokens),
    'gen_ai.usage.reasoning.output_tokens': count(completion.reasoning_tokens),
  };
}

/** A provider cost as decimal text, or null when it is not a non-negative decimal. */
export const decimalCost = (text: string | null): string | null =>
  text !== null && nanosFromDecimal(text.trim()) !== null ? text.trim() : null;

/**
 * LiteLLM's `x-litellm-response-cost`: a zero there is not reported, since LiteLLM sends 0 for a
 * model it has no price for, and an unknown cost is never zero (S§5.7). A zero in the body's own
 * `usage.cost` stays a reported zero.
 */
export function headerCost(text: string | null): string | null {
  const cost = decimalCost(text);
  return cost !== null && nanosFromDecimal(cost) === 0 ? null : cost;
}

/**
 * Content as a string, or as an array of parts: `text` parts are text and `refusal` parts are
 * refusal text, each read in order. Other part types (`image_url`, `input_audio`, `file`, vendor
 * thinking parts) are ignored.
 */
function contentParts(v: unknown): { text: unknown; refusal: unknown } {
  if (!Array.isArray(v)) return { text: v, refusal: undefined };
  const of = (type: string, field: string) =>
    v
      .map((p) => (isObj(p) && p.type === type && typeof p[field] === 'string' ? p[field] : ''))
      .join('');
  return { text: of('text', 'text'), refusal: of('refusal', 'refusal') };
}

/** A later usage replaces an earlier one count by count, never with a count it does not report. */
function mergeUsage(before: Usage | null, next: Usage): Usage | null {
  const keys = Object.keys(next) as (keyof Usage)[];
  if (before === null) return keys.some((k) => next[k] !== null) ? next : null;
  return Object.fromEntries(keys.map((k) => [k, next[k] ?? before[k]])) as Usage;
}

/**
 * JSON, keeping the source text of `usage.cost` (the body's own digits, never through a double):
 * the reviver sees each `cost` number with its holder, which is the `usage` object itself.
 */
function parseKeepingCost(
  text: string,
): { value: unknown; cost: string | null } | null | typeof TOO_DEEP {
  // The reviver walk recurses: a body deeper than the bound is refused before it runs, so the
  // cutoff does not depend on how deep the stack already is. The catch below stays as a second line.
  if (!textDepthWithin(text, BODY_MAX_DEPTH)) return TOO_DEEP;
  const costs = new WeakMap<object, string>();
  let value: unknown;
  try {
    value = JSON.parse(
      text,
      function (this: unknown, key: string, v: unknown, ctx?: { source?: string }) {
        if (key === 'cost' && typeof v === 'number' && typeof this === 'object' && this !== null) {
          costs.set(this, ctx?.source ?? String(v));
        }
        return v;
      },
    );
  } catch {
    return null;
  }
  const usage = isObj(value) ? value.usage : undefined;
  if (!isObj(usage)) return { value, cost: null };
  const cost = costs.get(usage) ?? (typeof usage.cost === 'string' ? usage.cost : null);
  return { value, cost: decimalCost(cost) };
}

/**
 * The deepest a whole body or one event may nest (`[[1]]` is 2 deep): far above an envelope plus
 * MODEL_VALUE_MAX_DEPTH levels of arguments, far below where the cost reviver's recursion fails.
 */
export const BODY_MAX_DEPTH = 512;
const TOO_DEEP = 'too_deep' as const;
const TOO_DEEP_MESSAGE = `nests deeper than ${BODY_MAX_DEPTH} levels`;

/** The error a 2xx body or event carries, OpenAI-shaped or not; null when there is none. */
export function errorOf(v: Obj, namedError: boolean): ReplyProblem | null {
  const e = v.error;
  if (typeof e === 'string') return { kind: 'provider_error', type: null, code: null, message: e };
  if (isObj(e)) {
    return {
      kind: 'provider_error',
      type: str(e.type),
      code: str(e.code),
      message: str(e.message),
    };
  }
  if (!namedError && v.object !== 'error') return null;
  return {
    kind: 'provider_error',
    type: str(v.type),
    code: str(v.code),
    message: str(v.message),
  };
}

/** The longest tool-call id kept; a longer one fails the reply, since an id is never cut. */
const MAX_TOOL_CALL_ID = 200;

const asciiLower = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** A reasoning text worth a part: not empty and not only whitespace. */
const said = (text: string) => text.trim() !== '';

/**
 * `<think>` reasoning out of the whole text (`think` decides how much is read; the flag is the
 * probe's, never guessed). Run on the joined text, so chunk boundaries do not matter.
 *
 * - Leading blocks (`leading` and `leading_or_close`): only a block at the very start (after
 *   optional whitespace, the tag in any ASCII case) is reasoning, and it runs to the first
 *   `</think>`; further blocks count only while they follow with nothing but whitespace between.
 *   A leading block that never closes makes the rest reasoning (the reply was cut while
 *   thinking). The whitespace after the last block is dropped; the text after it is never
 *   touched, so a `<think>` anywhere else is the model's text.
 * - A closing tag alone (`leading_or_close`, where `thinkingFormat` is `think_tags`): a text with
 *   no leading block that holds `</think>` is reasoning up to the first one, the shape of chat
 *   templates that open `<think>` in the prompt; the text after it, leading whitespace dropped,
 *   is the answer.
 */
function thinkTags(text: string, think: ThinkTags): { text: string; thought: string } {
  const OPEN = '<think>';
  const CLOSE = '</think>';
  if (think === 'off') return { text, thought: '' };
  const thoughts: string[] = [];
  let rest = text;
  /** The whole text in lower case, made once: a letter keeps its place in it. */
  let lower: string | null = null;
  for (;;) {
    const start = text.length - rest.trimStart().length;
    if (asciiLower(text.slice(start, start + OPEN.length)) !== OPEN) break;
    const after = start + OPEN.length;
    lower ??= asciiLower(text);
    const close = lower.indexOf(CLOSE, after);
    if (close === -1) {
      thoughts.push(text.slice(after));
      rest = '';
      break;
    }
    thoughts.push(text.slice(after, close));
    rest = text.slice(close + CLOSE.length);
  }
  if (thoughts.length === 0) {
    const close = think === 'leading_or_close' ? asciiLower(text).indexOf(CLOSE) : -1;
    if (close === -1) return { text, thought: '' };
    thoughts.push(text.slice(0, close));
    rest = text.slice(close + CLOSE.length);
  }
  return { text: rest.trimStart(), thought: thoughts.filter(said).join('\n\n') };
}

interface PendingCall {
  id: string | null;
  name: string;
  args: string;
}

export interface FinishContext {
  readonly model: string;
  readonly sentAt: number;
  readonly now: number;
  readonly streamed: boolean;
  /** Already scrubbed and capped. */
  readonly requestId: string | null;
  /** The cost a response header reported (LiteLLM), already read by `headerCost`. */
  readonly headerCost: string | null;
  /** Scrubs a provider string of the key and caps it: the response id, model, finish reasons. */
  readonly clean: (text: string) => string;
  /** Whether the key's scrub would change the text. */
  readonly holdsKey: (text: string) => boolean;
}

/**
 * `leading_or_close` where `thinkingFormat` is `think_tags`, `leading` where it is `unknown`,
 * `off` (the text as sent) under any other value.
 */
export type ThinkTags = 'off' | 'leading' | 'leading_or_close';

export interface ReaderOptions {
  readonly maxToolCalls: number;
  /** How `<think>` tags in the text are read: see `thinkTags`. */
  readonly think: ThinkTags;
}

export class ReplyReader {
  readonly #options: ReaderOptions;
  #text = '';
  #refusal = '';
  #reasoning = '';
  #reasoningContent = '';
  #thinkingBlocks: JsonValue[] = [];
  /** Every call, in the order it opened. */
  readonly #calls: PendingCall[] = [];
  /** The call open at each wire index. */
  readonly #open = new Map<number, PendingCall>();
  readonly #finish: string[] = [];
  #usage: Usage | null = null;
  #cost: string | null = null;
  #id: string | null = null;
  #model: string | null = null;
  #firstAt: number | null = null;
  #lastAt: number | null = null;
  /** `data: [DONE]` was read: nothing after it counts. */
  done = false;

  constructor(options: ReaderOptions) {
    this.#options = options;
  }

  /** The usage seen so far, for a failure. */
  get usage(): Usage | null {
    return this.#usage;
  }

  /** One SSE event. */
  event(e: SseEvent, now: number): ReplyProblem | null {
    if (e.data.trim() === '[DONE]') {
      this.done = true;
      return null;
    }
    const parsed = parseKeepingCost(e.data);
    if (parsed === TOO_DEEP) return invalid(`an event ${TOO_DEEP_MESSAGE}`);
    if (parsed === null && e.event === 'error') {
      return { kind: 'provider_error', type: null, code: null, message: e.data };
    }
    if (parsed === null) return invalid('an event is not JSON');
    if (Array.isArray(parsed.value)) return invalid('an event is a JSON array (a bare [])');
    if (!isObj(parsed.value)) return invalid('an event is not a JSON object');
    return (
      errorOf(parsed.value, e.event === 'error') ?? this.#chunk(parsed.value, parsed.cost, now)
    );
  }

  /** A whole (not streamed) reply body. */
  whole(text: string, now: number): ReplyProblem | null {
    const parsed = parseKeepingCost(text);
    if (parsed === TOO_DEEP) return invalid(`the body ${TOO_DEEP_MESSAGE}`);
    if (parsed === null) return invalid('the body is not JSON');
    if (Array.isArray(parsed.value)) return invalid('the body is a JSON array (a bare [])');
    if (!isObj(parsed.value)) return invalid('the body is not a JSON object');
    const error = errorOf(parsed.value, false);
    if (error !== null) return error;
    const choices = parsed.value.choices;
    if (!Array.isArray(choices) || choices.length === 0) return invalid('the reply has no choice');
    const asChunk = {
      ...parsed.value,
      choices: choices.map((c) => (isObj(c) ? { ...c, delta: c.message } : c)),
    };
    return this.#chunk(asChunk, parsed.cost, now);
  }

  #chunk(v: Obj, cost: string | null, now: number): ReplyProblem | null {
    if (this.#id === null && typeof v.id === 'string') this.#id = v.id;
    if (this.#model === null && typeof v.model === 'string') this.#model = v.model;
    if (isObj(v.usage)) this.#usage = mergeUsage(this.#usage, usageOf(v.usage));
    if (cost !== null) this.#cost = cost;
    const choices = v.choices ?? [];
    if (!Array.isArray(choices)) return invalid('choices is not a list');
    for (const choice of choices) {
      if (!isObj(choice)) return invalid('a choice is not an object');
      // After the finish reason only usage is read: a refusal or tool-call delta that comes later
      // is dropped on purpose. Choices other than 0 are ignored; a server that sends several
      // choices with no index has them read as one, up to the first finish. Only a non-empty
      // string is a finish reason: some servers send `""` or null on every chunk before the last.
      if ((choice.index ?? 0) !== 0 || this.#finish.length > 0) continue;
      const problem = this.#delta(choice.delta, now);
      if (problem !== null) return problem;
      const finish = choice.finish_reason;
      if (typeof finish === 'string' && finish !== '') this.#finish.push(finish);
    }
    return null;
  }

  #delta(d: unknown, now: number): ReplyProblem | null {
    if (d === undefined || d === null) return null;
    if (!isObj(d)) return invalid('a delta is not an object');
    const add = (v: unknown, to: string): string => {
      if (typeof v !== 'string' || v === '') return to;
      this.#firstAt ??= now;
      this.#lastAt = now;
      return to + v;
    };
    const parts = contentParts(d.content);
    this.#text = add(parts.text, this.#text);
    this.#refusal = add(parts.refusal, this.#refusal);
    this.#refusal = add(d.refusal, this.#refusal);
    this.#reasoning = add(d.reasoning, this.#reasoning);
    this.#reasoningContent = add(d.reasoning_content, this.#reasoningContent);
    if (Array.isArray(d.thinking_blocks) && d.thinking_blocks.length > 0) {
      this.#thinkingBlocks.push(...(d.thinking_blocks as JsonValue[]));
      // A block marks a token time only when it carries thinking text (not a signature alone).
      const thought = d.thinking_blocks.some(
        (b) => isObj(b) && typeof b.thinking === 'string' && b.thinking !== '',
      );
      if (thought) {
        this.#firstAt ??= now;
        this.#lastAt = now;
      }
    }
    if (d.tool_calls === undefined || d.tool_calls === null) return null;
    if (!Array.isArray(d.tool_calls)) return invalid('tool_calls is not a list');
    for (const tc of d.tool_calls) {
      const problem = this.#toolDelta(tc);
      if (problem !== null) return problem;
    }
    // Only tool-argument text marks a token time: an entry with no arguments carries none.
    const argued = d.tool_calls.some((tc) => {
      const fn = isObj(tc) ? tc.function : undefined;
      return isObj(fn) && typeof fn.arguments === 'string' && fn.arguments !== '';
    });
    if (argued) {
      this.#firstAt ??= now;
      this.#lastAt = now;
    }
    return null;
  }

  #toolDelta(tc: unknown): ReplyProblem | null {
    if (!isObj(tc)) return invalid('a tool call is not an object');
    const fn = isObj(tc.function) ? tc.function : {};
    const id = typeof tc.id === 'string' && tc.id !== '' ? tc.id : null;
    const name = typeof fn.name === 'string' && fn.name !== '' ? fn.name : null;
    const index = typeof tc.index === 'number' && Number.isSafeInteger(tc.index) ? tc.index : null;
    let call: PendingCall | undefined;
    if (index !== null) {
      call = this.#open.get(index);
      // A different name at an open index is a new call once the open one has arguments or the
      // delta brings a different id (some layers send every parallel call at index 0).
      const otherId = id !== null && call?.id != null && call.id !== id;
      if (
        call !== undefined &&
        name !== null &&
        name !== call.name &&
        (call.args !== '' || otherId)
      ) {
        call = undefined;
      }
    } else if (id !== null) {
      // No index (Ollama sends each call whole): the open call of its id, if the delta only
      // adds arguments; a second whole call with the same id could not be answered apart.
      call = this.#calls.find((c) => c.id === id);
      if (call !== undefined && name !== null) return invalid('two tool calls have the same id');
    } else if (name === null) {
      call = this.#calls.at(-1); // neither index, id nor name: more of the last call
    }
    if (call === undefined) {
      if (this.#calls.length >= this.#options.maxToolCalls) {
        return invalid(`the reply has more than ${this.#options.maxToolCalls} tool calls`);
      }
      call = { id: null, name: '', args: '' };
      this.#calls.push(call);
      if (index !== null) this.#open.set(index, call);
    }
    // The first id stands: a later fragment of the call with a fresh id (proxies that invent one
    // per chunk) continues it. A name equal to the open call's is a server repeating it on every
    // delta and adds nothing; a different one before any arguments, with no differing id, is the
    // name arriving in pieces. What this cannot tell apart: a name sent as two identical pieces
    // (`a`, `a` read as `a`), and a second call of the same name at the same index with no id
    // before the first has arguments; no known server does either.
    call.id ??= id;
    if (name !== null && name !== call.name) call.name += name;
    if (typeof fn.arguments === 'string') call.args += fn.arguments;
    // Written out without recursion: arguments too deep are then kept unparsed by toolCall's scan.
    else if (isObj(fn.arguments)) call.args += jsonText(fn.arguments);
    return null;
  }

  /**
   * The stop outcome, before any content: refusal text makes the reply a refusal whatever its
   * finish reason; otherwise the finish reason decides.
   */
  #stop(reason: string, calls: number): StopOutcome | ReplyProblem {
    const refusal = this.#refusal.trim() === '' ? null : this.#refusal;
    if (refusal !== null) {
      const category = reason === 'content_filter' ? 'content_filter' : null;
      return { kind: 'refusal', category, explanation: refusal };
    }
    switch (reason) {
      case 'stop':
        // Some servers finish a turn of tool calls with `stop`.
        return { kind: calls > 0 ? 'tool_use' : 'end_turn' };
      case 'tool_calls':
        return calls > 0 ? { kind: 'tool_use' } : invalid('a tool_calls finish with no tool call');
      case 'function_call':
        return invalid('a function_call finish: legacy function calling is not supported');
      case 'length':
        return { kind: 'truncated', limit: 'max_output_tokens' };
      case 'content_filter':
        return { kind: 'refusal', category: 'content_filter', explanation: refusal };
      default:
        return invalid(`unknown finish reason ${JSON.stringify(reason.slice(0, 40))}`);
    }
  }

  /** The neutral reply, or why there is none. */
  finish(
    ctx: FinishContext,
  ): { ok: true; reply: WireReply } | { ok: false; problem: ReplyProblem } {
    const fail = (problem: ReplyProblem) => ({ ok: false as const, problem });
    const reason = this.#finish.at(-1);
    if (reason === undefined) {
      return fail(
        invalid(
          ctx.streamed
            ? 'the stream ended with no finish reason'
            : 'the reply has no finish reason',
        ),
      );
    }
    const pending = this.#calls;
    if (pending.some((c) => c.name === '')) return fail(invalid('a tool call has no name'));
    const ids = pending.flatMap((c) => (c.id === null ? [] : [c.id]));
    if (new Set(ids).size !== ids.length) return fail(invalid('two tool calls have the same id'));
    // An id goes back to the server in the next request, so it is never altered: one too long to
    // keep or holding a run of the key fails the reply (the message does not quote it).
    if (ids.some((id) => id.length > MAX_TOOL_CALL_ID)) {
      return fail(invalid(`a tool call id is longer than ${MAX_TOOL_CALL_ID} characters`));
    }
    if (ids.some(ctx.holdsKey))
      return fail(invalid('a tool call id holds a run of the endpoint key'));
    const stop = this.#stop(reason, pending.length);
    if ('message' in stop) return fail(stop);

    // An opaque part nested deeper than MODEL_VALUE_MAX_DEPTH fails the reply: it cannot be held
    // above the seam, and dropping it would send the next turn without it.
    // The part's data (`{ field, blocks }`) is one level above the list of blocks.
    if (!depthWithin(this.#thinkingBlocks, MODEL_VALUE_MAX_DEPTH - 1)) {
      return fail(invalid(`a thinking block nests deeper than ${MODEL_VALUE_MAX_DEPTH} levels`));
    }
    const content: AssistantPart[] = [];
    const reasoning = (data: JsonValue) =>
      content.push(opaquePart('chat_completions', ctx.model, data));
    if (said(this.#reasoning)) reasoning({ field: 'reasoning', text: this.#reasoning });
    if (said(this.#reasoningContent)) {
      reasoning({ field: 'reasoning_content', text: this.#reasoningContent });
    }
    if (this.#thinkingBlocks.length > 0) {
      reasoning({ field: 'thinking_blocks', blocks: this.#thinkingBlocks });
    }
    const { text, thought } = thinkTags(this.#text, this.#options.think);
    if (said(thought)) reasoning({ field: 'think_tags', text: thought });
    if (text !== '') content.push({ type: 'text', text });
    for (const c of pending) {
      const id = c.id ?? `call_${randomHex(24)}`;
      content.push(toolCall(id, c.name, c.args));
    }

    const usage = this.#usage ?? NO_USAGE;
    const output = usage['gen_ai.usage.output_tokens'];
    const first = ctx.streamed ? this.#firstAt : null;
    const afterFirst = first === null ? 0 : (ctx.now - first) / 1000;
    const timing: ChatReplyTiming = {
      durationMs: Math.max(0, Math.round(ctx.now - ctx.sentAt)),
      lastTokenMs:
        first === null || this.#lastAt === null
          ? null
          : Math.max(0, Math.round(this.#lastAt - ctx.sentAt)),
      firstTokenMs: first === null ? null : Math.max(0, Math.round(first - ctx.sentAt)),
      outputTokensPerSecond:
        output !== null && output > 0 && afterFirst > 0 ? output / afterFirst : null,
    };
    return {
      ok: true,
      reply: {
        stop,
        content,
        usage,
        providerCost: this.#cost ?? ctx.headerCost,
        responseId: this.#id === null ? null : ctx.clean(this.#id),
        responseModel: this.#model === null ? null : ctx.clean(this.#model),
        finishReasons: this.#finish.map(ctx.clean),
        requestId: ctx.requestId,
        timing,
      },
    };
  }
}

function randomHex(chars: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(Math.ceil(chars / 2)));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, chars);
}
