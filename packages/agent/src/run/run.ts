// A run (S§5.7): the four required budgets, the spend ledger, the breaker, retries and the events,
// around single model calls. The loop (loop.ts) and the fast-search steps both call through here,
// so every model call of every feature passes the same gates.
//
// What each budget guarantees (the gates run in code before every model call, S§2.6):
// - turns: a model call takes a turn when it is sent; retries do not. Turns are claimed
//   synchronously, so concurrent calls never take more than `maxTurns`. Never exceeded.
// - deadline: no call or retry starts at or after the deadline it works to: `startedAt +
//   deadlineMs`, or for the loop's normal calls that less the slice kept for the final call
//   (loop.ts). Every call's `deadlineAt` is the earlier of that and the run type's per-call limit,
//   and the loop stops waiting for tools at its own. Overshoot: what an adapter takes to return at
//   its deadline, at most ADAPTER_GRACE_MS (a call still open then is given up), plus the
//   (synchronous) finisher.
// - input tokens: no normal call starts once the input counted so far (the normalised input each
//   attempt reported; the reservation's input bound for a reply that reported none) has reached
//   `maxInputTokens`. Overshoot: the input of the calls in flight when it was reached (one call in
//   the loop), plus the forced final call, which tokens do not gate. A failed attempt that reported
//   no usage is counted as no input: what it read is not known. That is kept on purpose: turns and
//   attempts bound how many such attempts a run makes, this budget guards the size of the context
//   sent, and money has already charged such an attempt its full reservation.
// - spend: every call reserves its worst case (`worstCaseCost` on `inputTokenBound` and the
//   request's `maxOutputTokens`) against what is left before it is sent, and settles to its actual
//   cost after (`callCost`, or `failedCallCost` for a failure, never zero; an unknown cost stands at
//   its reservation). A loop's normal call is sent only if the money left also covers the worst
//   case of a final call on the transcript as it stands (checked, not reserved). Never exceeded
//   where the endpoint has prices in the cap's currency, the input bound holds (and the endpoint's
//   context length, when known, is right), the reply's output stays within the request's cap and
//   the provider bills no more than those prices; where what is settled passes the cap all the same
//   (a reply billed past its output cap), a spend hit is recorded and no further call can reserve.
//   Where an endpoint has a currency but no input or output price, the worst case is unknown and
//   nothing is reserved: a call starts while what is booked is under the cap, but a cost that comes
//   back unknown books nothing, so the cap stops calls only on costs that come back known (the
//   provider's figure, or usage the prices can cost) and is otherwise not enforced. With no prices,
//   or prices in another currency, the cap is not enforced. Wherever a cost is unknown the run says
//   so in an event, records cost `none`, and records no spend hit.
import {
  callCost,
  type EndpointKey,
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
  attemptUsage,
  inputTokenBound,
  NULL_USAGE,
  runSums,
  SpendLedger,
  type StepSums,
} from './budget.ts';
import { type Clock, onMachineClock, runClock, systemClock } from './clock.ts';
import type {
  AttemptRecord,
  BreakerUnavailableEvent,
  MoneyCapUnenforcedEvent,
  RunEndedEvent,
  RunEvent,
} from './events.ts';
import { cutText } from './text.ts';

/**
 * The circuit breaker of one endpoint (S§5.7 "Reliability"). The harness asks and reports; storage
 * and the 3-failures, 300-s rule are the caller's. A breaker may throw, reject or stall: the run
 * waits for it at most ADAPTER_GRACE_MS (and not past a cancel), reads a failed or late `isOpen` as
 * closed, drops a failed or late record, and says so in a `breaker_unavailable` event.
 */
export interface EndpointBreaker {
  isOpen(): boolean | Promise<boolean>;
  /** A call got a reply (any stop outcome, a refusal included). */
  recordSuccess(): void | Promise<void>;
  /**
   * A call failed and one of its attempts was evidence against the endpoint: once per call, with
   * the kind of its last attempt that was (`Run`'s `#evidence`). A cancel is never evidence.
   */
  recordFailure(kind: WireFailureKind): void | Promise<void>;
}

/**
 * A timeout is evidence of a slow endpoint only when the attempt that timed out had run this long,
 * or the run type's per-call limit where that is shorter: an attempt cut sooner was squeezed by
 * what was left of the call or the run, which is no sign of the endpoint.
 */
export const BREAKER_TIMEOUT_MIN_MS = 20_000;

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
  /** The machine's by default. The run reads it through a clock of its own that is never set back. */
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

/** How the harness makes a call; `Run.call` makes a plain one. */
export interface CallOptions {
  /** The forced finish's final call: input tokens do not gate it. */
  readonly final: boolean;
  /** The deadline this call works to, if earlier than the run's (the loop keeps a slice). */
  readonly deadlineAt?: number;
  /**
   * A final call to keep money for: each attempt is sent only if the money left covers its own
   * worst case plus this call's, and reserves only its own.
   */
  readonly keepFor?: CallSpec;
}

type Request = Omit<WireRequest, 'signal' | 'deadlineAt'>;

/** The wire request of a call, without its signal and deadline. */
function requestOf(spec: CallSpec): Request {
  return {
    system: spec.system,
    messages: spec.messages,
    tools: spec.tools ?? [],
    toolChoice: spec.toolChoice ?? { type: 'auto' },
    output: spec.output ?? null,
    effort: spec.effort,
    maxOutputTokens: spec.maxOutputTokens,
    cachePrefix: spec.cachePrefix ?? false,
  };
}

/** The failure with every provider string scrubbed of the endpoint's key. */
function scrubbed(failure: WireFailure, key: EndpointKey | null): WireFailure {
  if (key === null) return failure;
  const scrub = (text: string | null) => (text === null ? null : key.scrub(text));
  return {
    ...failure,
    message: scrub(failure.message),
    providerErrorType: scrub(failure.providerErrorType),
    providerErrorCode: scrub(failure.providerErrorCode),
    requestId: scrub(failure.requestId),
  };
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
  /** The run's own clock: the caller's, never set back (clock.ts `runClock`). */
  readonly clock: Clock;
  /** The caller's clock, as the machine's clock is what an adapter reads. */
  readonly #machine: Clock;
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
  readonly #breakerNoted = new Set<string>();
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
    this.#machine = options.clock ?? systemClock;
    this.clock = runClock(this.#machine);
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
    return this.callModel(spec, { final: false });
  }

  /** For the harness: a model call, as `options` say. */
  async callModel(spec: CallSpec, options: CallOptions): Promise<CallResult> {
    if (this.#ended) throw new Error('Run: the run has ended');
    if (!Version.safeParse(spec.promptVersion).success) {
      throw new Error('Run: the prompt version is not a valid version label');
    }
    if (!(Number.isSafeInteger(spec.maxOutputTokens) && spec.maxOutputTokens > 0)) {
      throw new Error('Run: maxOutputTokens is a positive whole number');
    }
    // Counted from here, so `end` cannot pass a call that is still asking the breaker.
    if (options.deadlineAt !== undefined && !Number.isFinite(options.deadlineAt)) {
      throw new Error('Run: a call deadline is a finite instant');
    }
    this.#inFlight += 1;
    try {
      return await this.#call(spec, options);
    } finally {
      this.#inFlight -= 1;
    }
  }

  async #call(spec: CallSpec, options: CallOptions): Promise<CallResult> {
    if (this.cancelled) return { kind: 'cancelled' };
    const breaker = spec.endpoint.breaker;
    const open = await this.#ask(spec.endpoint, 'is_open', () => breaker.isOpen(), false);
    if (this.cancelled) return { kind: 'cancelled' };
    if (open) return { kind: 'breaker_open' };
    const request = requestOf(spec);
    const deadlineAt = Math.min(this.deadlineAt, options.deadlineAt ?? this.deadlineAt);
    // From here to the claim nothing awaits, so concurrent calls see each other's turn and money.
    const startedAt = this.clock.now();
    if (this.#turns >= this.budget.maxTurns) return this.#stop('turns');
    const gate = this.#gate(spec.endpoint, request, options, deadlineAt);
    if (typeof gate === 'string') return this.#stop(gate);
    this.#turns += 1;
    const index = this.nextStepIndex();
    this.emit({ type: 'step_started', at: startedAt, index, operation: 'chat' });
    const callDeadline =
      this.#perCallMs === null ? deadlineAt : Math.min(deadlineAt, startedAt + this.#perCallMs);
    return this.#attempts(spec, request, options, deadlineAt, {
      index,
      startedAt,
      callDeadline,
      firstHold: gate,
    });
  }

  async #attempts(
    spec: CallSpec,
    request: Request,
    options: CallOptions,
    deadlineAt: number,
    step: {
      readonly index: number;
      readonly startedAt: number;
      readonly callDeadline: number;
      readonly firstHold: Held;
    },
  ): Promise<CallResult> {
    const { index, startedAt, callDeadline } = step;
    const attempts: AttemptRecord[] = [];
    let held = step.firstHold;
    /** The kind of the last attempt that was evidence about the endpoint. */
    let evidence: WireFailureKind | null = null;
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
      evidence = this.#evidence(failure, attempts.at(-1), callDeadline) ?? evidence;
      if (this.cancelled) {
        result = { kind: 'cancelled' };
        break;
      }
      // Whatever kind the adapter gave it, a failure at the deadline the call worked to ends the
      // call as that deadline, so the loop's final call still runs in the time kept for it.
      if (this.clock.now() >= deadlineAt) {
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
      const perCallOver = this.clock.now() >= callDeadline && callDeadline < deadlineAt;
      const gate = perCallOver ? null : this.#gate(spec.endpoint, request, options, deadlineAt);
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
      usage = addUsage(usage, attemptUsage(a.reply, a.failure));
      cost = addCost(cost, a.cost);
    }
    const reply = last.ok ? last.reply : null;
    this.#sums.push({ usage: usage ?? NULL_USAGE, cost: cost ?? NONE, reply });
    this.emit({
      type: 'model_call',
      index,
      startedAt,
      endedAt: this.clock.now(),
      role: spec.endpoint.role,
      promptVersion: spec.promptVersion,
      wire: spec.endpoint.adapter.wire,
      requestModel: spec.endpoint.endpoint.model,
      final: options.final,
      request: toJson({ ...request, deadlineAt: callDeadline }),
      attempts,
      reply,
      failure: last.ok ? null : last.failure,
      usage: usage ?? NULL_USAGE,
      cost: cost ?? NONE,
    });
    await this.#report(spec.endpoint, result, evidence);
    if (result.kind === 'budget') this.recordHit(result.budget);
    return result;
  }

  /**
   * What a failed attempt tells about the endpoint (S§5.7 "Reliability"), or null for nothing:
   * - nothing once the run's cancel has fired: a failure seen after it is the cancel's doing,
   *   whatever kind the adapter gave it;
   * - at or after the deadline the attempt worked to (the call deadline), a `timeout` whatever kind
   *   the adapter gave, if the attempt ran long enough to show a slow endpoint (below);
   * - before it, its kind where the seam's policy counts it, and an adapter's own `timeout` again
   *   only if the attempt ran long enough.
   * Long enough is BREAKER_TIMEOUT_MIN_MS, or the per-call limit where that is shorter.
   */
  #evidence(
    failure: WireFailure,
    attempt: AttemptRecord | undefined,
    callDeadline: number,
  ): WireFailureKind | null {
    if (this.cancelled || attempt === undefined) return null;
    const floor = Math.min(BREAKER_TIMEOUT_MIN_MS, this.#perCallMs ?? BREAKER_TIMEOUT_MIN_MS);
    const ranLong = attempt.endedAt - attempt.startedAt >= floor;
    if (attempt.endedAt >= callDeadline) return ranLong ? 'timeout' : null;
    if (!failure.countsForBreaker) return null;
    if (failure.kind === 'timeout' && !ranLong) return null;
    return failure.kind;
  }

  /**
   * Tells the breaker what the call showed of the endpoint, once: a reply is a success; otherwise
   * the kind of its last attempt that was evidence, or nothing.
   */
  async #report(
    endpoint: RunEndpoint,
    result: CallResult,
    evidence: WireFailureKind | null,
  ): Promise<void> {
    const breaker = endpoint.breaker;
    if (result.kind === 'reply') {
      await this.#ask(endpoint, 'record_success', () => breaker.recordSuccess(), undefined);
    } else if (evidence !== null) {
      await this.#ask(endpoint, 'record_failure', () => breaker.recordFailure(evidence), undefined);
    }
  }

  /**
   * One call to the endpoint's breaker, which is storage and may fail or stall: it never throws,
   * and it is not waited for past ADAPTER_GRACE_MS or a cancel that fires while it runs. A failed
   * or late answer is `fallback` (an `isOpen` reads as closed, a record is dropped) and is noted
   * once a run in a `breaker_unavailable` event. A record made after the cancel (the evidence of an
   * attempt before it) is still waited for, up to the grace period.
   */
  async #ask<T>(
    endpoint: RunEndpoint,
    operation: BreakerUnavailableEvent['operation'],
    op: () => T | Promise<T>,
    fallback: T,
  ): Promise<T> {
    let answer: T | Promise<T>;
    try {
      answer = op();
    } catch {
      this.#unavailable(endpoint.role, operation, 'failed');
      return fallback;
    }
    // A breaker that answers at once is not waited for at all.
    const thenable =
      typeof answer === 'object' &&
      answer !== null &&
      typeof (answer as { then?: unknown }).then === 'function';
    if (!thenable) return answer as T;
    const stop = new AbortController();
    const waitFor = this.signal.aborted ? stop.signal : AbortSignal.any([stop.signal, this.signal]);
    const work = Promise.resolve(answer).then(
      (value) => ({ ok: true as const, value }),
      () => ({ ok: false as const }),
    );
    const late = this.clock.sleep(ADAPTER_GRACE_MS, waitFor).then(() => null);
    try {
      const done = await Promise.race([work, late]);
      if (done === null) {
        if (!this.cancelled) this.#unavailable(endpoint.role, operation, 'late');
        return fallback;
      }
      if (!done.ok) {
        this.#unavailable(endpoint.role, operation, 'failed');
        return fallback;
      }
      return done.value;
    } finally {
      stop.abort();
    }
  }

  #unavailable(
    role: LlmEndpointRole,
    operation: BreakerUnavailableEvent['operation'],
    reason: BreakerUnavailableEvent['reason'],
  ): void {
    const key = `${operation}:${reason}`;
    if (this.#breakerNoted.has(key)) return;
    this.#breakerNoted.add(key);
    this.emit({ type: 'breaker_unavailable', at: this.clock.now(), role, operation, reason });
  }

  /**
   * The adapter's call. An adapter honours the signal and the deadline and never rejects; one that
   * breaks that contract cannot hold the run: a rejection becomes a failure (not retried, not the
   * endpoint's fault), and a call still open ADAPTER_GRACE_MS after its deadline or the cancel is
   * given up as `timeout` or `aborted` with no usage, so it settles at its full reservation. Every
   * failure is scrubbed of the endpoint's key before the run keeps it, whoever made it: an adapter
   * scrubs its provider's strings, but a thrown error's message passes through nothing else.
   *
   * An adapter reads the machine's clock, so it is handed the deadline as that clock has it now. One
   * set back during the call lengthens the adapter's own limit, and the guard here ends the call.
   */
  async #send(endpoint: RunEndpoint, request: WireRequest): Promise<WireResult> {
    const key = endpoint.endpoint.key;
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
        const deadlineAt = onMachineClock(request.deadlineAt, this.clock, this.#machine);
        return await endpoint.adapter.call(endpoint.endpoint, { ...request, deadlineAt });
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        // Scrubbed before it is cut, so a cut cannot leave part of the key behind.
        const message = cutText(`the adapter threw: ${text}`, 500, key);
        const failure = wireFailure('invalid_response', { message });
        return { ok: false, failure: { ...failure, retryable: false, countsForBreaker: false } };
      }
    };
    try {
      const result = await Promise.race([call(), guard()]);
      return result.ok ? result : { ok: false, failure: scrubbed(result.failure, key) };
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
    request: Request,
    options: CallOptions,
    deadlineAt: number,
  ): Held | Exclude<BudgetKind, 'turns'> {
    if (this.clock.now() >= deadlineAt) return 'deadline';
    if (!options.final && this.#inputCharged >= this.budget.maxInputTokens) return 'input_tokens';
    const { held, unenforced, fits } = this.#money(endpoint, request, options.keepFor);
    if (unenforced !== null) this.#unenforce(unenforced, endpoint.role);
    if (!fits) return 'spend';
    if (unenforced === null && !this.#ledger.tryReserve(held.nanos)) return 'spend';
    return held;
  }

  /**
   * The money gate's answer for one attempt, as the ledger stands: what it would hold, why no cap
   * can be enforced on it (null when one can), and whether it may be sent. Changes nothing.
   */
  #money(
    endpoint: RunEndpoint,
    request: Request,
    keepFor?: CallSpec,
  ): {
    readonly held: Held;
    readonly unenforced: 'no_prices' | 'currency_mismatch' | null;
    readonly fits: boolean;
  } {
    const inputBound = inputTokenBound(request, endpoint.endpoint.capabilities.contextLength);
    const prices = endpoint.prices;
    const free: Held = { nanos: 0, cost: NONE, inputBound };
    if (prices === null) return { held: free, unenforced: 'no_prices', fits: true };
    if (prices.currency !== this.budget.maxSpend.currency) {
      return { held: free, unenforced: 'currency_mismatch', fits: true };
    }
    const worst = worstCaseCost(prices, inputBound, request.maxOutputTokens);
    if (worst.source === 'none') {
      return { held: free, unenforced: 'no_prices', fits: this.#ledger.hasRoom() };
    }
    const keep = keepFor === undefined ? 0 : this.#worstNanos(keepFor);
    return {
      held: { nanos: worst.amountNanos, cost: worst, inputBound },
      unenforced: null,
      fits: this.#ledger.fits(worst.amountNanos + keep),
    };
  }

  /**
   * Whether the money gate would let this call's first attempt through now: the gate's own answer
   * (`#money`), so a caller can size a request before it sends it. It reserves nothing, records no
   * hit and emits nothing, and it speaks for money only: turns, time, input tokens and the breaker
   * are asked when the call is made.
   */
  affords(spec: CallSpec): boolean {
    return this.#money(spec.endpoint, requestOf(spec)).fits;
  }

  /** What a call would reserve in the cap's currency; 0 where it could reserve nothing. */
  #worstNanos(spec: CallSpec): number {
    const prices = spec.endpoint.prices;
    if (prices === null || prices.currency !== this.budget.maxSpend.currency) return 0;
    const request = requestOf(spec);
    const contextLength = spec.endpoint.endpoint.capabilities.contextLength;
    const worst = worstCaseCost(
      prices,
      inputTokenBound(request, contextLength),
      request.maxOutputTokens,
    );
    return worst.source === 'none' ? 0 : worst.amountNanos;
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
    // A reply billed past its output cap can settle above the cap: the record says so.
    if (this.#ledger.overspent) this.recordHit('spend');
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
