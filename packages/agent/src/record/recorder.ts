// Persists a run as it happens (S§4.4, S§5.16), driven by the harness's events: pass a recorder's
// `onEvent` to `runAgent` or `startRun`. The harness knows nothing of storage.
//
//   const recorder = recordRun({ store, profileId, secrets: [endpoint.endpoint.key] });
//   const result = await runAgent({ ...options, onEvent: recorder.onEvent });
//
// What is written, and when:
// - `run_started`: the run row (status `running`, its type, budgets, start time, zero totals);
// - each `model_call` and `tool_call` (a step's end): the step, with the run's totals so far
//   (summed by the harness's own rule, `runSums`), in one write, in the order the steps end;
// - `run_ended`: the final status, end time and totals.
// A store that fails never throws into the run: the recorder catches it, reports it once through
// `onStoreError` (as the harness reports a failing breaker once, `breaker_unavailable`), tells the
// store to let the run go (`release`), and writes nothing more for that run, so what is stored is
// always a consistent prefix of the run (its steps and their totals). The run goes on.
import type { EndpointKey, JsonValue } from '@agentic-dasher/llm';
import type { BudgetKind } from '@agentic-dasher/shared';
import { runSums } from '../run/budget.ts';
import type { ModelCallEvent, RunEvent, RunStartedEvent } from '../run/events.ts';
import { foldRun, type RunIds } from '../run/record.ts';
import { boundPayload, PAYLOAD_LIMIT_BYTES, scrubStep } from './payload.ts';
import type { NewRun, NewStep, RunEnd, RunProgress, RunStore } from './store.ts';

export type RecorderOperation = 'insert_run' | 'insert_step' | 'end_run';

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
   * The keys of the endpoints the run calls. Every string stored is scrubbed of them: the harness
   * scrubs failures and tool results already, this also catches a reply that echoes a key.
   */
  readonly secrets?: readonly (EndpointKey | null)[];
  /** Default PAYLOAD_LIMIT_BYTES. */
  readonly payloadLimitBytes?: number;
  /** Told once, when the store first fails; must not throw (a throw is ignored). */
  readonly onStoreError?: (failure: RecorderFailure) => void;
}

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
  #runId: number | null = null;
  #failure: RecorderFailure | null = null;
  #ended = false;

  constructor(options: RecorderOptions) {
    this.#store = options.store;
    this.#profileId = options.profileId;
    this.#keys = (options.secrets ?? []).filter((k): k is EndpointKey => k !== null);
    this.#limit = options.payloadLimitBytes ?? PAYLOAD_LIMIT_BYTES;
    boundPayload(null, this.#limit);
    this.#onStoreError = options.onStoreError;
  }

  /** The run's id once its row is written; null before, or when that write failed. */
  get runId(): number | null {
    return this.#runId;
  }

  /** The store's first failure, after which nothing more was written; null while all is well. */
  get failure(): RecorderFailure | null {
    return this.#failure;
  }

  /** The harness's `onEvent`. Never throws. */
  readonly onEvent = (event: RunEvent): void => {
    if (this.#failure !== null || this.#ended) return;
    switch (event.type) {
      case 'run_started':
        this.#write('insert_run', () => {
          if (this.#started !== null) throw new Error('RunRecorder: a recorder records one run');
          this.#started = event;
          this.#runId = this.#store.insertRun(this.#newRun(event));
        });
        return;
      case 'budget_hit':
        this.#hits.push(event.budget);
        return;
      case 'model_call':
      case 'tool_call':
        if (event.type === 'model_call') this.#calls.push(event);
        this.#write('insert_step', () => {
          const { started, runId } = this.#open();
          this.#store.insertStep(runId, this.#step(started, event), this.#progress(started));
        });
        return;
      case 'run_ended':
        this.#ended = true;
        this.#write('end_run', () => {
          const { started, runId } = this.#open();
          const record = foldRun([started, event], this.#ids(runId)).record;
          const end: RunEnd = {
            status: event.status,
            endedAt: iso(event.at),
            turns: record.turns,
            budgetHits: record.budgetHits,
            cost: record.cost,
            'gen_ai.usage.input_tokens': record['gen_ai.usage.input_tokens'],
            'gen_ai.usage.cache_read.input_tokens': record['gen_ai.usage.cache_read.input_tokens'],
            'gen_ai.usage.cache_write.input_tokens':
              record['gen_ai.usage.cache_write.input_tokens'],
            'gen_ai.usage.output_tokens': record['gen_ai.usage.output_tokens'],
            'gen_ai.usage.reasoning.output_tokens': record['gen_ai.usage.reasoning.output_tokens'],
          };
          this.#store.endRun(runId, end);
        });
        return;
      default:
        return;
    }
  };

  #open(): { started: RunStartedEvent; runId: number } {
    if (this.#started === null || this.#runId === null) {
      throw new Error('RunRecorder: a step or end came before the run started');
    }
    return { started: this.#started, runId: this.#runId };
  }

  /** Ids for `foldRun`, which needs some: the store gives the real ones. */
  #ids(runId: number): RunIds {
    return { runId, profileId: this.#profileId, stepId: (index) => index + 1 };
  }

  #newRun(started: RunStartedEvent): NewRun {
    const { id: _, ...run } = foldRun([started], this.#ids(1)).record;
    return run;
  }

  #step(started: RunStartedEvent, event: RunEvent): NewStep {
    const [folded] = foldRun([started, event], this.#ids(1)).steps;
    if (folded === undefined) throw new Error('RunRecorder: the event folded into no step');
    const { id: _id, runId: _run, profileId: _profile, ...step } = folded;
    const clean = scrubStep(step, this.#keys);
    const payload = boundPayload(clean.payload as JsonValue | null, this.#limit);
    return { ...clean, payload: payload as NewStep['payload'] };
  }

  /** The run's totals over the steps ended so far, summed as the run sums them. */
  #progress(started: RunStartedEvent): RunProgress {
    const sums = runSums(this.#calls, started.budget.maxSpend, this.#hits);
    return {
      turns: sums.turns,
      budgetHits: [...sums.budgetHits],
      cost: sums.cost,
      ...sums.usage,
    };
  }

  #write(operation: RecorderOperation, write: () => void): void {
    try {
      write();
    } catch (error) {
      const failure: RecorderFailure = { operation, runId: this.#runId, error };
      this.#failure = failure;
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
}

/** A recorder for one run: pass its `onEvent` to the harness. */
export function recordRun(options: RecorderOptions): RunRecorder {
  return new RunRecorder(options);
}
