// Persists a run as it happens (S§4.4, S§5.16), driven by the harness's events: pass a recorder's
// `onEvent` to `runAgent` or `startRun`. The harness knows nothing of storage.
//
//   const recorder = recordRun({ store, profileId, secrets: [endpoint.endpoint.key] });
//   const result = await runAgent({ ...options, onEvent: recorder.onEvent });
//
// What is written, and when:
// - `run_started`: the run row: status `running`, its type, budgets and start time, no turn, and
//   totals not known yet (cost `none`, usage null; nothing has been counted, which is not zero);
// - each `model_call` and `tool_call` (a step's end): the step, with the run's totals so far
//   (what the ended steps add up to under the harness's own rule, `runSums`), in one write, in the
//   order the steps end;
// - `run_ended`: the final status, end time and totals.
//
// A store never throws into the run. A write that did not get the store's lock in time
// (RunStoreBusyError) is kept, in order, and tried again with the next event; at the run's end what
// still waits is tried again every RECORDER_END_RETRY_MS on an unref'd timer, up to
// RECORDER_END_RETRIES times (30 s), while the store's heartbeat goes on. At most
// RECORDER_QUEUE_MAX_STEPS steps and RECORDER_QUEUE_MAX_BYTES of their payloads wait (besides the
// run row and the end). Any other error, more waiting than that, or writes still waiting once the
// end's retries are spent: the recorder reports it once through `onStoreError` (as the harness reports a failing breaker once,
// `breaker_unavailable`), tells the store to let the run go (`release`), and writes nothing more
// for that run, so what is stored is always a consistent prefix of the run (its steps and their
// totals). The run goes on.
import type { EndpointKey, JsonValue } from '@agentic-dasher/llm';
import type { BudgetKind } from '@agentic-dasher/shared';
import { NULL_USAGE, runSums } from '../run/budget.ts';
import type { ModelCallEvent, RunEndedEvent, RunEvent, RunStartedEvent } from '../run/events.ts';
import { foldRun, type RunIds } from '../run/record.ts';
import { boundPayload, PAYLOAD_LIMIT_BYTES, scrubStep } from './payload.ts';
import {
  type NewRun,
  type NewStep,
  type RunEnd,
  type RunProgress,
  type RunStore,
  RunStoreBusyError,
} from './store.ts';

export type RecorderOperation = 'insert_run' | 'insert_step' | 'end_run';

/** Steps that may wait for the store's lock before the recorder gives the run up. */
export const RECORDER_QUEUE_MAX_STEPS = 64;
/** The UTF-8 size of the step payloads that may wait for the store's lock: 8 MiB. */
export const RECORDER_QUEUE_MAX_BYTES = 8 * 1024 * 1024;
/** At the run's end, writes the store was too busy for are tried again this often... */
export const RECORDER_END_RETRY_MS = 1000;
/** ...this many times (30 s in all) before the recorder gives the run up. */
export const RECORDER_END_RETRIES = 30;

/** The one failure a recorder reports: what it was doing, the run's id when it had one, the error. */
export interface RecorderFailure {
  readonly operation: RecorderOperation;
  readonly runId: number | null;
  readonly error: unknown;
}

export interface RecorderOptions {
  readonly store: RunStore;
  readonly profileId: number;
  /**
   * The keys of the endpoints the run calls, required so that no caller stores a key by forgetting
   * it. Every string stored is scrubbed of them: the harness scrubs failures and tool results
   * already; this also catches a reply or a tool call's arguments that echo a key. Write `[]` only
   * for a run whose endpoints have no key (a keyless local server); a null entry is skipped, so an
   * endpoint's `key` can be passed as it is.
   */
  readonly secrets: readonly (EndpointKey | null)[];
  /** Default PAYLOAD_LIMIT_BYTES. */
  readonly payloadLimitBytes?: number;
  /** Told once, when the recorder gives the run up; must not throw (a throw is ignored). */
  readonly onStoreError?: (failure: RecorderFailure) => void;
}

type Pending =
  | { readonly operation: 'insert_run'; readonly run: NewRun }
  | {
      readonly operation: 'insert_step';
      readonly step: NewStep;
      readonly progress: RunProgress;
      /** The UTF-8 size of the step's payload. */
      readonly bytes: number;
    }
  | { readonly operation: 'end_run'; readonly event: RunEndedEvent };

const iso = (ms: number) => new Date(ms).toISOString();

export class RunRecorder {
  readonly #store: RunStore;
  readonly #profileId: number;
  readonly #keys: readonly EndpointKey[];
  readonly #limit: number;
  readonly #onStoreError: ((failure: RecorderFailure) => void) | undefined;
  #started: RunStartedEvent | null = null;
  readonly #calls: ModelCallEvent[] = [];
  readonly #hits: BudgetKind[] = [];
  #queue: Pending[] = [];
  #endRetries = 0;
  #runId: number | null = null;
  #failure: RecorderFailure | null = null;
  #ended = false;

  constructor(options: RecorderOptions) {
    this.#store = options.store;
    this.#profileId = options.profileId;
    this.#keys = options.secrets.filter((k): k is EndpointKey => k !== null);
    this.#limit = options.payloadLimitBytes ?? PAYLOAD_LIMIT_BYTES;
    boundPayload(null, this.#limit);
    this.#onStoreError = options.onStoreError;
  }

  /** The run's id once its row is written; null before, or when that write failed. */
  get runId(): number | null {
    return this.#runId;
  }

  /** Why the recorder gave the run up, after which nothing more was written; null while all is well. */
  get failure(): RecorderFailure | null {
    return this.#failure;
  }

  /** The harness's `onEvent`. Never throws. */
  readonly onEvent = (event: RunEvent): void => {
    if (this.#failure !== null || this.#ended) return;
    try {
      this.#take(event);
    } catch (error) {
      const operation = event.type === 'run_started' ? 'insert_run' : 'insert_step';
      this.#giveUp(operation, error);
      return;
    }
    this.#flush(event.type === 'run_ended');
  };

  /** Turns an event into the write it calls for, queued. */
  #take(event: RunEvent): void {
    switch (event.type) {
      case 'run_started':
        if (this.#started !== null) throw new Error('RunRecorder: a recorder records one run');
        this.#started = event;
        this.#queue.push({ operation: 'insert_run', run: this.#newRun(event) });
        return;
      case 'budget_hit':
        this.#hits.push(event.budget);
        return;
      case 'model_call':
      case 'tool_call': {
        const started = this.#startedEvent();
        if (event.type === 'model_call') this.#calls.push(event);
        const step = this.#step(started, event);
        const bytes = Buffer.byteLength(JSON.stringify(step.payload), 'utf8');
        this.#queue.push({
          operation: 'insert_step',
          step,
          progress: this.#progress(started),
          bytes,
        });
        return;
      }
      case 'run_ended':
        this.#ended = true;
        this.#queue.push({ operation: 'end_run', event });
        return;
      default:
        return;
    }
  }

  /**
   * Writes what waits, in order, until it is all written or a write does not get the lock. At the
   * run's end (`final`) a busy write is tried again on a timer (`#retryEnd`).
   */
  #flush(final: boolean): void {
    if (this.#failure !== null) return;
    while (this.#queue.length > 0) {
      const next = this.#queue[0] as Pending;
      try {
        this.#write(next);
      } catch (error) {
        if (error instanceof RunStoreBusyError) {
          if (!final) break;
          if (this.#endRetries < RECORDER_END_RETRIES) {
            this.#retryEnd();
            return;
          }
        }
        this.#giveUp(next.operation, error);
        return;
      }
      this.#queue.shift();
    }
    const steps = this.#queue.filter((p) => p.operation === 'insert_step');
    const bytes = steps.reduce((sum, p) => sum + (p.operation === 'insert_step' ? p.bytes : 0), 0);
    if (steps.length > RECORDER_QUEUE_MAX_STEPS || bytes > RECORDER_QUEUE_MAX_BYTES) {
      const what =
        steps.length > RECORDER_QUEUE_MAX_STEPS
          ? `more than ${RECORDER_QUEUE_MAX_STEPS} steps`
          : 'more than 8 MiB of step payloads';
      const error = new RunStoreBusyError(`RunRecorder: ${what} waited for the store's lock`);
      this.#giveUp('insert_step', error);
    }
  }

  /** Tries what waits at the run's end again in RECORDER_END_RETRY_MS, on a timer that never holds the process open. */
  #retryEnd(): void {
    this.#endRetries += 1;
    const timer = setTimeout(() => this.#flush(true), RECORDER_END_RETRY_MS);
    (timer as { unref?: () => void }).unref?.();
  }

  #write(pending: Pending): void {
    if (pending.operation === 'insert_run') {
      this.#runId = this.#store.insertRun(pending.run);
      return;
    }
    const runId = this.#runId;
    if (runId === null) throw new Error('RunRecorder: a step or end came before the run started');
    if (pending.operation === 'insert_step') {
      this.#store.insertStep(runId, pending.step, pending.progress);
      return;
    }
    this.#store.endRun(runId, this.#end(this.#startedEvent(), pending.event, runId));
  }

  #startedEvent(): RunStartedEvent {
    if (this.#started === null) {
      throw new Error('RunRecorder: a step or end came before the run started');
    }
    return this.#started;
  }

  /** Ids for `foldRun`, which needs some: the store gives the real ones. */
  #ids(runId: number): RunIds {
    return { runId, profileId: this.#profileId, stepId: (index) => index + 1 };
  }

  #newRun(started: RunStartedEvent): NewRun {
    const { id: _, ...run } = foldRun([started], this.#ids(1)).record;
    return { ...run, ...this.#progress(started) };
  }

  #step(started: RunStartedEvent, event: RunEvent): NewStep {
    const [folded] = foldRun([started, event], this.#ids(1)).steps;
    if (folded === undefined) throw new Error('RunRecorder: the event folded into no step');
    const { id: _id, runId: _run, profileId: _profile, ...step } = folded;
    const clean = scrubStep(step, this.#keys);
    const payload = boundPayload(clean.payload as JsonValue | null, this.#limit);
    return { ...clean, payload: payload as NewStep['payload'] };
  }

  /**
   * The run's totals over the model calls ended so far, summed as the run sums them; unknown (cost
   * `none`, usage null) before the first has ended.
   */
  #progress(started: RunStartedEvent): RunProgress {
    if (this.#calls.length === 0) {
      return { turns: 0, budgetHits: [...this.#hits], cost: { source: 'none' }, ...NULL_USAGE };
    }
    const sums = runSums(this.#calls, started.budget.maxSpend, this.#hits);
    return {
      turns: sums.turns,
      budgetHits: [...sums.budgetHits],
      cost: sums.cost,
      ...sums.usage,
    };
  }

  #end(started: RunStartedEvent, event: RunEndedEvent, runId: number): RunEnd {
    const record = foldRun([started, event], this.#ids(runId)).record;
    return {
      status: event.status,
      endedAt: iso(event.at),
      turns: record.turns,
      budgetHits: record.budgetHits,
      cost: record.cost,
      'gen_ai.usage.input_tokens': record['gen_ai.usage.input_tokens'],
      'gen_ai.usage.cache_read.input_tokens': record['gen_ai.usage.cache_read.input_tokens'],
      'gen_ai.usage.cache_write.input_tokens': record['gen_ai.usage.cache_write.input_tokens'],
      'gen_ai.usage.output_tokens': record['gen_ai.usage.output_tokens'],
      'gen_ai.usage.reasoning.output_tokens': record['gen_ai.usage.reasoning.output_tokens'],
    };
  }

  #giveUp(operation: RecorderOperation, error: unknown): void {
    const failure: RecorderFailure = { operation, runId: this.#runId, error };
    this.#failure = failure;
    this.#queue = [];
    if (this.#runId !== null) {
      try {
        this.#store.release(this.#runId);
      } catch {
        // The store is failing; the run is closed later all the same (store.ts).
      }
    }
    try {
      this.#onStoreError?.(failure);
    } catch {
      // A reporter that throws must not reach the run.
    }
  }
}

/** A recorder for one run: pass its `onEvent` to the harness. */
export function recordRun(options: RecorderOptions): RunRecorder {
  return new RunRecorder(options);
}
