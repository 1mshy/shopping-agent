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
// - `run_ended`: the final status, end time and totals, from the harness's own end event.
//
// A store never throws into the run. A write that did not get the store's lock in time
// (RunStoreBusyError) is kept, in order, and tried again with the next event. At most
// RECORDER_QUEUE_MAX_STEPS steps and RECORDER_QUEUE_MAX_BYTES of their payloads wait (besides the
// run row and the end). A payload is bounded before it is queued: over PAYLOAD_LIMIT_BYTES, or
// nested deeper than PAYLOAD_MAX_DEPTH (checked by a loop before anything recursive reads it), it
// is stored as a truncation marker (payload.ts).
//
// Giving up on steps never gives up on the run's own row. A step write that fails with any other
// error, a step that would make the queue longer than its bounds, or an event the recorder cannot
// turn into a write, stops the steps: the steps already stored are a consistent prefix of the run,
// the ones that waited are still written in order with every later event (unless the failure was a
// write's own, which drops them), and every later step is counted, not stored. The recorder still
// sees every event, so at the run's end it writes the run row (inserting it then if it was never
// written) with the run's real status and totals, and the count of steps not stored with the first
// store error's code (`RunEnd.stepsNotRecorded`), so such a row is recognisable alone. What still
// waits at the end is tried again every RECORDER_END_RETRY_MS on an unref'd timer, up to
// RECORDER_END_RETRIES times (30 s), while the store's heartbeat goes on; an end still busy after
// that goes to a small process-wide list (`PendingRunEnds`, at most RECORDER_PENDING_ENDS_MAX; the
// steps that waited are given up then), which tries its ends itself every PENDING_ENDS_RETRY_MS
// and which the hourly run-records job writes before it trims and repairs. Only an end that fails
// with an error that is not a busy lock, or that a full list drops, is given up: the store is told
// to let the run go (`release`), and the repair closes it. A total is never a partial sum shown as
// the run's total: the row ends with the harness's own totals, or the repair sets them to unknown.
//
// `onStoreError` hears each give-up once: when the steps stop, and when the end is given up (at
// most two reports for a run; three when the steps stopped for a full queue and a step that waited
// then fails with an error that is not a busy lock, which the run row then names). The run goes on.
import type { EndpointKey, JsonValue } from '@agentic-dasher/llm';
import type { BudgetKind } from '@agentic-dasher/shared';
import { NULL_USAGE, runSums } from '../run/budget.ts';
import type {
  ModelCallEvent,
  RunEndedEvent,
  RunEvent,
  RunStartedEvent,
  ToolCallEvent,
} from '../run/events.ts';
import { foldRun, type RunIds } from '../run/record.ts';
import {
  boundPayload,
  deepPayload,
  PAYLOAD_LIMIT_BYTES,
  PAYLOAD_MAX_DEPTH,
  payloadDepthWithin,
  scrubStep,
} from './payload.ts';
import {
  type NewRun,
  type NewStep,
  type RunEnd,
  type RunProgress,
  type RunStore,
  RunStoreBusyError,
  type StepsNotRecorded,
} from './store.ts';

export type RecorderOperation = 'insert_run' | 'insert_step' | 'end_run';

/** Steps that may wait for the store's lock; beyond, the recorder stops queueing steps. */
export const RECORDER_QUEUE_MAX_STEPS = 64;
/** The UTF-8 size of the step payloads that may wait for the store's lock: 8 MiB. */
export const RECORDER_QUEUE_MAX_BYTES = 8 * 1024 * 1024;
/** At the run's end, writes the store was too busy for are tried again this often... */
export const RECORDER_END_RETRY_MS = 1000;
/** ...this many times (30 s in all) before the end goes to the pending list. */
export const RECORDER_END_RETRIES = 30;
/** The most run ends a pending list holds; beyond, the oldest is dropped and reported. */
export const RECORDER_PENDING_ENDS_MAX = 50;
/** While a pending list holds any end, it tries them again this often on its own. */
export const PENDING_ENDS_RETRY_MS = 30_000;
/**
 * An end that has waited on a pending list this long is given up (its recorder reports it once and
 * releases the run, which the repair then closes). One hour: no duration in this package closes a
 * stale `running` run (the server's repair goes by the run's lease), so it is named here.
 */
export const PENDING_ENDS_MAX_AGE_MS = 60 * 60 * 1000;
/**
 * The shortest secret a recorder takes. A shorter key is scrubbed only whole and would blank every
 * ordinary word it spells (`the`); the endpoint service refuses such keys on save.
 */
export const RECORDER_MIN_SECRET_LENGTH = 8;

/** A failure a recorder reports: what it was doing, the run's id when it had one, the error. */
export interface RecorderFailure {
  readonly operation: RecorderOperation;
  readonly runId: number | null;
  readonly error: unknown;
}

/** A run's end waiting on a pending list. */
export interface PendingRunEnd {
  /**
   * Tries the end's write once: `written`; `waiting` while the store is still busy; `given_up`
   * after an error that is not a busy lock (its recorder reports that and releases the run).
   * Never throws.
   */
  attempt(): 'written' | 'waiting' | 'given_up';
  /**
   * Dropped from the list, full (`full`) or after waiting PENDING_ENDS_MAX_AGE_MS (`too_old`): its
   * recorder reports it once and releases the run. Never throws.
   */
  drop(reason?: 'full' | 'too_old'): void;
}

/** A one-shot timer for a pending list's retries. Node's, unref'd, by default. */
export interface PendingTimer {
  /** Calls `fn` once after `ms`; returns the handle `clear` takes. Must not hold the process open. */
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const UNREF_TIMER: PendingTimer = {
  set: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    (timer as { unref?: () => void }).unref?.();
    return timer;
  },
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Run ends that their recorders could not write within RECORDER_END_RETRIES (the store's lock was
 * held throughout). While it holds any, the list tries them itself every PENDING_ENDS_RETRY_MS, on
 * a timer that never holds the process open (none is set while it is empty); the run-records job
 * also writes them (`writeAll`) at the start of every pass, before it trims and repairs. At most
 * `max` wait; adding one more drops the oldest. Process-wide by default (PENDING_RUN_ENDS), so a
 * list outlives the recorders that fill it; it does not outlive the process, and a run whose end
 * it held is then closed by the repair once its lease runs out.
 */
export class PendingRunEnds {
  readonly #max: number;
  readonly #timer: PendingTimer;
  readonly #now: () => number;
  #ends: { readonly end: PendingRunEnd; readonly since: number }[] = [];
  /** The retry set, while the list holds any end; null otherwise. */
  #retry: { readonly handle: unknown } | null = null;
  /** `stop` was called: the database is closing, nothing is tried again. */
  #stopped = false;

  constructor(
    max: number = RECORDER_PENDING_ENDS_MAX,
    timer: PendingTimer = UNREF_TIMER,
    now: () => number = () => Date.now(),
  ) {
    if (!(Number.isSafeInteger(max) && max >= 1)) {
      throw new RangeError(`a pending list holds at least one end, not ${max}`);
    }
    this.#max = max;
    this.#timer = timer;
    this.#now = now;
  }

  get size(): number {
    return this.#ends.length;
  }

  add(end: PendingRunEnd): void {
    this.#ends.push({ end, since: this.#now() });
    while (this.#ends.length > this.#max) {
      const oldest = this.#ends.shift();
      if (oldest !== undefined) dropEnd(oldest.end, 'full');
    }
    this.#sync();
  }

  /**
   * For the server's shutdown, before it closes the database: the retry timer is cleared and none
   * is set again; `writeAll` then tries nothing. The ends left are not written: their runs are
   * closed by the repair at the next start, once their leases have run out. Never throws.
   */
  stop(): void {
    this.#stopped = true;
    this.#sync();
  }

  /**
   * Tries the ends in order, oldest first, and stops at the first one still waiting: the lock is
   * the database's, so the ones after it would wait as well, each for its lock wait. `written`: the
   * ends written; `waiting`: the ends left on the list, in order (the one that waited first). An
   * end given up on another error is reported by its recorder, taken off, and counted in neither.
   * Never throws.
   */
  writeAll(): { readonly written: number; readonly waiting: number } {
    if (this.#stopped) return { written: 0, waiting: this.#ends.length };
    // An end that has waited PENDING_ENDS_MAX_AGE_MS is given up first, unattempted.
    const now = this.#now();
    const ends = this.#ends.filter((e) => {
      const old = now - e.since >= PENDING_ENDS_MAX_AGE_MS;
      if (old) dropEnd(e.end, 'too_old');
      return !old;
    });
    this.#ends = [];
    let written = 0;
    let at = 0;
    for (; at < ends.length; at++) {
      let state: 'written' | 'waiting' | 'given_up';
      try {
        state = (ends[at] as { readonly end: PendingRunEnd }).end.attempt();
      } catch {
        state = 'given_up';
      }
      if (state === 'waiting') break;
      if (state === 'written') written += 1;
    }
    this.#ends = [...ends.slice(at), ...this.#ends];
    this.#sync();
    return { written, waiting: this.#ends.length };
  }

  /** One retry set while the list holds any end (and is not stopped), none otherwise. */
  #sync(): void {
    if (this.#ends.length > 0 && !this.#stopped && this.#retry === null) {
      try {
        const handle = this.#timer.set(() => {
          this.#retry = null;
          this.writeAll();
        }, PENDING_ENDS_RETRY_MS);
        this.#retry = { handle };
      } catch {
        // No timer: the run-records job still writes the list.
      }
    } else if ((this.#ends.length === 0 || this.#stopped) && this.#retry !== null) {
      const { handle } = this.#retry;
      this.#retry = null;
      try {
        this.#timer.clear(handle);
      } catch {
        // A timer that cannot be cleared finds the list empty, and does nothing.
      }
    }
  }
}

/** Gives an end up from a list. A drop never throws; nothing of it may reach the caller. */
function dropEnd(end: PendingRunEnd, reason: 'full' | 'too_old'): void {
  try {
    end.drop(reason);
  } catch {
    // See above.
  }
}

/** The process's pending list: the default of every recorder and of the run-records job. */
export const PENDING_RUN_ENDS = new PendingRunEnds();

export interface RecorderOptions {
  readonly store: RunStore;
  readonly profileId: number;
  /**
   * The keys of the endpoints the run calls, required so that no caller stores a key by forgetting
   * it. Every string stored is scrubbed of them: the harness scrubs failures and tool results
   * already; this also catches a reply or a tool call's arguments that echo a key. Write `[]` only
   * for a run whose endpoints have no key (a keyless local server); a null entry, or an empty key,
   * is skipped, so an endpoint's `key` can be passed as it is. A key shorter than
   * RECORDER_MIN_SECRET_LENGTH is refused (RangeError): a caller's error.
   */
  readonly secrets: readonly (EndpointKey | null)[];
  /** Default PAYLOAD_LIMIT_BYTES. */
  readonly payloadLimitBytes?: number;
  /** Where an end the store was too busy for waits; default PENDING_RUN_ENDS. */
  readonly pendingEnds?: PendingRunEnds;
  /**
   * Told when the recorder stops writing steps, and when it gives the run's end up (at most twice
   * a run); must not throw (a throw is ignored).
   */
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

/** A store error's code (`SQLITE_BUSY`, `SQLITE_FULL`), through its causes; else its name. */
function codeOf(error: unknown): string {
  for (let e: unknown = error; e instanceof Error; e = e.cause) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && code !== '') return code.slice(0, 64);
  }
  return error instanceof Error && error.name !== '' ? error.name.slice(0, 64) : 'unknown';
}

export class RunRecorder {
  readonly #store: RunStore;
  readonly #profileId: number;
  readonly #keys: readonly EndpointKey[];
  readonly #limit: number;
  readonly #pending: PendingRunEnds;
  readonly #onStoreError: ((failure: RecorderFailure) => void) | undefined;
  #started: RunStartedEvent | null = null;
  readonly #calls: ModelCallEvent[] = [];
  readonly #hits: BudgetKind[] = [];
  #queue: Pending[] = [];
  #endRetries = 0;
  #runId: number | null = null;
  #failure: RecorderFailure | null = null;
  /** `run_ended` was seen: nothing after it is taken. */
  #ended = false;
  /** The end was written, or given up: nothing more is written. */
  #done = false;
  #stepsSeen = 0;
  #stepsStored = 0;
  /** Steps are no longer queued: why (the first store error's code). */
  #stepsOff: string | null = null;
  /** The steps stopped for a full queue, and no write has failed since. */
  #overflowed = false;
  /** The last busy answer the store gave. */
  #lastBusy: unknown = null;

  constructor(options: RecorderOptions) {
    this.#store = options.store;
    this.#profileId = options.profileId;
    const keys = options.secrets.filter((k): k is EndpointKey => k !== null);
    for (const key of keys) {
      // Only the length is read.
      const length = key.reveal().length;
      if (length > 0 && length < RECORDER_MIN_SECRET_LENGTH) {
        // The key's length is not said: it is a fact about the secret.
        throw new RangeError(
          `a secret to scrub is at least ${RECORDER_MIN_SECRET_LENGTH} characters: a shorter one would blank ordinary words`,
        );
      }
    }
    this.#keys = keys;
    this.#limit = options.payloadLimitBytes ?? PAYLOAD_LIMIT_BYTES;
    boundPayload(null, this.#limit);
    this.#pending = options.pendingEnds ?? PENDING_RUN_ENDS;
    this.#onStoreError = options.onStoreError;
  }

  /** The run's id once its row is written; null before, or while that write has not succeeded. */
  get runId(): number | null {
    return this.#runId;
  }

  /** The first failure the recorder reported; null while all is well. */
  get failure(): RecorderFailure | null {
    return this.#failure;
  }

  /** The harness's `onEvent`. Never throws. */
  readonly onEvent = (event: RunEvent): void => {
    if (this.#ended) return;
    try {
      this.#take(event);
    } catch (error) {
      // An event the recorder could not turn into a write: no further step is queued, and what
      // waits (the steps before it) is still written; the end still.
      this.#stopSteps(event.type === 'run_started' ? 'insert_run' : 'insert_step', error, false);
    }
    // Once the steps have stopped, what waits is still written with every later event: the lock
    // may free long before the run ends.
    if (this.#ended) this.#flushEnd();
    else this.#flush();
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
        this.#stepsSeen += 1;
        const started = this.#startedEvent();
        if (event.type === 'model_call') this.#calls.push(event);
        if (this.#stepsOff !== null) return;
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
   * While the run goes on: writes what waits, in order, until it is all written or a write does not
   * get the lock; then holds the queue to its bounds.
   */
  #flush(): void {
    while (this.#queue.length > 0) {
      const next = this.#queue[0] as Pending;
      if (next.operation === 'end_run') return;
      try {
        this.#write(next);
      } catch (error) {
        if (error instanceof RunStoreBusyError) {
          this.#lastBusy = error;
          break;
        }
        this.#stopSteps(next.operation, error, true);
        return;
      }
      this.#queue.shift();
    }
    const steps = this.#queue.filter((p) => p.operation === 'insert_step');
    const bytes = steps.reduce((sum, p) => sum + (p.operation === 'insert_step' ? p.bytes : 0), 0);
    if (steps.length > RECORDER_QUEUE_MAX_STEPS || bytes > RECORDER_QUEUE_MAX_BYTES) {
      // The newest step broke the bound: it is not kept, and no later step is queued.
      if (this.#queue.at(-1)?.operation === 'insert_step') this.#queue.pop();
      const what =
        steps.length > RECORDER_QUEUE_MAX_STEPS
          ? `more than ${RECORDER_QUEUE_MAX_STEPS} steps`
          : 'more than 8 MiB of step payloads';
      const error = new RunStoreBusyError(
        `RunRecorder: ${what} waited for the store's lock`,
        this.#lastBusy === null ? undefined : { cause: this.#lastBusy },
      );
      this.#stopSteps('insert_step', error, false, true);
    }
  }

  /**
   * At the run's end: writes what waits, in order, the end last. A busy write is tried again on a
   * timer (`#retryEnd`), then handed to the pending list; a step or run row that fails otherwise
   * stops the steps and the end goes on; an end that fails otherwise is given up.
   */
  #flushEnd(): void {
    while (!this.#done && this.#queue.length > 0) {
      const next = this.#queue[0] as Pending;
      try {
        if (next.operation === 'end_run') this.#writeEnd(next.event);
        else this.#write(next);
      } catch (error) {
        if (error instanceof RunStoreBusyError) {
          this.#lastBusy = error;
          if (this.#endRetries < RECORDER_END_RETRIES) this.#retryEnd();
          else this.#handOff();
          return;
        }
        if (next.operation === 'end_run') {
          this.#giveUpEnd(error);
          return;
        }
        // Drops what waits but the end, this write included: the loop goes on to the end.
        this.#stopSteps(next.operation, error, true);
        continue;
      }
      this.#queue.shift();
      if (next.operation === 'end_run') this.#done = true;
    }
  }

  /** Tries what waits at the run's end again in RECORDER_END_RETRY_MS, on a timer that never holds the process open. */
  #retryEnd(): void {
    this.#endRetries += 1;
    const timer = setTimeout(() => this.#flushEnd(), RECORDER_END_RETRY_MS);
    (timer as { unref?: () => void }).unref?.();
  }

  /** The end is still busy after its retries: the steps that waited are given up, the end waits on the list. */
  #handOff(): void {
    if (this.#queue.some((p) => p.operation === 'insert_step')) {
      this.#stopSteps('insert_step', this.#lastBusy, true);
    } else {
      this.#queue = this.#queue.filter((p) => p.operation === 'end_run');
    }
    const end = this.#queue[0];
    if (end?.operation !== 'end_run') return;
    this.#pending.add({
      attempt: () => {
        if (this.#done) return 'given_up';
        try {
          this.#writeEnd(end.event);
        } catch (error) {
          if (error instanceof RunStoreBusyError) {
            this.#lastBusy = error;
            return 'waiting';
          }
          this.#giveUpEnd(error);
          return 'given_up';
        }
        this.#queue = [];
        this.#done = true;
        return 'written';
      },
      drop: (reason = 'full') => {
        if (this.#done) return;
        const why =
          reason === 'too_old'
            ? `for ${PENDING_ENDS_MAX_AGE_MS / 60_000} minutes`
            : `past ${RECORDER_PENDING_ENDS_MAX} others`;
        const error = new RunStoreBusyError(
          `RunRecorder: the run's end waited for the store's lock ${why}, and was dropped`,
          this.#lastBusy === null ? undefined : { cause: this.#lastBusy },
        );
        this.#giveUpEnd(error);
      },
    });
  }

  #write(pending: Exclude<Pending, { operation: 'end_run' }>): void {
    if (pending.operation === 'insert_run') {
      this.#runId = this.#store.insertRun(pending.run);
      return;
    }
    const runId = this.#runId;
    if (runId === null) throw new Error('RunRecorder: a step came before the run started');
    this.#store.insertStep(runId, pending.step, pending.progress);
    this.#stepsStored += 1;
  }

  /** The run's end: its row first if it was never written, then the end with the real totals. */
  #writeEnd(event: RunEndedEvent): void {
    const started = this.#startedEvent();
    if (this.#runId === null) this.#runId = this.#store.insertRun(this.#newRun(started));
    this.#store.endRun(this.#runId, this.#end(started, event, this.#runId));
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
    return { ...run, ...this.#progressBefore() };
  }

  /**
   * The step an event ends, scrubbed and bounded. A model call's payload (its request and attempts,
   * as `foldRun` makes it; a tool step's holds strings only) is checked for depth first, by a loop:
   * one nested deeper than PAYLOAD_MAX_DEPTH is folded without it and stored as its marker, so
   * nothing recursive (the step schema, the scrub, JSON.stringify) ever reads it.
   */
  #step(started: RunStartedEvent, event: ModelCallEvent | ToolCallEvent): NewStep {
    const source =
      event.type === 'model_call' ? { request: event.request, attempts: event.attempts } : null;
    const deep = source !== null && !payloadDepthWithin(source, PAYLOAD_MAX_DEPTH);
    const folding: RunEvent =
      deep && event.type === 'model_call' ? { ...event, request: null, attempts: [] } : event;
    const [folded] = foldRun([started, folding], this.#ids(1)).steps;
    if (folded === undefined) throw new Error('RunRecorder: the event folded into no step');
    const { id: _id, runId: _run, profileId: _profile, ...step } = folded;
    const clean = scrubStep(step, this.#keys);
    const payload = deep
      ? deepPayload(source, this.#keys, this.#limit)
      : boundPayload(clean.payload as JsonValue | null, this.#limit);
    return { ...clean, payload: payload as NewStep['payload'] };
  }

  /** The totals of a run no step of which has ended: unknown (cost `none`, usage null). */
  #progressBefore(): RunProgress {
    return { turns: 0, budgetHits: [...this.#hits], cost: { source: 'none' }, ...NULL_USAGE };
  }

  /**
   * The run's totals over the model calls ended so far, summed as the run sums them; unknown (cost
   * `none`, usage null) before the first has ended.
   */
  #progress(started: RunStartedEvent): RunProgress {
    if (this.#calls.length === 0) return this.#progressBefore();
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
    const missing = this.#stepsSeen - this.#stepsStored;
    const notRecorded: StepsNotRecorded | null =
      missing > 0 ? { count: missing, error: this.#stepsOff ?? codeOf(this.#lastBusy) } : null;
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
      ...(notRecorded === null ? {} : { stepsNotRecorded: notRecorded }),
    };
  }

  /**
   * No more steps are queued: reported once, with the first error's code kept for the run row.
   * `drop`: what waits is dropped too, but the end (the failure was a write's own, so nothing after
   * it may be written; a run row not written is inserted with the end).
   */
  #stopSteps(operation: RecorderOperation, error: unknown, drop: boolean, overflow = false): void {
    if (drop) this.#queue = this.#queue.filter((p) => p.operation === 'end_run');
    // After the steps stopped for a full queue, the steps that waited are still written: one of
    // them failing with an error that is not a busy lock is reported as it would be without the
    // overflow, and the run row names it.
    const afterOverflow = this.#overflowed && drop && !(error instanceof RunStoreBusyError);
    if (this.#stepsOff !== null && !afterOverflow) return;
    this.#overflowed = overflow;
    this.#stepsOff = codeOf(error);
    this.#report({ operation, runId: this.#runId, error });
  }

  /** The end cannot be written: reported, and the store lets the run go (the repair closes it). */
  #giveUpEnd(error: unknown): void {
    this.#done = true;
    this.#queue = [];
    if (this.#runId !== null) {
      try {
        this.#store.release(this.#runId);
      } catch {
        // The store is failing; the run is closed later all the same (store.ts).
      }
    }
    this.#report({ operation: 'end_run', runId: this.#runId, error });
  }

  #report(failure: RecorderFailure): void {
    if (this.#failure === null) this.#failure = failure;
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
