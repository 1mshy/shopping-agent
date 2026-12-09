// A Chat Completions reply, streamed or whole, read into the neutral reply (S§5.7). Chunks are
// folded into one state: text, the wire's refusal text, reasoning from three field names
// (`reasoning`, `reasoning_content`, LiteLLM's `thinking_blocks`) and from `<think>` tags in the
// text, tool calls assembled by index, finish reasons, usage and the provider's cost. The stop
// outcome is decided from the finish reason before any content is read into parts.
//
// What this reader detects as an invalid response: an event or body that is not a JSON object (a
// bare `[]` included), a stream that ended with no finish reason (cut short), a `tool_calls`
// finish with no call, a call with no name, an unknown finish reason, and more tool calls than
// the bound. A truncated reply (`length`) is a typed stop outcome, not a failure; whether a
// structured reply's items are all there is the structured-output ladder's to check.
import { nanosFromDecimal } from '../cost/cost.ts';
import {
  type AssistantPart,
  type JsonValue,
  opaquePart,
  type StopOutcome,
  toolCall,
  type Usage,
  type WireReply,
} from '../seam/seam.ts';
import type { SseEvent } from './sse.ts';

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
 * JSON, keeping the source text of `usage.cost` (the body's own digits, never through a double):
 * the reviver sees each `cost` number with its holder, which is the `usage` object itself.
 */
function parseKeepingCost(text: string): { value: unknown; cost: string | null } | null {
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

/** `<think>…</think>` blocks out of the text; an unclosed one takes the rest. */
function stripThink(text: string): { text: string; thought: string } {
  const OPEN = '<think>';
  const CLOSE = '</think>';
  let out = '';
  let thought = '';
  let rest = text;
  for (;;) {
    const open = rest.indexOf(OPEN);
    if (open === -1) return { text: out + rest, thought };
    out += rest.slice(0, open);
    const close = rest.indexOf(CLOSE, open + OPEN.length);
    if (close === -1) return { text: out, thought: thought + rest.slice(open + OPEN.length) };
    thought += rest.slice(open + OPEN.length, close);
    rest = rest.slice(close + CLOSE.length).replace(/^\s+/, '');
  }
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
  readonly requestId: string | null;
  /** The cost a response header reported (LiteLLM), already checked as decimal text. */
  readonly headerCost: string | null;
}

export class ReplyReader {
  readonly #maxToolCalls: number;
  #text = '';
  #refusal = '';
  #reasoning = '';
  #reasoningContent = '';
  #thinkingBlocks: JsonValue[] = [];
  readonly #calls = new Map<number, PendingCall>();
  readonly #finish: string[] = [];
  #usage: Usage | null = null;
  #cost: string | null = null;
  #id: string | null = null;
  #model: string | null = null;
  #firstAt: number | null = null;
  /** `data: [DONE]` was read: nothing after it counts. */
  done = false;

  constructor(maxToolCalls: number) {
    this.#maxToolCalls = maxToolCalls;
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
    if (isObj(v.usage)) this.#usage = usageOf(v.usage);
    if (cost !== null) this.#cost = cost;
    const choices = v.choices ?? [];
    if (!Array.isArray(choices)) return invalid('choices is not a list');
    for (const choice of choices) {
      if (!isObj(choice)) return invalid('a choice is not an object');
      if ((choice.index ?? 0) !== 0) continue;
      const problem = this.#delta(choice.delta, now);
      if (problem !== null) return problem;
      const finish = choice.finish_reason;
      if (typeof finish === 'string' && finish !== this.#finish.at(-1)) this.#finish.push(finish);
    }
    return null;
  }

  #delta(d: unknown, now: number): ReplyProblem | null {
    if (d === undefined || d === null) return null;
    if (!isObj(d)) return invalid('a delta is not an object');
    const add = (v: unknown, to: string): string => {
      if (typeof v !== 'string' || v === '') return to;
      this.#firstAt ??= now;
      return to + v;
    };
    this.#text = add(d.content, this.#text);
    this.#refusal = add(d.refusal, this.#refusal);
    this.#reasoning = add(d.reasoning, this.#reasoning);
    this.#reasoningContent = add(d.reasoning_content, this.#reasoningContent);
    if (Array.isArray(d.thinking_blocks) && d.thinking_blocks.length > 0) {
      this.#thinkingBlocks.push(...(d.thinking_blocks as JsonValue[]));
      this.#firstAt ??= now;
    }
    if (d.tool_calls === undefined || d.tool_calls === null) return null;
    if (!Array.isArray(d.tool_calls)) return invalid('tool_calls is not a list');
    for (const tc of d.tool_calls) {
      const problem = this.#toolDelta(tc);
      if (problem !== null) return problem;
    }
    if (d.tool_calls.length > 0) this.#firstAt ??= now;
    return null;
  }

  #toolDelta(tc: unknown): ReplyProblem | null {
    if (!isObj(tc)) return invalid('a tool call is not an object');
    const fn = isObj(tc.function) ? tc.function : {};
    const id = typeof tc.id === 'string' && tc.id !== '' ? tc.id : null;
    let index = typeof tc.index === 'number' && Number.isSafeInteger(tc.index) ? tc.index : null;
    if (index === null) {
      // No index: a call sent whole (Ollama). A new call, unless its id names an open one.
      for (const [i, c] of this.#calls) if (id !== null && c.id === id) index = i;
      index ??= Math.max(-1, ...this.#calls.keys()) + 1;
    }
    let call = this.#calls.get(index);
    if (call === undefined) {
      if (this.#calls.size >= this.#maxToolCalls) {
        return invalid(`the reply has more than ${this.#maxToolCalls} tool calls`);
      }
      call = { id: null, name: '', args: '' };
      this.#calls.set(index, call);
    }
    call.id ??= id;
    if (call.name === '' && typeof fn.name === 'string') call.name = fn.name;
    if (typeof fn.arguments === 'string') call.args += fn.arguments;
    else if (isObj(fn.arguments)) call.args += JSON.stringify(fn.arguments);
    return null;
  }

  /** The stop outcome from the finish reason (and the wire's refusal text), before any content. */
  #stop(reason: string, calls: number): StopOutcome | ReplyProblem {
    const refusal = this.#refusal.trim() === '' ? null : this.#refusal;
    switch (reason) {
      case 'stop':
        if (refusal !== null) return { kind: 'refusal', category: null, explanation: refusal };
        // Some servers finish a turn of tool calls with `stop`.
        return { kind: calls > 0 ? 'tool_use' : 'end_turn' };
      case 'tool_calls':
      case 'function_call':
        return calls > 0 ? { kind: 'tool_use' } : invalid(`a ${reason} finish with no tool call`);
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
    const pending = [...this.#calls.entries()].sort(([a], [b]) => a - b).map(([, c]) => c);
    if (pending.some((c) => c.name === '')) return fail(invalid('a tool call has no name'));
    const stop = this.#stop(reason, pending.length);
    if ('message' in stop) return fail(stop);

    const content: AssistantPart[] = [];
    const reasoning = (data: JsonValue) =>
      content.push(opaquePart('chat_completions', ctx.model, data));
    if (this.#reasoning !== '') reasoning({ field: 'reasoning', text: this.#reasoning });
    if (this.#reasoningContent !== '') {
      reasoning({ field: 'reasoning_content', text: this.#reasoningContent });
    }
    if (this.#thinkingBlocks.length > 0) {
      reasoning({ field: 'thinking_blocks', blocks: this.#thinkingBlocks });
    }
    const { text, thought } = stripThink(this.#text);
    if (thought !== '') reasoning({ field: 'think_tags', text: thought });
    if (text !== '') content.push({ type: 'text', text });
    for (const c of pending) {
      content.push(toolCall(c.id ?? `call_${randomHex(24)}`, c.name, c.args));
    }

    const usage = this.#usage ?? NO_USAGE;
    const output = usage['gen_ai.usage.output_tokens'];
    const first = ctx.streamed ? this.#firstAt : null;
    const afterFirst = first === null ? 0 : (ctx.now - first) / 1000;
    return {
      ok: true,
      reply: {
        stop,
        content,
        usage,
        providerCost: this.#cost ?? ctx.headerCost,
        responseId: this.#id,
        responseModel: this.#model,
        finishReasons: [...this.#finish],
        requestId: ctx.requestId,
        timing: {
          durationMs: Math.max(0, Math.round(ctx.now - ctx.sentAt)),
          firstTokenMs: first === null ? null : Math.max(0, Math.round(first - ctx.sentAt)),
          outputTokensPerSecond:
            output !== null && output > 0 && afterFirst > 0 ? output / afterFirst : null,
        },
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
