// Harness run records in SQLite (S§4.4, S§5.16): the store, the repair of runs a dead process left
// running, the 14-day payload trim and the job that runs both.
export { RUN_RECORDS_JOB_NAME, type RunRecordsDetail, runRecordsJob } from './job.ts';
export {
  databaseKey,
  RUN_HEARTBEAT_MS,
  RUN_LEASE_MS,
  RunsProcess,
  runKey,
  THIS_PROCESS,
} from './process.ts';
export {
  closeAbandonedRuns,
  type HeldRun,
  INTERRUPTED,
  type RepairResult,
  TOTALS_UNKNOWN,
} from './repair.ts';
export {
  createSqliteRunStore,
  endReasonOf,
  type RunDetail,
  SqliteRunStore,
  type SqliteRunStoreOptions,
  toRunRecord,
  toRunStep,
} from './store.ts';
export { PAYLOAD_RETENTION_MS, TRIM_BATCH_SIZE, type TrimProgress, trimPayloads } from './trim.ts';
export { briefly, RUN_LOCK_WAIT_MS } from './tx.ts';
