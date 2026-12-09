// Which harness runs this process is recording (S§4.4 `run.detail_json`, migration 0011), so the
// run-records job can tell a run a live process holds from one a dead process left `running`: the
// same rule the scheduler applies to `job_run` (scheduler.ts), an instance id and a heartbeat.
import { randomUUID } from 'node:crypto';
import type { Database } from '@agentic-dasher/db';

/** How often a store stamps the heartbeat of the runs it has open. */
export const RUN_HEARTBEAT_MS = 5_000;
/** A run whose heartbeat is this old, and that no live store of this process holds, is abandoned. */
export const RUN_LEASE_MS = 20_000;

/** One process's open runs, per database. */
export class RunsProcess {
  readonly id: string;
  readonly #open = new WeakMap<Database, Set<number>>();

  constructor(id: string = randomUUID()) {
    this.id = id;
  }

  /** The ids of the runs this process's stores hold open on `db`. */
  openOn(db: Database): Set<number> {
    let open = this.#open.get(db);
    if (open === undefined) {
      open = new Set();
      this.#open.set(db, open);
    }
    return open;
  }
}

/** This process. Tests make others to stand for other processes. */
export const THIS_PROCESS = new RunsProcess();
