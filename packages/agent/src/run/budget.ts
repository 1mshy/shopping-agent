// Budget arithmetic (S§2.6, S§5.7): the input bound a money reservation is taken on, the spend
// ledger concurrent calls of one run share, and the sums of usage and cost over attempts and steps.
import { USAGE_KEYS, type Usage, type WireRequest } from '@agentic-dasher/llm';
import type { BudgetKind, NanoMoney, RunCost } from '@agentic-dasher/shared';

/**
 * Tokens added to every input bound for what a server puts around the request: chat-template
 * framing, the tool-use system prompt a server adds when tools are offered (a few hundred tokens on
 * the Messages wire), the structured-output instructions. Generous on purpose: at $0.125 per
 * million input tokens it reserves $0.000256 more than needed.
 */
export const REQUEST_OVERHEAD_TOKENS = 2048;

export type BoundedRequest = Pick<
  WireRequest,
  'system' | 'messages' | 'tools' | 'toolChoice' | 'output'
>;

/**
 * An upper bound on the normalised input tokens of a request, for the money reservation: the UTF-8
 * byte length of the request's system text, messages, tools, tool choice and output schema as
 * JSON, plus REQUEST_OVERHEAD_TOKENS, and never above the endpoint's context length when it is
 * known (a longer prompt is refused, not billed).
 *
 * Why it holds: the byte-level BPE tokenizers of the models this project targets (Claude, GPT, Llama
 * 3, Qwen, Mistral Tekken) never make a token of less than one byte, so a text has at most as many
 * tokens as UTF-8 bytes, and the JSON holds every text the server tokenizes plus quotes, keys and
 * escapes it does not. Opaque parts count at the size of their JSON, which is at least the text a
 * server bills for them. The bound fails for a tokenizer that can emit more than one token per byte
 * of its input, and for server-side framing beyond the overhead; neither is known for any wire here.
 * It over-counts typical English about fourfold, so a reservation is conservative.
 */
export function inputTokenBound(request: BoundedRequest, contextLength: number | null): number {
  const json = JSON.stringify([
    request.system,
    request.messages,
    request.tools,
    request.toolChoice,
    request.output,
  ]);
  const bound = Buffer.byteLength(json, 'utf8') + REQUEST_OVERHEAD_TOKENS;
  return contextLength === null ? bound : Math.min(bound, contextLength);
}

/**
 * The money of one run, in nano-units of its spend currency. Calls reserve their worst case before
 * they are sent and settle to what they cost afterwards; a reservation is refused when what is
 * settled, plus what other calls in flight hold, plus it, would pass the cap. Reserving is
 * synchronous, so two calls started together see each other's reservation.
 */
export class SpendLedger {
  readonly limit: NanoMoney;
  #settled = 0;
  #reserved = 0;

  constructor(limit: NanoMoney) {
    this.limit = limit;
  }

  get settledNanos(): number {
    return this.#settled;
  }

  get reservedNanos(): number {
    return this.#reserved;
  }

  /** Holds `nanos` for a call if it fits under the cap; false (holding nothing) if not. */
  tryReserve(nanos: number): boolean {
    if (this.#settled + this.#reserved + nanos > this.limit.amountNanos) return false;
    this.#reserved += nanos;
    return true;
  }

  /** Whether `nanos` more would fit under the cap now; holds nothing. */
  fits(nanos: number): boolean {
    return this.#settled + this.#reserved + nanos <= this.limit.amountNanos;
  }

  /** For a call that cannot reserve (no prices to bound it): true while the cap is not reached. */
  hasRoom(): boolean {
    return this.#settled + this.#reserved < this.limit.amountNanos;
  }

  /** Whether what is settled has passed the cap (a reply billed beyond its reservation). */
  get overspent(): boolean {
    return this.#settled > this.limit.amountNanos;
  }

  /** Releases a reservation (0 for none) and books what the call settled at. */
  settle(reservedNanos: number, settledNanos: number): void {
    this.#reserved -= reservedNanos;
    this.#settled += settledNanos;
  }
}

/** Usage with every count at zero: a run that made no model call used nothing. */
export const ZERO_USAGE: Usage = Object.fromEntries(USAGE_KEYS.map((k) => [k, 0])) as Usage;
/** Usage with every count unreported. */
export const NULL_USAGE: Usage = Object.fromEntries(USAGE_KEYS.map((k) => [k, null])) as Usage;

/** Whether a usage reports no count at all. */
export function isUnreported(usage: Usage): boolean {
  return USAGE_KEYS.every((k) => usage[k] === null);
}

/**
 * The sum of two usages; null while nothing has been added (`b` null adds nothing). A count is
 * null when either side did not report it, so a total is never a partial sum passed off as whole
 * (null is "not reported", never zero). What counts is the caller's: a reply's usage always does,
 * even with every count unreported; a failed attempt's only when it saw some (`attemptUsage`).
 */
export function addUsage(a: Usage | null, b: Usage | null): Usage | null {
  if (b === null) return a;
  if (a === null) return b;
  const sum = (x: number | null, y: number | null) => (x === null || y === null ? null : x + y);
  return Object.fromEntries(USAGE_KEYS.map((k) => [k, sum(a[k], b[k])])) as Usage;
}

/**
 * What an attempt adds to its step's usage: a reply's usage, whatever it reports; a failure's
 * usage when it saw some; nothing for a failure that saw none (it read and wrote nothing known).
 */
export function attemptUsage(
  reply: { readonly usage: Usage } | null,
  failure: { readonly usage: Usage | null } | null,
): Usage | null {
  if (reply !== null) return reply.usage;
  const seen = failure?.usage ?? null;
  return seen === null || isUnreported(seen) ? null : seen;
}

export interface StepSums {
  readonly usage: Usage;
  readonly cost: RunCost;
  /** The step's reply, null when it failed: a failed step with no usage adds nothing to the run. */
  readonly reply: object | null;
}

export interface RunSums {
  readonly turns: number;
  readonly usage: Usage;
  readonly cost: RunCost;
  readonly budgetHits: readonly BudgetKind[];
}

/**
 * A run's totals from its model calls: one turn each; usage summed (zero with no call; a count null
 * where a step that replied did not report it; a step that failed having seen no usage adds
 * nothing); cost summed in the spend currency, `none` when any cost is unknown or in another
 * currency, and known zero with no call; the hits as recorded, less `spend` where the cost is
 * unknown (S§4.4).
 */
export function runSums(
  steps: readonly StepSums[],
  spend: NanoMoney,
  hits: readonly BudgetKind[],
): RunSums {
  let usage: Usage | null = null;
  let cost: RunCost | null = null;
  for (const s of steps) {
    if (s.reply !== null || !isUnreported(s.usage)) usage = addUsage(usage, s.usage);
    cost = addCost(cost, s.cost);
  }
  let total: RunCost = cost ?? { source: 'settings', amountNanos: 0, currency: spend.currency };
  if (total.source !== 'none' && total.currency !== spend.currency) total = { source: 'none' };
  return {
    turns: steps.length,
    usage: steps.length === 0 ? ZERO_USAGE : (usage ?? NULL_USAGE),
    cost: total,
    budgetHits: total.source === 'none' ? hits.filter((h) => h !== 'spend') : [...hits],
  };
}

/**
 * The sum of two costs: unknown when either is, or when their currencies differ (nothing is
 * converted); `provider` only when both are.
 */
export function addCost(a: RunCost | null, b: RunCost): RunCost {
  if (a === null) return b;
  if (a.source === 'none' || b.source === 'none' || a.currency !== b.currency) {
    return { source: 'none' };
  }
  const source = a.source === 'provider' && b.source === 'provider' ? 'provider' : 'settings';
  return { source, amountNanos: a.amountNanos + b.amountNanos, currency: a.currency };
}
