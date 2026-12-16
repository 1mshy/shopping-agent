// Which harness runs this process is recording (S§4.4 `run.detail_json`, migration 0011), so the
// run-records job can tell a run a live process holds from one a dead process left `running`: the
// rule the scheduler applies to `job_run` (scheduler.ts), an instance id and a heartbeat.
import { randomUUID } from 'node:crypto';
import type { Database } from '@agentic-dasher/db';
import { sql } from 'drizzle-orm';

/** How often a store stamps the heartbeat of the runs it has open. */
export const RUN_HEARTBEAT_MS = 5_000;
/**
 * A run whose heartbeat is this old is abandoned. Long enough that a process whose event loop
 * stalled, or a machine that slept for a while, keeps its runs (and a run closed all the same is
 * taken back by its own process on its next write, store.ts).
 */
export const RUN_LEASE_MS = 60_000;

/**
 * The reason a run closed by the repair for its lease carries in its detail (repair.ts): what is
 * known, that no heartbeat came for a lease. Whether the process stopped, stalled or slept is not
 * known (a live one takes the run back on its next write, store.ts).
 */
export const INTERRUPTED =
  "interrupted: the run's lease ran out before it ended (no heartbeat from the process recording it for a whole lease)";

/** The reason a run its own recorder gave up after a store error carries (repair.ts). */
export const RELEASED =
  'interrupted: the process recording it gave its end up after a store error, before the run ended';

const keys = new WeakMap<Database, string>();

/**
 * The database a connection is on: its main file's path (`PRAGMA database_list`), so two
 * connections to one file agree; for an in-memory or temporary database, which has no path, a
 * token unique to that connection.
 */
export function databaseKey(db: Database): string {
  let key = keys.get(db);
  if (key === undefined) {
    const row = db.orm.get<{ file: string | null }>(
      sql`select file from pragma_database_list where name = 'main'`,
    );
    const file = row?.file ?? '';
    key = file === '' ? `connection:${randomUUID()}` : `file:${file}`;
    keys.set(db, key);
  }
  return key;
}

/** A run of a database: the database's key and the run's id. */
export function runKey(db: Database, runId: number): string {
  return `${databaseKey(db)}#${runId}`;
}

/**
 * One process: its instance id, the runs its stores hold open, and the runs its recorders gave up
 * after a store failure (`release`), each as a `runKey` (database file and run id), whatever
 * connection a store or the job uses.
 */
export class RunsProcess {
  readonly id: string;
  /** Runs a store of this process is recording. */
  readonly open = new Set<string>();
  /** Runs a recorder of this process released after a store failure: nothing will end them. */
  readonly released = new Set<string>();

  constructor(id: string = randomUUID()) {
    this.id = id;
  }
}

/** This process. Tests make others to stand for other processes. */
export const THIS_PROCESS = new RunsProcess();
