// The typed events of a run (S§5.7), emitted in order as things happen. They carry everything the
// run and run_step rows need (S§4.4), so `foldRun` builds both without re-deriving anything. Times
// are milliseconds since the epoch on the run's clock.
import type { JsonValue, Usage, WireFailure, WireReply } from '@agentic-dasher/llm';
import type {
  BudgetKind,
  LlmEndpointRole,
  LlmWire,
  Refusal,
  RunBudget,
  RunCost,
  RunStatus,
  RunType,
} from '@agentic-dasher/shared';

export interface RunStartedEvent {
  readonly type: 'run_started';
  readonly at: number;
  readonly runType: RunType;
  readonly budget: RunBudget;
  /** The instant the run's deadline passes: `at` plus `budget.deadlineMs`. */
  readonly deadlineAt: number;
}

/** A step began; its `model_call` or `tool_call` event with the same index ends it. */
export interface StepStartedEvent {
  readonly type: 'step_started';
  readonly at: number;
  readonly index: number;
  readonly operation: 'chat' | 'execute_tool';
}

/** One attempt of a model call: every attempt is sent, settled and kept for the record. */
export interface AttemptRecord {
  /** The backoff or retry-after waited on the run's clock before this attempt; 0 for the first. */
  readonly waitedMs: number;
  readonly startedAt: number;
  readonly endedAt: number;
  /** What was held against the spend cap before it was sent; `none` when nothing could be. */
  readonly reservation: RunCost;
  /** What it settled at: the reply's cost, or `failedCallCost` for a failure; never zero. */
  readonly cost: RunCost;
  readonly reply: WireReply | null;
  readonly failure: WireFailure | null;
}

/** A model call (one turn), with all its attempts. */
export interface ModelCallEvent {
  readonly type: 'model_call';
  readonly index: number;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly role: LlmEndpointRole;
  readonly promptVersion: string;
  readonly wire: LlmWire;
  readonly requestModel: string;
  /** The tool-less final call of a forced finish. */
  readonly final: boolean;
  /** The request as sent (its first attempt), without the AbortSignal. */
  readonly request: JsonValue;
  readonly attempts: readonly AttemptRecord[];
  /** The last attempt's reply, or null when it failed. */
  readonly reply: WireReply | null;
  /** The last attempt's failure, or null when it replied. */
  readonly failure: WireFailure | null;
  /**
   * The sum over the attempts: a reply's usage always counts (a count it did not report makes the
   * sum's null), a failed attempt's only when it saw some. All null when nothing counted.
   */
  readonly usage: Usage;
  /** The sum of what every attempt settled at; `none` when any is unknown. */
  readonly cost: RunCost;
}

/** A tool call: run, refused (not run), or ended by the deadline or a cancel. */
export interface ToolCallEvent {
  readonly type: 'tool_call';
  readonly index: number;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly callId: string;
  readonly name: string;
  readonly rawArguments: string;
  readonly executed: boolean;
  /** The structured refusal returned to the model in place of running the tool. */
  readonly refusal: Refusal | null;
  /** The tool result as the model sees it. */
  readonly content: string;
  readonly isError: boolean;
}

/** A budget stopped something for the first time in this run (each kind at most once). */
export interface BudgetHitEvent {
  readonly type: 'budget_hit';
  readonly at: number;
  readonly budget: BudgetKind;
}

/**
 * The money cap cannot be guaranteed. `no_prices`: the endpoint has no prices, or no input or no
 * output price, so a call's worst case is unknown and nothing is reserved for it; the cap then
 * stops calls only on costs that come back known (the provider's figure, or usage the prices can
 * cost), since an unknown cost books nothing, and is otherwise not enforced at all.
 * `currency_mismatch`: its prices are in another currency than the cap, and nothing is booked.
 * `cost_unknown`: a call's cost came back unknown, so the run's recorded cost is unknown. Each
 * reason at most once a run.
 */
export interface MoneyCapUnenforcedEvent {
  readonly type: 'money_cap_unenforced';
  readonly at: number;
  readonly reason: 'no_prices' | 'currency_mismatch' | 'cost_unknown';
  readonly role: LlmEndpointRole;
}

/**
 * The endpoint's breaker (its storage) failed or did not answer within ADAPTER_GRACE_MS. A failed
 * or late `is_open` is read as closed (the call itself will show the endpoint's state); a failed or
 * late record is dropped. Each operation and reason at most once a run.
 */
export interface BreakerUnavailableEvent {
  readonly type: 'breaker_unavailable';
  readonly at: number;
  readonly role: LlmEndpointRole;
  readonly operation: 'is_open' | 'record_success' | 'record_failure';
  readonly reason: 'failed' | 'late';
}

export type FinishReason =
  /** `finishTurn` said the task is done (a `finish` tool was called). */
  | { readonly kind: 'finished' }
  | { readonly kind: 'budget'; readonly budget: BudgetKind }
  | { readonly kind: 'invalid_calls' }
  | { readonly kind: 'repeated_call' }
  | { readonly kind: 'truncated' }
  /** A normal call came back with no text and no tool call: no answer, and no final call either. */
  | { readonly kind: 'empty_reply' }
  | { readonly kind: 'refusal' }
  | { readonly kind: 'model_failed'; readonly failure: WireFailure['kind'] }
  | { readonly kind: 'breaker_open' }
  | { readonly kind: 'cancelled' };

/** The loop stopped mid-task and tries one tool-less final call before the finisher. */
export interface ForcedFinishEvent {
  readonly type: 'forced_finish';
  readonly at: number;
  readonly reason: FinishReason;
}

export interface RunEndedEvent {
  readonly type: 'run_ended';
  readonly at: number;
  readonly status: Exclude<RunStatus, 'running'>;
  /** How the loop ended (`answer`, `refusal`, `finisher`); null for a run of single calls. */
  readonly outcome: 'answer' | 'refusal' | 'finisher' | null;
  readonly turns: number;
  readonly usage: Usage;
  /** In the spend currency, or `none`. */
  readonly cost: RunCost;
  /** The hits the record can hold: no `spend` where the cost is unknown (S§4.4). */
  readonly budgetHits: readonly BudgetKind[];
}

export type RunEvent =
  | RunStartedEvent
  | StepStartedEvent
  | ModelCallEvent
  | ToolCallEvent
  | BudgetHitEvent
  | MoneyCapUnenforcedEvent
  | BreakerUnavailableEvent
  | ForcedFinishEvent
  | RunEndedEvent;
