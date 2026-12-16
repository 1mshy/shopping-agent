// The run-records job (S§4.4 `run`, `run_step`; S§5.8 scheduler): writes the run ends recorders
// could not write within their retries (the pending list, recorder.ts, which also tries them itself
// every 30 s), then closes the harness
// runs whose lease ran out (repair.ts), then trims the payloads older than 14 days (trim.ts). The
// scheduler runs every cron job once at boot, so a run a crash left behind is closed at the next
// start; a run another process may still hold (its heartbeat is fresh) is looked at again once its
// lease has run out, within the same job run. No model, no network: no DNS gate.
import { PENDING_RUN_ENDS, type PendingRunEnds, RunStoreBusyError } from '@agentic-dasher/agent';
import type { Database } from '@agentic-dasher/db';
import type { JobDefinition } from '../scheduler/index.ts';
import { type Now, nodeTimers, sleepUntil, type Timers } from '../scheduler/time.ts';
import { RUN_LEASE_MS, type RunsProcess } from './process.ts';
import { closeAbandonedRuns } from './repair.ts';
import { type TrimOptions, trimPayloads } from './trim.ts';

export const RUN_RECORDS_JOB_NAME = 'run-records';

export interface RunRecordsJobOptions {
  readonly db: Database;
  readonly now: Now;
  /** For the wait on another process's lease; Node's, unref'd, by default. */
  readonly timers?: Timers;
  readonly process?: RunsProcess;
  readonly leaseMs?: number;
  /** croner syntax, UTC. Hourly at minute 7 by default, so a payload is trimmed within the hour. */
  readonly cron?: string;
  readonly deadlineMs?: number;
  readonly batchSize?: number;
  readonly between?: TrimOptions['between'];
  /** The run ends waiting for this job; the process's list (PENDING_RUN_ENDS) by default. */
  readonly pendingEnds?: PendingRunEnds;
}

/** What the job's `job_run` detail holds (Diagnostics). */
export interface RunRecordsDetail {
  /** Steps whose payload was trimmed by this run. */
  readonly trimmedSteps: number;
  readonly batches: number;
  /** Steps that ended at or before this instant were due. */
  readonly cutoff: string | null;
  /** Runs a dead process left running, closed `failed` by this run. */
  readonly closedRuns: number;
  /**
   * The parts of this pass that did not get the database's lock within RUN_LOCK_WAIT_MS and were
   * left for the next pass: `repair`, `trim`.
   */
  readonly busy: readonly ('repair' | 'trim')[];
  /** Run ends from the pending list written by this pass, first of all. */
  readonly endsWritten: number;
  /**
   * Run ends left on the list for its own retries and the next pass: the pass stops at the first
   * whose store was still busy, since the others wait for the same lock.
   */
  readonly endsWaiting: number;
}

export function runRecordsJob(options: RunRecordsJobOptions): JobDefinition {
  const { db, now, cron = '7 * * * *', deadlineMs = 10 * 60_000 } = options;
  const timers = options.timers ?? nodeTimers;
  const lease = options.leaseMs ?? RUN_LEASE_MS;
  const pendingEnds = options.pendingEnds ?? PENDING_RUN_ENDS;
  const repair = (seen?: ReadonlyMap<number, string | null>) =>
    closeAbandonedRuns({
      db,
      now,
      leaseMs: lease,
      ...(options.process ? { process: options.process } : {}),
      ...(seen ? { seen } : {}),
    });
  return {
    name: RUN_RECORDS_JOB_NAME,
    cron,
    deadlineMs,
    networkGate: false,
    handler: async (context) => {
      let detail: RunRecordsDetail = {
        trimmedSteps: 0,
        batches: 0,
        cutoff: null,
        closedRuns: 0,
        busy: [],
        endsWritten: 0,
        endsWaiting: 0,
      };
      const report = (patch: Partial<RunRecordsDetail>) => {
        detail = { ...detail, ...patch };
        context.report({ ...detail, busy: [...detail.busy] });
      };
      const noteBusy = (part: 'repair' | 'trim') => report({ busy: [...detail.busy, part] });
      /** A repair pass; null when it did not get the lock (noted, and left for the next pass). */
      const tryRepair = (seen?: ReadonlyMap<number, string | null>) => {
        try {
          return repair(seen);
        } catch (error) {
          if (!(error instanceof RunStoreBusyError)) throw error;
          noteBusy('repair');
          return null;
        }
      };
      // The ends waiting first: a run whose end is written now is never closed as interrupted.
      const ends = pendingEnds.writeAll();
      report({ endsWritten: ends.written, endsWaiting: ends.waiting });
      const first = tryRepair();
      if (first !== null) report({ closedRuns: first.closed.length });
      const { busy: trimBusy, ...trim } = await trimPayloads({
        db,
        now,
        signal: context.signal,
        ...(options.batchSize ? { batchSize: options.batchSize } : {}),
        ...(options.between ? { between: options.between } : {}),
        onBatch: ({ busy: _, ...progress }) => report(progress),
      });
      report(trim);
      if (trimBusy) noteBusy('trim');
      // A run whose heartbeat was fresh may belong to a process that has just died (a restart):
      // once the last such lease has run out (at most one lease from the first pass), look again,
      // once. A run whose heartbeat has not moved since is abandoned (a dead process, or one whose
      // heartbeat was in the future); one stamped since is left for the next hourly pass.
      if (first !== null && first.held.length > 0) {
        const until = Math.min(Math.max(...first.held.map((h) => h.leaseEndsAt)), now() + lease);
        await sleepUntil(now, timers, until, lease, context.signal);
        const seen = new Map(first.held.map((h) => [h.id, h.heartbeatAt]));
        const second = tryRepair(seen);
        if (second !== null) report({ closedRuns: detail.closedRuns + second.closed.length });
      }
      return { ...detail, busy: [...detail.busy] };
    },
  };
}
