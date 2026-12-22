// The run itself: one batch at a time, each only if its worst case still fits the cap, each written
// down before the next starts. What was spent before a resume counts against the same cap.
import { SpendGuard } from '../../search/lib/options.ts';
import { type Batch, projectedNanos } from './plan.ts';
import { type BatchRecord, WORST_BATCH_NANOS } from './step.ts';

/** The first batches are the smoke: over twice what spike D projects for them, the run stops. */
export const SMOKE_BATCHES = 3;
export const SMOKE_FACTOR = 2;
/** So many batches with no answer in a row are an outage and not a judgement. */
export const FAILED_IN_A_ROW = 3;

export type Stopped = 'done' | 'limit' | 'cap' | 'over_projection' | 'failing';

/** Whether the first batches cost over twice what was projected (an unknown cost counts at its worst). */
export function overProjection(records: readonly BatchRecord[]): boolean {
  const first = records.slice(0, SMOKE_BATCHES);
  if (first.length < SMOKE_BATCHES) return false;
  const spent = first.reduce((s, r) => s + (r.costNanos ?? WORST_BATCH_NANOS), 0);
  return spent > SMOKE_FACTOR * first.reduce((s, r) => s + projectedNanos(r.rows.length), 0);
}

export async function runBatches(options: {
  readonly todo: readonly Batch[];
  /** The records of earlier invocations of this run, oldest first. */
  readonly before: readonly BatchRecord[];
  /** What endpoint probes cost, this invocation's included; null books `probeReserveNanos`. */
  readonly probes: readonly (number | null)[];
  readonly probeReserveNanos: number;
  readonly capNanos: number;
  readonly limit: number;
  readonly judge: (batch: Batch) => Promise<BatchRecord>;
  readonly write: (record: BatchRecord) => void;
}): Promise<{ readonly stopped: Stopped; readonly spentNanos: number; readonly started: number }> {
  const guard = new SpendGuard(options.capNanos);
  for (const cost of options.probes) guard.book(cost, options.probeReserveNanos);
  for (const r of options.before) guard.book(r.costNanos, WORST_BATCH_NANOS);
  const records = [...options.before];
  let started = 0;
  const end = (stopped: Stopped) => ({ stopped, spentNanos: guard.spentNanos, started });
  for (const batch of options.todo) {
    if (overProjection(records)) return end('over_projection');
    if (started >= options.limit) return end('limit');
    if (!guard.fits(WORST_BATCH_NANOS)) return end('cap');
    started += 1;
    const record = await options.judge(batch);
    guard.book(record.costNanos, WORST_BATCH_NANOS);
    options.write(record);
    records.push(record);
    const last = records.slice(-FAILED_IN_A_ROW);
    if (last.length === FAILED_IN_A_ROW && last.every((r) => r.status === 'failed')) {
      return end('failing');
    }
  }
  return end(overProjection(records) ? 'over_projection' : 'done');
}
