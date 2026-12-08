// A run (S§5.7): the four required budgets, the spend ledger, the breaker, retries and the events,
// around single model calls. The loop (loop.ts) and the fast-search steps both call through here,
// so every model call of every feature passes the same gates.
//
// What each budget guarantees (the gates run in code before every model call, S§2.6):
// - turns: a model call takes a turn when it is sent; retries do not. Turns are claimed
//   synchronously, so concurrent calls never take more than `maxTurns`. Never exceeded.
// - deadline: no call or retry starts at or after `startedAt + deadlineMs`, every call's
//   `deadlineAt` is the earlier of that and the run type's per-call limit, and the loop stops
//   waiting for tools at it. Overshoot: what an adapter takes to return at its deadline, at most
//   ADAPTER_GRACE_MS (a call still open then is given up), plus the (synchronous) finisher.
// - input tokens: no normal call starts once the input counted so far (the normalised input each
//   attempt reported; the reservation's input bound for a reply that reported none) has reached
//   `maxInputTokens`. Overshoot: the input of the calls in flight when it was reached (one call in
//   the loop), plus the forced final call, which tokens do not gate.
// - spend: every call reserves its worst case (`worstCaseCost` on `inputTokenBound` and the
//   request's `maxOutputTokens`) against what is left before it is sent, and settles to its actual
//   cost after (`callCost`, or `failedCallCost` for a failure, never zero; an unknown cost stands at
//   its reservation). Never exceeded where the endpoint has prices in the cap's currency, the input
//   bound holds (and the endpoint's context length, when known, is right), the reply's output stays
//   within the request's cap and the provider bills no more than those prices. Where an endpoint has
//   a currency but no input or output price, a call is started only while the cap is not yet
//   reached (overshoot: the calls then in flight). With no prices, or prices in another currency,
//   the cap is not enforced. Wherever a cost is unknown the run says so in an event, records cost
//   `none`, and records no spend hit.
import {
  callCost,
  failedCallCost,
  type JsonValue,
  type Message,
  type StructuredOutput,
  type SystemBlock,
  type ToolChoice,
  type ToolDefinition,
  type Usage,
  type WireAdapter,
  type WireEndpoint,
  type WireFailure,
  type WireFailureKind,
  type WireReply,
  type WireRequest,
  type WireResult,
  wireFailure,
  worstCaseCost,
} from '@agentic-dasher/llm';
import {
  type BudgetKind,
  type EndpointPrices,
  type LlmEndpointRole,
  type ReasoningEffort,
  RunBudget,
  type RunCost,
  type RunType,
  Version,
} from '@agentic-dasher/shared';
import {
  addCost,
  addUsage,
  inputTokenBound,
  NULL_USAGE,
  runSums,
  SpendLedger,
  type StepSums,
} from './budget.ts';
import { type Clock, systemClock } from './clock.ts';
import type { AttemptRecord, MoneyCapUnenforcedEvent, RunEndedEvent, RunEvent } from './events.ts';

/**
 * The circuit breaker of one endpoint (S§5.7 "Reliability"). The harness asks and reports; storage
 * and the 3-failures, 300-s rule are the caller's.
 */
export interface EndpointBreaker {
  isOpen(): boolean | Promise<boolean>;
  /** A call got a reply (any stop outcome, a refusal included). */
  recordSuccess(): void | Promise<void>;
  /** A call failed, once per call, by its last attempt's kind, only for kinds that count. */
  recordFailure(kind: WireFailureKind): void | Promise<void>;
}

/** An endpoint as a run uses it: its adapter, the row's wire data, its role, prices and breaker. */
export interface RunEndpoint {
  readonly adapter: WireAdapter;
  readonly endpoint: WireEndpoint;
  readonly role: LlmEndpointRole;
  /** Null when the endpoint has none: the money cap then cannot be enforced. */
  readonly prices: EndpointPrices | null;
  readonly breaker: EndpointBreaker;
}

export interface RetryPolicy {
  /** Attempts per call, the first included. */
  readonly maxAttempts: number;
  /** The wait after attempt n is `baseDelayMs × 2^(n-1)`, at most `maxDelayMs`, at least retry-after. */
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 3,
  baseDelayMs: 1000,
  maxDelayMs: 10_000,
};

export interface RunOptions {
  readonly type: RunType;
  /** Required, all four, with no default (S§2.6). Validated with the shared RunBudget schema. */
  readonly budget: RunBudget;
  /** The caller's cancel: the run ends `cancelled` and no model call starts after it fires. */
  readonly signal?: AbortSignal;
  /** The run type's limit on one call, retries included (20 s for a fast-search step). */
  readonly perCallMs?: number | null;
  readonly retry?: RetryPolicy;
  readonly clock?: Clock;
  /** Hears every event as it is emitted. It must not throw. */
  readonly onEvent?: (event: RunEvent) => void;
}

/** One model call. Tools here are definitions only: a single call never runs a tool. */
export interface CallSpec {
  readonly endpoint: RunEndpoint;
  readonly promptVersion: string;
  readonly system: readonly SystemBlock[];
  readonly messages: readonly Message[];
  readonly tools?: readonly ToolDefinition[];
  readonly toolChoice?: ToolChoice;
  readonly output?: StructuredOutput | null;
  readonly effort: ReasoningEffort;
  readonly maxOutputTokens: number;
  readonly cachePrefix?: boolean;
}

export type CallResult =
  /** A reply with any stop outcome: the caller reads `reply.stop` first. */
  | { readonly kind: 'reply'; readonly reply: WireReply }
  /** Every attempt failed, or the failure could not be retried within the deadline. */
  | { readonly kind: 'failed'; readonly failure: WireFailure }
  /** A budget refused the call (or its retry); no call was sent for the refused attempt. */
  | { readonly kind: 'budget'; readonly budget: BudgetKind }
  /** The endpoint's breaker is open: no call was sent. */
  | { readonly kind: 'breaker_open' }
  /** The run was cancelled before or during the call. */
  | { readonly kind: 'cancelled' };

export interface RunTotals {
  readonly status: 'completed' | 'cancelled' | 'failed';
  readonly turns: number;
  /** Sums over the model calls; zero with no call, a count null where a call did not report it. */
  readonly usage: Usage;
  /** In the spend currency; `none` where any cost is unknown or in another currency. */
  readonly cost: RunCost;
  /** Distinct, in the order hit; no `spend` where the cost is unknown. */
  readonly budgetHits: readonly BudgetKind[];
  /** The input counted against `maxInputTokens` (reported, or the bound where unreported). */
  readonly inputTokensCharged: number;
}

interface Held {
  /** Nano-units held in the ledger; 0 when nothing could be reserved. */
  readonly nanos: number;
  readonly cost: RunCost;
  readonly inputBound: number;
}

const NONE: RunCost = { source: 'none' };

/** How long past its deadline or the cancel a call that has not returned is still waited for. */
export const ADAPTER_GRACE_MS = 1000;

/** A JSON copy for the record: drops what JSON cannot hold (the AbortSignal, undefined). */
function toJson(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

export class Run {
  readonly type: RunType;
  readonly budget: RunBudget;
  readonly startedAt: number;
  readonly deadlineAt: number;
  readonly clock: Clock;
  /** Aborts when the caller's signal does; passed to every model call and tool. */
  readonly signal: AbortSignal;
  readonly #events: RunEvent[] = [];
  readonly #controller = new AbortController();
  readonly #detach: () => void;
  readonly #perCallMs: number | null;
  readonly #retry: RetryPolicy;
  readonly #onEvent: ((event: RunEvent) => void) | undefined;
  readonly #ledger: SpendLedger;
  readonly #hits: BudgetKind[] = [];
  readonly #unenforced = new Set<MoneyCapUnenforcedEvent['reason']>();
  #turns = 0;
  #steps = 0;
  #inFlight = 0;
  #inputCharged = 0;
  readonly #sums: StepSums[] = [];
  #ended = false;

  constructor(options: RunOptions) {
    this.budget = RunBudget.parse(options.budget);
    const perCall = options.perCallMs ?? null;
    if (perCall !== null && !(Number.isSafeInteger(perCall) && perCall > 0)) {
      throw new Error('Run: perCallMs is a positive whole number of milliseconds');
    }
    this.type = options.type;
    this.clock = options.clock ?? systemClock;
    this.#perCallMs = perCall;
    this.#retry = options.retry ?? DEFAULT_RETRY_POLICY;
    if (!(Number.isSafeInteger(this.#retry.maxAttempts) && this.#retry.maxAttempts >= 1)) {
      throw new Error('Run: retry.maxAttempts is at least 1');
    }
    this.#onEvent = options.onEvent;
    this.#ledger = new SpendLedger(this.budget.maxSpend);
    this.signal = this.#controller.signal;
    const caller = options.signal;
    const onAbort = () => this.#controller.abort(caller?.reason);
    if (caller?.aborted) onAbort();
    caller?.addEventListener('abort', onAbort, { once: true });
    this.#detach = () => caller?.removeEventListener('abort', onAbort);
    this.startedAt = this.clock.now();
    this.deadlineAt = this.startedAt + this.budget.deadlineMs;
    this.emit({
      type: 'run_started',
      at: this.startedAt,
      runType: this.type,
      budget: this.budget,
      deadlineAt: this.deadlineAt,
    });
  }

  get events(): readonly RunEvent[] {
    return this.#events;
  }

  get cancelled(): boolean {
    return this.signal.aborted;
  }

  get turns(): number {
    return this.#turns;
  }

  get budgetHits(): readonly BudgetKind[] {
    return this.#hits;
  }

  /** Milliseconds left before the run's deadline, never below zero. */
  timeLeft(): number {
    return Math.max(0, this.deadlineAt - this.clock.now());
  }

  /** For the harness: appends an event and hands it to `onEvent`. */
  emit(event: RunEvent): void {
    this.#events.push(event);
    this.#onEvent?.(event);
  }

  /** For the harness: the index of the next step (model and tool calls share one sequence). */
  nextStepIndex(): number {
    return this.#steps++;
  }

  /** Records that a budget stopped something; each kind is recorded once. */
  recordHit(budget: BudgetKind): void {
    if (this.#hits.includes(budget)) return;
    this.#hits.push(budget);
    this.emit({ type: 'budget_hit', at: this.clock.now(), budget });
  }

  /**
   * The single-call helper (one turn, no tools run): the same gates, reservation, retries,
   * breaker reports and events as a turn of the loop. Concurrent calls share the run's turns and
   * ledger.
   */
  call(spec: CallSpec): Promise<CallResult> {
    return this.callModel(spec, false);
  }

  /** For the harness: a model call; `final` (the forced finish's call) is not gated by tokens. */
  async callModel(spec: CallSpec, final: boolean): Promise<CallResult> {
    if (this.#ended) throw new Error('Run: the run has ended');
    if (!Version.safeParse(spec.promptVersion).success) {
      throw new Error('Run: the prompt version is not a valid version label');
    }
    if (!(Number.isSafeInteger(spec.maxOutputTokens) && spec.maxOutputTokens > 0)) {
      throw new Error('Run: maxOutputTokens is a positive whole number');
    }
    // Counted from here, so `end` cannot pass a call that is still asking the breaker.
    this.#inFlight += 1;
    try {
      return await this.#call(spec, final);
    } finally {
      this.#inFlight -= 1;
    }
  }

  async #call(spec: CallSpec, final: boolean): Promise<CallResult> {
    if (this.cancelled) return { kind: 'cancelled' };
    const open = await spec.endpoint.breaker.isOpen();
    if (this.cancelled) return { kind: 'cancelled' };
    if (open) return { kind: 'breaker_open' };
    const request: Omit<WireRequest, 'signal' | 'deadlineAt'> = {
      system: spec.system,
      messages: spec.messages,
      tools: spec.tools ?? [],
      toolChoice: spec.toolChoice ?? { type: 'auto' },
      output: spec.output ?? null,
      effort: spec.effort,
      maxOutputTokens: spec.maxOutputTokens,
      cachePrefix: spec.cachePrefix ?? false,
    };
    // From here to the claim nothing awaits, so concurrent calls see each other's turn and money.
    const startedAt = this.clock.now();
    if (this.#turns >= this.budget.maxTurns) return this.#stop('turns');
    const gate = this.#gate(spec.endpoint, request, final);
    if (typeof gate === 'string') return this.#stop(gate);
    this.#turns += 1;
    const index = this.nextStepIndex();
    this.emit({ type: 'step_started', at: startedAt, index, operation: 'chat' });
    const callDeadline =
      this.#perCallMs === null
        ? this.deadlineAt
        : Math.min(this.deadlineAt, startedAt + this.#perCallMs);
    return this.#attempts(spec, request, final, index, startedAt, callDeadline, gate);
  }

  async #attempts(
    spec: CallSpec,
    request: Omit<WireRequest, 'signal' | 'deadlineAt'>,
    final: boolean,
    index: number,
    startedAt: number,
    callDeadline: number,
    firstHold: Held,
  ): Promise<CallResult> {
    const attempts: AttemptRecord[] = [];
    let held = firstHold;
    let result: CallResult;
    let last: WireResult;
    let waitedMs = 0;
    for (let attempt = 1; ; attempt++) {
      const attemptStart = this.clock.now();
      last = await this.#send(spec.endpoint, {
        ...request,
        signal: this.signal,
        deadlineAt: callDeadline,
      });
      attempts.push({ ...this.#settle(spec, held, last, attemptStart), waitedMs });
      if (last.ok) {
        result = { kind: 'reply', reply: last.reply };
        break;
      }
      const failure = last.failure;
      if (this.cancelled) {
        result = { kind: 'cancelled' };
        break;
      }
      if (failure.kind === 'timeout' && this.clock.now() >= this.deadlineAt) {
        result = { kind: 'budget', budget: 'deadline' };
        break;
      }
      const delay = Math.max(failure.retryAfterMs ?? 0, this.#backoff(attempt));
      if (
        !failure.retryable ||
        attempt >= this.#retry.maxAttempts ||
        this.clock.now() + delay >= callDeadline
      ) {
        result = { kind: 'failed', failure };
        break;
      }
      await this.clock.sleep(delay, this.signal);
      waitedMs = delay;
      if (this.cancelled) {
        result = { kind: 'cancelled' };
        break;
      }
      const perCallOver = this.clock.now() >= callDeadline && callDeadline < this.deadlineAt;
      const gate = perCallOver ? null : this.#gate(spec.endpoint, request, final);
      if (gate === null) {
        result = { kind: 'failed', failure };
        break;
      }
      if (typeof gate === 'string') {
        result = { kind: 'budget', budget: gate };
        break;
      }
      held = gate;
    }
    let usage: Usage | null = null;
    let cost: RunCost | null = null;
    for (const a of attempts) {
      usage = addUsage(usage, a.reply?.usage ?? a.failure?.usage ?? null);
      cost = addCost(cost, a.cost);
    }
    this.#sums.push({ usage: usage ?? NULL_USAGE, cost: cost ?? NONE });
    this.emit({
      type: 'model_call',
      index,
      startedAt,
      endedAt: this.clock.now(),
      role: spec.endpoint.role,
      promptVersion: spec.promptVersion,
      wire: spec.endpoint.adapter.wire,
      requestModel: spec.endpoint.endpoint.model,
      final,
      request: toJson({ ...request, deadlineAt: callDeadline }),
      attempts,
      reply: last.ok ? last.reply : null,
      failure: last.ok ? null : last.failure,
      usage: usage ?? NULL_USAGE,
      cost: cost ?? NONE,
    });
    const breaker = spec.endpoint.breaker;
    if (last.ok) await breaker.recordSuccess();
    else if (last.failure.countsForBreaker) await breaker.recordFailure(last.failure.kind);
    if (result.kind === 'budget') this.recordHit(result.budget);
    return result;
  }

  /**
   * The adapter's call. An adapter honours the signal and the deadline and never rejects; one that
   * breaks that contract cannot hold the run: a rejection becomes a failure (not retried, not the
   * endpoint's fault), and a call still open ADAPTER_GRACE_MS after its deadline or the cancel is
   * given up as `timeout` or `aborted` with no usage, so it settles at its full reservation.
   */
  async #send(endpoint: RunEndpoint, request: WireRequest): Promise<WireResult> {
    const given = new AbortController();
    const guard = async (): Promise<WireResult> => {
      const waitFor = AbortSignal.any([given.signal, this.signal]);
      await this.clock.sleep(request.deadlineAt - this.clock.now(), waitFor);
      if (!given.signal.aborted) await this.clock.sleep(ADAPTER_GRACE_MS, given.signal);
      const kind = this.cancelled ? 'aborted' : 'timeout';
      const message = 'the adapter did not return after the deadline or the cancel';
      return { ok: false, failure: wireFailure(kind, { message }) };
    };
    const call = async (): Promise<WireResult> => {
      try {
        return await endpoint.adapter.call(endpoint.endpoint, request);
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        const failure = wireFailure('invalid_response', {
          message: `the adapter threw: ${text}`.slice(0, 500),
        });
        return { ok: false, failure: { ...failure, retryable: false, countsForBreaker: false } };
      }
    };
    try {
      return await Promise.race([call(), guard()]);
    } finally {
      given.abort();
    }
  }

  #backoff(attempt: number): number {
    return Math.min(this.#retry.maxDelayMs, this.#retry.baseDelayMs * 2 ** (attempt - 1));
  }

  #stop(budget: BudgetKind): CallResult {
    this.recordHit(budget);
    return { kind: 'budget', budget };
  }

  /** The time, token and money gates of one attempt; a Held when it may be sent. */
  #gate(
    endpoint: RunEndpoint,
    request: Omit<WireRequest, 'signal' | 'deadlineAt'>,
    final: boolean,
  ): Held | Exclude<BudgetKind, 'turns'> {
    if (this.clock.now() >= this.deadlineAt) return 'deadline';
    if (!final && this.#inputCharged >= this.budget.maxInputTokens) return 'input_tokens';
    const inputBound = inputTokenBound(request, endpoint.endpoint.capabilities.contextLength);
    const prices = endpoint.prices;
    const free: Held = { nanos: 0, cost: NONE, inputBound };
    if (prices === null) {
      this.#unenforce('no_prices', endpoint.role);
      return free;
    }
    if (prices.currency !== this.budget.maxSpend.currency) {
      this.#unenforce('currency_mismatch', endpoint.role);
      return free;
    }
    const worst = worstCaseCost(prices, inputBound, request.maxOutputTokens);
    if (worst.source === 'none') {
      this.#unenforce('no_prices', endpoint.role);
      return this.#ledger.hasRoom() ? free : 'spend';
    }
    if (!this.#ledger.tryReserve(worst.amountNanos)) return 'spend';
    return { nanos: worst.amountNanos, cost: worst, inputBound };
  }

  /** Settles one attempt in the ledger and the token count, and records it. */
  #settle(
    spec: CallSpec,
    held: Held,
    result: WireResult,
    startedAt: number,
  ): Omit<AttemptRecord, 'waitedMs'> {
    const prices = spec.endpoint.prices;
    let cost: RunCost = NONE;
    if (prices !== null) {
      cost = result.ok
        ? callCost(result.reply.usage, result.reply.providerCost, prices)
        : failedCallCost(result.failure.usage, prices, spec.maxOutputTokens, held.cost);
    }
    const sameCurrency = prices !== null && prices.currency === this.budget.maxSpend.currency;
    // An unknown cost stands at its reservation, so the cap still holds on the bound.
    const booked = !sameCurrency ? 0 : cost.source === 'none' ? held.nanos : cost.amountNanos;
    this.#ledger.settle(held.nanos, booked);
    if (cost.source === 'none' && sameCurrency) this.#unenforce('cost_unknown', spec.endpoint.role);
    const usage = result.ok ? result.reply.usage : result.failure.usage;
    const input = usage?.['gen_ai.usage.input_tokens'] ?? null;
    this.#inputCharged += input ?? (result.ok ? held.inputBound : 0);
    return {
      startedAt,
      endedAt: this.clock.now(),
      reservation: held.cost,
      cost,
      reply: result.ok ? result.reply : null,
      failure: result.ok ? null : result.failure,
    };
  }

  #unenforce(reason: MoneyCapUnenforcedEvent['reason'], role: LlmEndpointRole): void {
    if (this.#unenforced.has(reason)) return;
    this.#unenforced.add(reason);
    this.emit({ type: 'money_cap_unenforced', at: this.clock.now(), reason, role });
  }

  /** The totals so far, as `end` would report them with this status. */
  totals(status: RunTotals['status']): RunTotals {
    const sums = runSums(this.#sums, this.budget.maxSpend, this.#hits);
    // Turns are claimed when a call is sent; a call still in flight has a turn and no sums yet.
    return { status, ...sums, turns: this.#turns, inputTokensCharged: this.#inputCharged };
  }

  /**
   * Ends the run: `cancelled` whatever is asked once the caller's signal has fired. Every call must
   * have settled first. Emits `run_ended` and returns the totals.
   */
  end(status: 'completed' | 'failed', outcome: RunEndedEvent['outcome'] = null): RunTotals {
    if (this.#ended) throw new Error('Run: the run has already ended');
    if (this.#inFlight > 0) throw new Error('Run: a model call is still in flight');
    this.#ended = true;
    this.#detach();
    const totals = this.totals(this.cancelled ? 'cancelled' : status);
    const { inputTokensCharged: _, ...rest } = totals;
    this.emit({ type: 'run_ended', at: this.clock.now(), outcome, ...rest });
    return totals;
  }
}

/** Starts a run: validates the budgets and emits `run_started`. */
export function startRun(options: RunOptions): Run {
  return new Run(options);
}
