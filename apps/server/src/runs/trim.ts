// The 14-day payload trim (S§4.4 `run`, `run_step`: "Full payloads kept 14 days, then trimmed to
// usage"). A step's payload (the request and the replies, or the tool's arguments and result) is set
// to null; every other column stays: usage, cost, names, times, the refusal, the run's totals.
//
// The instant: a step's payload is due once 14 days (PAYLOAD_RETENTION_MS) have passed since the
// step ended, at that millisecond: due when `ended_at <= now - 14 days`, so a step that ended at
// 10:00:00.000 is kept at 10:00:00.000 minus 1 ms fourteen days later and trimmed from 10:00:00.000.
// A run still `running` is not exempt: retention counts from each step's end, and a live run lasts
// minutes (its deadline), so only a run a dead process left can be running with a step that old.
//
// Bounded batches: each batch is one IMMEDIATE transaction of at most `batchSize` steps (default
// TRIM_BATCH_SIZE), and the job yields to the event loop between batches, so neither the write lock
// nor the process is held for long. A batch commits on its own, so the trim is idempotent and a
// restart in the middle loses nothing: the next run starts where this one stopped. A batch waits
// at most RUN_LOCK_WAIT_MS for the lock (tx.ts); one that does not get it ends this pass (`busy`),
// and the next pass carries on.

import { RunStoreBusyError } from '@agentic-dasher/agent';
import { type Database, schema } from '@agentic-dasher/db';
import { sql } from 'drizzle-orm';
import { iso } from '../scheduler/time.ts';
import { briefly } from './tx.ts';

const { runStep } = schema;

/** 14 days, the retention of S§4.4. */
export const PAYLOAD_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
/**
 * Steps trimmed per transaction. A payload is at most PAYLOAD_LIMIT_BYTES (1 MiB), so a batch frees
 * at most about 100 MiB of overflow pages; at typical payloads (tens of KB) it is a few MiB.
 */
export const TRIM_BATCH_SIZE = 100;

export interface TrimProgress {
  /** Steps whose payload was set to null. */
  readonly trimmedSteps: number;
  readonly batches: number;
  /** Steps that ended at or before this instant were due. */
  readonly cutoff: string;
  /** A batch did not get the lock in time and the pass stopped there. */
  readonly busy: boolean;
}

export interface TrimOptions {
  readonly db: Database;
  readonly now: () => number;
  readonly signal?: AbortSignal;
  readonly batchSize?: number;
  /** Between two batches; yields to the event loop by default. Rejects to stop the trim. */
  readonly between?: (signal: AbortSignal) => Promise<void>;
  /** After each batch, with the totals so far. */
  readonly onBatch?: (progress: TrimProgress) => void;
}

const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Trims every due payload, batch by batch; resolves with what it did. */
export async function trimPayloads(options: TrimOptions): Promise<TrimProgress> {
  const { db } = options;
  const batchSize = options.batchSize ?? TRIM_BATCH_SIZE;
  if (!(Number.isSafeInteger(batchSize) && batchSize > 0)) {
    throw new RangeError(`batchSize must be a positive integer, got ${batchSize}`);
  }
  const signal = options.signal ?? new AbortController().signal;
  const between = options.between ?? yieldToLoop;
  // One cutoff for the whole run, so a long trim does not chase the clock.
  const cutoff = iso(options.now() - PAYLOAD_RETENTION_MS);
  let trimmedSteps = 0;
  let batches = 0;
  for (;;) {
    signal.throwIfAborted();
    let changed: number;
    try {
      changed = briefly(db, () => {
        // started_at <= ended_at, so the first bound only lets the retention index
        // (run_step_payload_retention_idx: started_at, where the payload is not null) narrow the scan.
        const result = db.orm.run(sql`
          update ${runStep} set payload_json = null where id in (
            select id from ${runStep}
            where payload_json is not null and started_at <= ${cutoff} and ended_at <= ${cutoff}
            order by started_at, id
            limit ${batchSize}
          )`);
        return result.changes;
      });
    } catch (error) {
      if (error instanceof RunStoreBusyError) return { trimmedSteps, batches, cutoff, busy: true };
      throw error;
    }
    if (changed === 0) break;
    trimmedSteps += changed;
    batches += 1;
    options.onBatch?.({ trimmedSteps, batches, cutoff, busy: false });
    if (changed < batchSize) break;
    await between(signal);
  }
  return { trimmedSteps, batches, cutoff, busy: false };
}
