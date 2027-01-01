// Closes harness runs left `running` whose lease has run out (S§4.4 `run`), as the scheduler ends a
// dead process's `job_run` (scheduler.ts `#recoverAtBoot`). Run by the run-records job (job.ts) at
// every boot and on its cadence, after it has written the run ends waiting on the pending list.
//
// The rule. A run that is `running` is abandoned, and closed, when either
// - its own recorder released it after a store failure (`release`, recorder.ts) in this process:
//   nothing will write or end it, so it is closed at once; or
// - its lease has run out, whatever instance it names: its heartbeat is RUN_LEASE_MS old or more,
//   or missing (a row from before 0011). A lease never ends later than now plus RUN_LEASE_MS, so a
//   heartbeat in the future (a clock stepped back) cannot hold a run for ever; and a run whose
//   heartbeat is unchanged since a pass at least a lease ago (`seen`) is abandoned too, which is
//   how such a run is closed.
// A run a store of this process holds open is live, whatever its heartbeat says (this process is
// running the repair). That a run is not in this process's open set is never by itself a reason to
// close it: another connection, or another process, may be recording it.
//
// A closed run is `failed`, ends no earlier than it started or than its last step ended, keeps its
// steps (each with its own usage and cost) and its turns, and has its totals set to unknown: cost
// `none`, null amount and currency, every usage count null, no spend hit. A model call may have been
// in flight, and billed, when the run was cut, so its steps no longer add up to what it cost. Its
// `detail_json` says so, with the reason and the instance it named. The reason says what is known:
// the lease ran out (INTERRUPTED), never that the process stopped, which the repair cannot know;
// that instance may still take the run back on its next write (store.ts). A run its recorder
// released carries RELEASED.
import { type Database, schema } from '@agentic-dasher/db';
import { eq, sql } from 'drizzle-orm';
import { iso, ms } from '../scheduler/time.ts';
import {
  databaseKey,
  INTERRUPTED,
  RELEASED,
  RUN_LEASE_MS,
  type RunsProcess,
  runKey,
  THIS_PROCESS,
} from './process.ts';
import { endpointOf, type RunDetail } from './store.ts';
import { briefly } from './tx.ts';

export { INTERRUPTED, RELEASED };

const { run, runStep } = schema;

/** What `detail_json.totals` says of a closed run. */
export const TOTALS_UNKNOWN =
  'unknown: the run was interrupted, and a model call may have been in flight and billed';

export interface RepairOptions {
  readonly db: Database;
  readonly now: () => number;
  readonly process?: RunsProcess;
  readonly leaseMs?: number;
  /**
   * Heartbeats seen by an earlier pass at least a lease ago, by run id: a run whose heartbeat is
   * still the one seen is abandoned, whatever the heartbeat's instant.
   */
  readonly seen?: ReadonlyMap<number, string | null>;
}

/** A run left to its process for now, with the heartbeat seen and when its lease runs out. */
export interface HeldRun {
  readonly id: number;
  readonly heartbeatAt: string | null;
  readonly leaseEndsAt: number;
}

export interface RepairResult {
  /** The runs closed `failed`, by id. */
  readonly closed: readonly number[];
  /** Runs whose lease has not run out. */
  readonly held: readonly HeldRun[];
}

/**
 * Closes every abandoned run in one transaction, which waits at most RUN_LOCK_WAIT_MS for the
 * lock (tx.ts): a RunStoreBusyError when it did not get it, and nothing was changed. A released run
 * is forgotten once this has closed it, or found it no longer `running`.
 */
export function closeAbandonedRuns(options: RepairOptions): RepairResult {
  const { db } = options;
  const process = options.process ?? THIS_PROCESS;
  const leaseMs = options.leaseMs ?? RUN_LEASE_MS;
  const closed: number[] = [];
  const held: HeldRun[] = [];
  const forget: string[] = [];
  briefly(db, () => {
    const nowMs = options.now();
    const running = db.orm.select().from(run).where(eq(run.status, 'running')).all();
    const runningKeys = new Set(running.map((r) => runKey(db, r.id)));
    const prefix = `${databaseKey(db)}#`;
    for (const key of process.released) {
      if (key.startsWith(prefix) && !runningKeys.has(key)) forget.push(key);
    }
    for (const row of running) {
      const key = runKey(db, row.id);
      const detail = (row.detail ?? {}) as RunDetail;
      const beat = typeof detail.heartbeatAt === 'string' ? detail.heartbeatAt : null;
      if (!process.released.has(key)) {
        if (process.open.has(key)) continue;
        const unchanged = options.seen?.has(row.id) === true && options.seen.get(row.id) === beat;
        const leaseEndsAt = Math.min(
          (beat === null ? Number.NaN : ms(beat)) + leaseMs,
          nowMs + leaseMs,
        );
        if (!unchanged && leaseEndsAt > nowMs) {
          held.push({ id: row.id, heartbeatAt: beat, leaseEndsAt });
          continue;
        }
      }
      const last = db.orm
        .select({ endedAt: sql<string | null>`max(${runStep.endedAt})` })
        .from(runStep)
        .where(eq(runStep.runId, row.id))
        .get();
      const endedMs = Math.max(nowMs, ms(row.startedAt), last?.endedAt ? ms(last.endedAt) : 0);
      const reason: RunDetail = {
        ...endpointOf(detail),
        error: process.released.has(key) ? RELEASED : INTERRUPTED,
        ...(typeof detail.instance === 'string' ? { instance: detail.instance } : {}),
        totals: TOTALS_UNKNOWN,
      };
      db.orm
        .update(run)
        .set({
          status: 'failed',
          endedAt: iso(endedMs),
          costSource: 'none',
          costNanos: null,
          costCurrency: null,
          inputTokens: null,
          cacheReadInputTokens: null,
          cacheWriteInputTokens: null,
          outputTokens: null,
          reasoningOutputTokens: null,
          budgetHits: row.budgetHits.filter((h) => h !== 'spend'),
          detail: { ...reason },
        })
        .where(eq(run.id, row.id))
        .run();
      forget.push(key);
      closed.push(row.id);
    }
  });
  // Only once the transaction has committed.
  for (const key of forget) process.released.delete(key);
  return { closed, held };
}
