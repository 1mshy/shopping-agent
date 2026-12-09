// The run-records job (S§4.4 `run`, `run_step`) on a real SQLite file, a fake wall clock and the
// Phase 1 scheduler: the 14-day trim to the millisecond, idempotent, in batches, across a restart
// mid-job; and the repair of runs a dead process left running, at boot and once a lease runs out.
import type { Database } from '@agentic-dasher/db';
import { schema } from '@agentic-dasher/db';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  closeAbandonedRuns,
  INTERRUPTED,
  PAYLOAD_RETENTION_MS,
  RUN_LEASE_MS,
  RUN_RECORDS_JOB_NAME,
  RunsProcess,
  runRecordsJob,
  type SqliteRunStore,
  TRIM_BATCH_SIZE,
  trimPayloads,
} from '../../src/runs/index.ts';
import { createScheduler, type Scheduler } from '../../src/scheduler/index.ts';
import { advanceBy, FakeClock, FakeTimers, flush, runsOf } from '../scheduler/harness.ts';
import {
  iso,
  store as makeStore,
  runRows,
  startedRun,
  stepRows,
  T0,
  tempDatabase,
  toolStep,
  ZERO_PROGRESS,
} from './harness.ts';

let temp: ReturnType<typeof tempDatabase>;
let db: Database;
let clock: FakeClock;
let timers: FakeTimers;
let errors: unknown[];
let schedulers: Scheduler[];
let stores: SqliteRunStore[];

beforeEach(() => {
  temp = tempDatabase();
  db = temp.db;
  clock = new FakeClock(iso(T0));
  timers = new FakeTimers(clock);
  errors = [];
  schedulers = [];
  stores = [];
});
afterEach(async () => {
  for (const s of schedulers) {
    const stopping = s.stop();
    await advanceBy(clock, [timers], 10_000);
    await stopping;
  }
  for (const s of stores) s.close();
  temp.cleanup();
  expect(errors).toEqual([]);
});

/** A store of a process (this one unless given), on the fake clock and timers. */
function storeOf(process = new RunsProcess('writer'), on: Database = db): SqliteRunStore {
  const s = makeStore(on, process, { now: clock.now, timers });
  stores.push(s);
  return s;
}

/** A run of `steps` tool steps, each ending `stepMs` after the last, left open. */
function openRun(s: SqliteRunStore, steps: number, startMs = clock.ms, stepMs = 0): number {
  const runId = s.insertRun(startedRun(startMs));
  for (let i = 0; i < steps; i++) {
    const at = startMs + i * stepMs;
    s.insertStep(runId, toolStep(i, at, at + stepMs), ZERO_PROGRESS);
  }
  return runId;
}

function endRun(s: SqliteRunStore, runId: number, endMs: number): void {
  s.endRun(runId, { ...ZERO_PROGRESS, status: 'completed', endedAt: iso(endMs) });
}

const payloads = () => stepRows(db).map((r) => r.payload !== null);

function scheduler(
  on: Database,
  process: RunsProcess,
  extra: Partial<Parameters<typeof runRecordsJob>[0]> = {},
) {
  const s = createScheduler({
    db: on,
    now: clock.now,
    timers,
    probe: async () => true,
    onError: (error) => errors.push(error),
  });
  s.register(runRecordsJob({ db: on, now: clock.now, timers, process, ...extra }));
  schedulers.push(s);
  return s;
}

describe('the 14-day trim', () => {
  it('trims a step at exactly 14 days after its end, to the millisecond, and keeps every other column', async () => {
    const s = storeOf();
    const runId = openRun(s, 2, T0, 1500);
    endRun(s, runId, T0 + 3000);
    const before = stepRows(db);
    // Step 0 ended at T0 + 1500, step 1 at T0 + 3000.
    clock.ms = T0 + 1500 + PAYLOAD_RETENTION_MS - 1;
    expect(await trimPayloads({ db, now: clock.now })).toMatchObject({ trimmedSteps: 0 });
    expect(payloads()).toEqual([true, true]);
    clock.ms += 1;
    expect(await trimPayloads({ db, now: clock.now })).toEqual({
      trimmedSteps: 1,
      batches: 1,
      cutoff: iso(T0 + 1500),
      busy: false,
    });
    expect(payloads()).toEqual([false, true]);
    clock.ms = T0 + 3000 + PAYLOAD_RETENTION_MS;
    expect(await trimPayloads({ db, now: clock.now })).toMatchObject({ trimmedSteps: 1 });
    // Only the payload changed: names, times, refusals, the run row.
    expect(stepRows(db)).toEqual(before.map((r) => ({ ...r, payload: null })));
    expect(runRows(db)[0]).toMatchObject({ status: 'completed', turns: 0 });
  });

  it('does nothing on a second run', async () => {
    const s = storeOf();
    endRun(s, openRun(s, 3), clock.ms);
    clock.ms += PAYLOAD_RETENTION_MS;
    expect(await trimPayloads({ db, now: clock.now })).toMatchObject({ trimmedSteps: 3 });
    expect(await trimPayloads({ db, now: clock.now })).toMatchObject({
      trimmedSteps: 0,
      batches: 0,
    });
  });

  it('trims a large table in bounded batches through the retention index, leaving newer steps', async () => {
    const s = storeOf();
    const old = 2 * TRIM_BATCH_SIZE + 50;
    endRun(s, openRun(s, old, T0, 10), T0 + old * 10);
    const fresh = openRun(s, 5, T0 + 20 * 24 * 3600_000);
    endRun(s, fresh, T0 + 20 * 24 * 3600_000);
    clock.ms = T0 + 15 * 24 * 3600_000;
    const yields: number[] = [];
    let batches = 0;
    const result = await trimPayloads({
      db,
      now: clock.now,
      onBatch: (p) => {
        batches = p.batches;
      },
      between: async () => {
        yields.push(batches);
      },
    });
    expect(result).toMatchObject({ trimmedSteps: old, batches: 3 });
    // A yield after each full batch; the last, partial one ends the trim.
    expect(yields).toEqual([1, 2]);
    expect(payloads().filter((p) => !p)).toHaveLength(old);
    expect(payloads().slice(-5)).toEqual([true, true, true, true, true]);
    const plan = db.orm.all<{ detail: string }>(sql`explain query plan
      select id from run_step where payload_json is not null and started_at <= '2026-01-01T00:00:00.000Z'
        and ended_at <= '2026-01-01T00:00:00.000Z' order by started_at, id limit 100`);
    expect(plan.map((p) => p.detail).join(' ')).toMatch(/run_step_payload_retention_idx/);
  });

  it('finishes after a restart in the middle of the job, trimming each step once', async () => {
    const writer = storeOf();
    const total = 55;
    endRun(writer, openRun(writer, total, T0, 1), T0 + total);
    clock.ms = T0 + PAYLOAD_RETENTION_MS + 60_000;

    // The first process trims two batches of ten, then is stopped while it waits.
    let batchesBeforeHang = 2;
    const first = scheduler(db, new RunsProcess('first'), {
      batchSize: 10,
      between: (signal) =>
        --batchesBeforeHang > 0
          ? Promise.resolve()
          : new Promise((_, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            }),
    });
    first.start();
    await flush();
    expect(payloads().filter((p) => !p)).toHaveLength(20);
    const stopping = first.stop();
    await advanceBy(clock, [timers], 10_000);
    await stopping;
    schedulers.splice(schedulers.indexOf(first), 1);
    const [stopped] = runsOf(db, RUN_RECORDS_JOB_NAME);
    expect(stopped).toMatchObject({
      status: 'failed',
      detail: { partial: { trimmedSteps: 20, batches: 2 } },
    });

    // The next process starts on the same file; its boot run trims the rest.
    const other = temp.open();
    const second = scheduler(other, new RunsProcess('second'), { batchSize: 10 });
    second.start();
    await flush();
    const runs = runsOf(db, RUN_RECORDS_JOB_NAME);
    expect(runs).toHaveLength(2);
    expect(runs[1]).toMatchObject({
      status: 'completed',
      reason: 'boot',
      detail: { trimmedSteps: total - 20, batches: 4, closedRuns: 0 },
    });
    expect(payloads().every((p) => !p)).toBe(true);
  });
});

describe('a run its process left running', () => {
  it('is closed failed with a reason once its heartbeat lapses, keeping its steps and totals', () => {
    const dead = storeOf(new RunsProcess('dead'));
    const runId = openRun(dead, 3, T0, 2000);
    const progress = { ...ZERO_PROGRESS, turns: 2 };
    dead.insertStep(runId, toolStep(3, T0 + 6000, T0 + 7000), progress);
    const beforeSteps = stepRows(db);
    // The dead process's last heartbeat was at its last write (T0 + now of that write).
    const lastBeat = runRows(db)[0]?.detail?.heartbeatAt as string;
    const me = new RunsProcess('boot');

    clock.ms = Date.parse(lastBeat) + RUN_LEASE_MS - 1;
    expect(closeAbandonedRuns({ db, now: clock.now, process: me })).toEqual({
      closed: [],
      held: [
        { id: runId, heartbeatAt: lastBeat, leaseEndsAt: Date.parse(lastBeat) + RUN_LEASE_MS },
      ],
    });
    clock.ms += 1;
    expect(closeAbandonedRuns({ db, now: clock.now, process: me }).closed).toEqual([runId]);
    expect(runRows(db)[0]).toMatchObject({
      status: 'failed',
      endedAt: iso(clock.ms),
      turns: 2,
      detail: { error: INTERRUPTED, instance: 'dead' },
    });
    expect(stepRows(db)).toEqual(beforeSteps);
    expect(dead.getRun(runId)?.endReason).toBe(INTERRUPTED);
    // A step another process tries to write is refused (its own may take the run back: store.ts).
    expect(() => storeOf(me).insertStep(runId, toolStep(4), ZERO_PROGRESS)).toThrow(/not running/);
  });

  it('ends no earlier than its last step', () => {
    const dead = storeOf(new RunsProcess('dead'));
    const runId = dead.insertRun(startedRun(T0));
    // A step that ended later than the repair's clock (a clock that stepped back).
    dead.insertStep(runId, toolStep(0, T0, T0 + 90_000), ZERO_PROGRESS);
    db.orm
      .update(schema.run)
      .set({ detail: { instance: 'dead' } })
      .where(eq(schema.run.id, runId))
      .run();
    clock.ms = T0 + 30_000;
    closeAbandonedRuns({ db, now: clock.now, process: new RunsProcess('boot') });
    expect(runRows(db)[0]).toMatchObject({ status: 'failed', endedAt: iso(T0 + 90_000) });
  });

  it("closes this process's run at once once its store let it go, and leaves one it holds", () => {
    const me = new RunsProcess('me');
    const s = storeOf(me);
    const released = openRun(s, 1);
    const held = openRun(s, 1);
    s.release(released);
    const legacy = openRun(s, 0);
    s.release(legacy);
    // A row written before 0011 has no detail at all.
    db.orm.update(schema.run).set({ detail: null }).where(eq(schema.run.id, legacy)).run();
    const result = closeAbandonedRuns({ db, now: clock.now, process: me });
    expect(result).toEqual({ closed: [released, legacy], held: [] });
    expect(runRows(db).map((r) => [r.id, r.status])).toEqual([
      [released, 'failed'],
      [held, 'running'],
      [legacy, 'failed'],
    ]);
  });

  it('is closed by the job at boot, and one whose lease was fresh at boot once the lease runs out', async () => {
    const dead = storeOf(new RunsProcess('dead'));
    const stale = openRun(dead, 1);
    clock.ms += RUN_LEASE_MS + 5_000;
    // The second run was written 5 s before the restart: its heartbeat is still fresh.
    const recent = openRun(dead, 2);
    dead.close();
    clock.ms += 5_000;

    const s = scheduler(temp.open(), new RunsProcess('restarted'));
    s.start();
    await flush();
    expect(runRows(db).map((r) => r.status)).toEqual(['failed', 'running']);
    const [boot] = runsOf(db, RUN_RECORDS_JOB_NAME);
    expect(boot).toMatchObject({ status: 'running', detail: { partial: { closedRuns: 1 } } });
    // The job looks again when the recent run's lease runs out.
    await advanceBy(clock, [timers], RUN_LEASE_MS - 5_000);
    expect(runRows(db).map((r) => [r.id, r.status])).toEqual([
      [stale, 'failed'],
      [recent, 'failed'],
    ]);
    expect(runsOf(db, RUN_RECORDS_JOB_NAME)[0]).toMatchObject({
      status: 'completed',
      detail: { closedRuns: 2, trimmedSteps: 0 },
    });
  });

  it('is left to another process that is alive and stamping its heartbeat', async () => {
    const alive = storeOf(new RunsProcess('alive'));
    const runId = openRun(alive, 1);
    const s = scheduler(temp.open(), new RunsProcess('second'));
    s.start();
    // The live process stamps every 5 s, so the lease never runs out while the job waits.
    await advanceBy(clock, [timers], RUN_LEASE_MS + 1_000);
    expect(runRows(db)[0]).toMatchObject({ id: runId, status: 'running' });
    expect(runsOf(db, RUN_RECORDS_JOB_NAME)[0]).toMatchObject({
      status: 'completed',
      detail: { closedRuns: 0 },
    });
  });
});
