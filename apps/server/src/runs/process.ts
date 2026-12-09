// Which harness runs this process is recording (S§4.4 `run.detail_json`, migration 0011), so the
// run-records job can tell a run a live process holds from one a dead process left `running`: the
// rule the scheduler applies to `job_run` (scheduler.ts), an instance id and a heartbeat.
import { randomUUID } from 'node:crypto';

/** How often a store stamps the heartbeat of the runs it has open. */
export const RUN_HEARTBEAT_MS = 5_000;
/**
 * A run whose heartbeat is this old is abandoned. Long enough that a process whose event loop
 * stalled, or a machine that slept for a while, keeps its runs (and a run closed all the same is
 * taken back by its own process on its next write, store.ts).
 */
export const RUN_LEASE_MS = 60_000;

/**
 * One process: its instance id, the runs its stores hold open, and the runs its recorders gave up
 * after a store failure (`release`). One set each for the whole process, whatever connection a
 * store or the job uses: a process records its runs on one database file.
 */
export class RunsProcess {
  readonly id: string;
  /** Runs a store of this process is recording. */
  readonly open = new Set<number>();
  /** Runs a recorder of this process released after a store failure: nothing will end them. */
  readonly released = new Set<number>();

  constructor(id: string = randomUUID()) {
    this.id = id;
  }
}

/** The reason a run closed by the repair carries in its detail (repair.ts). */
export const INTERRUPTED = 'interrupted: the process recording it stopped before the run ended';

/** This process. Tests make others to stand for other processes. */
export const THIS_PROCESS = new RunsProcess();
