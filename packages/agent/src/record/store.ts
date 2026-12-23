// Where a run's record goes (S§4.4 `run`, `run_step`; S§5.16): the interface a store implements,
// written to incrementally as the run happens and read back by Diagnostics and by stored-run
// replay. The harness knows nothing of it: a `RunRecorder` (recorder.ts) is its `onEvent`.
//
// The interface is synchronous: the database is SQLite (better-sqlite3 is synchronous), so a write
// happens inside the event that caused it, in event order, and nothing can reorder two steps.
//
// A store holds no Shopify Global Catalog content and knows nothing of the Catalog. Callers must
// not put Catalog-derived content into a run (S§5.3, S§4.4 `search_query_cache`: nothing derived
// from the Catalog is ever persisted); unit P2-6c owns that rule for the runs that touch it.
import type { USAGE_KEYS } from '@agentic-dasher/llm';
import type { RunRecord, RunStatus, RunStep, RunType } from '@agentic-dasher/shared';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type UsageKey = (typeof USAGE_KEYS)[number];

/**
 * A run as it starts: status `running`, no end, no turn, and totals not known yet (cost `none`,
 * usage null: nothing has been counted, which is not zero). The store gives it its id.
 */
export type NewRun = Omit<RunRecord, 'id'>;

/** An ended step. The store gives it its id, and its run's id and profile. */
export type NewStep = DistributiveOmit<RunStep, 'id' | 'runId' | 'profileId'>;

/** A run's totals so far: what the run row holds while the run goes on. */
export type RunProgress = Pick<RunRecord, 'turns' | 'budgetHits' | 'cost' | UsageKey>;

/**
 * Steps of a run that were seen and not stored (S§4.4): how many, and the code of the first store
 * error that stopped them (`SQLITE_BUSY`, `SQLITE_FULL`, or the error's name when it has no code).
 */
export interface StepsNotRecorded {
  readonly count: number;
  readonly error: string;
}

/** How a run ended, with its final totals. */
export interface RunEnd extends RunProgress {
  readonly status: Exclude<RunStatus, 'running'>;
  readonly endedAt: string;
  /** Set when some of the run's steps were not stored: the row says so (recorder.ts). */
  readonly stepsNotRecorded?: StepsNotRecorded;
}

/**
 * A write that did not get the store's lock in time and wrote nothing: the same write can be tried
 * again. The recorder keeps such writes and tries them again later (recorder.ts); any other error
 * is final.
 */
export class RunStoreBusyError extends Error {
  override name = 'RunStoreBusyError';
}

/**
 * Writes one run incrementally. Each method either does all of its write or none of it (the SQLite
 * store runs each in one transaction), and throws when it cannot: RunStoreBusyError when the lock
 * was not free in time, any other error when the write cannot be done. The recorder catches both
 * (recorder.ts), so a store never has to protect the run from itself.
 *
 * What a store holds for a run that is still going when its process dies: the run row as
 * `running`, with the totals of the steps that had ended and been written, and those steps. A step
 * still in flight is lost (a step is written when it ends). The SQLite store's run-records job
 * later closes such a run `failed` once its lease has run out, with a reason that says so, keeping
 * its steps (each with its own usage and cost) and setting the run's totals to unknown (cost
 * `none`, usage null), since a call in flight may have been billed.
 */
export interface RunStore {
  /** Inserts the run row as it starts and returns its id. */
  insertRun(run: NewRun): number;
  /** Inserts one ended step and sets its run's totals so far, together. Refused unless running. */
  insertStep(runId: number, step: NewStep, progress: RunProgress): void;
  /** Ends the run with its final totals. Refused unless it is running. */
  endRun(runId: number, end: RunEnd): void;
  /**
   * The recorder will write nothing more for this run (a write failed). A store that keeps its
   * open runs alive (the SQLite store's heartbeat) lets this one go, so it can be closed later.
   */
  release(runId: number): void;
}

/** A run with its steps in index order, as a store gives it back. */
export interface StoredRun {
  readonly record: RunRecord;
  readonly steps: readonly RunStep[];
  /**
   * Why the run was ended by someone other than the harness (a run a dead process left running,
   * closed `failed`; a chat run its own code stopped before the model had replied); null when the
   * harness ended it, or while it runs.
   */
  readonly endReason: string | null;
  /** Present when the run ended with steps that were not stored: its steps are incomplete. */
  readonly stepsNotRecorded?: StepsNotRecorded;
}

/** A run in a list, without its steps. */
export interface ListedRun {
  readonly record: RunRecord;
  readonly endReason: string | null;
  /** Present when the run ended with steps that were not stored: its steps are incomplete. */
  readonly stepsNotRecorded?: StepsNotRecorded;
}

/** Where a page of runs ends: the last run's start and id. */
export interface RunCursor {
  readonly startedAt: string;
  readonly id: number;
}

/** A page of runs, newest first (by start, then id). */
export interface RunQuery {
  readonly type?: RunType;
  readonly status?: RunStatus;
  /** At most RUN_PAGE_MAX; RUN_PAGE_DEFAULT when absent. */
  readonly limit?: number;
  /** Only runs after this one in the order (older). */
  readonly before?: RunCursor;
}

export interface RunPage {
  readonly runs: readonly ListedRun[];
  /** The cursor for the next page; null when this page is the last. */
  readonly next: RunCursor | null;
}

export const RUN_PAGE_DEFAULT = 50;
export const RUN_PAGE_MAX = 200;

/** Reads runs back: one with its steps, or a page of them newest first. */
export interface RunReader {
  getRun(runId: number): StoredRun | null;
  listRuns(query?: RunQuery): RunPage;
}

/** The page size a query asks for, checked. */
export function pageLimit(query: RunQuery | undefined): number {
  const limit = query?.limit ?? RUN_PAGE_DEFAULT;
  if (!(Number.isSafeInteger(limit) && limit >= 1 && limit <= RUN_PAGE_MAX)) {
    throw new RangeError(`a page holds 1 to ${RUN_PAGE_MAX} runs, not ${limit}`);
  }
  return limit;
}
