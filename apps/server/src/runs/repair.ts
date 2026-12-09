// Closes harness runs a dead process left `running` (S§4.4 `run`), as the scheduler ends a dead
// process's `job_run` (scheduler.ts `#recoverAtBoot`): `failed`, with a reason that says so, keeping
// what the run had written (its steps and their totals). Run by the run-records job (job.ts) at
// every boot and on its cadence.
//
// A running run is abandoned when no store of this process holds it open and either
// - its detail names this process: this process stopped writing it (a recorder whose store failed
//   releases the run, recorder.ts), so nothing will end it; or
// - it names another process (or none, a row from before 0011) whose heartbeat is older than the
//   lease, or missing: that process is gone, or has not stamped for RUN_LEASE_MS.
// A run another process holds with a fresh heartbeat is left to it; the caller may look again once
// its lease has run out.
import { type Database, schema } from '@agentic-dasher/db';
import { eq, sql } from 'drizzle-orm';
import { immediate } from '../scheduler/store.ts';
import { iso, ms } from '../scheduler/time.ts';
import { RUN_LEASE_MS, type RunsProcess, THIS_PROCESS } from './process.ts';
import type { RunDetail } from './store.ts';

const { run, runStep } = schema;

/** The reason a closed run carries. */
export const INTERRUPTED = 'interrupted: the process recording it stopped before the run ended';

export interface RepairOptions {
  readonly db: Database;
  readonly now: () => number;
  readonly process?: RunsProcess;
  readonly leaseMs?: number;
}

export interface RepairResult {
  /** The runs closed `failed`, by id. */
  readonly closed: readonly number[];
  /** Runs another live process may still hold, with the instant their lease runs out. */
  readonly held: readonly { readonly id: number; readonly leaseEndsAt: number }[];
}

/** Closes every abandoned run in one transaction. */
export function closeAbandonedRuns(options: RepairOptions): RepairResult {
  const { db } = options;
  const process = options.process ?? THIS_PROCESS;
  const leaseMs = options.leaseMs ?? RUN_LEASE_MS;
  const open = process.openOn(db);
  const closed: number[] = [];
  const held: { id: number; leaseEndsAt: number }[] = [];
  immediate(db, () => {
    const nowMs = options.now();
    const running = db.orm.select().from(run).where(eq(run.status, 'running')).all();
    for (const row of running) {
      if (open.has(row.id)) continue;
      const detail = (row.detail ?? {}) as RunDetail;
      if (detail.instance !== process.id) {
        const beat = typeof detail.heartbeatAt === 'string' ? ms(detail.heartbeatAt) : Number.NaN;
        const leaseEndsAt = beat + leaseMs;
        if (leaseEndsAt > nowMs) {
          held.push({ id: row.id, leaseEndsAt });
          continue;
        }
      }
      // It ends no earlier than it started or than its last step ended.
      const last = db.orm
        .select({ endedAt: sql<string | null>`max(${runStep.endedAt})` })
        .from(runStep)
        .where(eq(runStep.runId, row.id))
        .get();
      const endedMs = Math.max(nowMs, ms(row.startedAt), last?.endedAt ? ms(last.endedAt) : 0);
      const reason: RunDetail = { error: INTERRUPTED };
      db.orm
        .update(run)
        .set({ status: 'failed', endedAt: iso(endedMs), detail: { ...reason } })
        .where(eq(run.id, row.id))
        .run();
      closed.push(row.id);
    }
  });
  return { closed, held };
}
