// Review round 2 of the run records: a COMMIT that fails leaves the connection outside any
// transaction; open runs are tracked by database file and run id, and only after a reopen has
// committed; a released run is forgotten once the repair has dealt with it; the job's repair and
// trim wait at most 250 ms for the lock.
import type { Database } from '@agentic-dasher/db';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  briefly,
  closeAbandonedRuns,
  RunsProcess,
  runRecordsJob,
  type SqliteRunStore,
  trimPayloads,
} from '../../src/runs/index.ts';
import type { JobContext } from '../../src/scheduler/index.ts';
import { FakeClock, FakeTimers } from '../scheduler/harness.ts';
import {
  iso,
  store as makeStore,
  runRows,
  startedRun,
  T0,
  tempDatabase,
  toolStep,
  ZERO_PROGRESS,
} from './harness.ts';

const temps: ReturnType<typeof tempDatabase>[] = [];
const stores: SqliteRunStore[] = [];
let clock: FakeClock;
let timers: FakeTimers;

beforeEach(() => {
  clock = new FakeClock(iso(T0));
  timers = new FakeTimers(clock);
});
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const t of temps.splice(0)) t.cleanup();
});

function temp() {
  const t = tempDatabase();
  temps.push(t);
  return t;
}

function storeOf(db: Database, process: RunsProcess): SqliteRunStore {
  const s = makeStore(db, process, { now: clock.now, timers });
  stores.push(s);
  return s;
}

/** A write whose COMMIT fails: a deferred foreign key broken inside the transaction. */
function failingCommit(db: Database, runId: number): unknown {
  try {
    briefly(db, () => {
      db.exec('PRAGMA defer_foreign_keys = ON');
      db.orm.run(sql`update run set profile_id = 999 where id = ${runId}`);
    });
  } catch (error) {
    return error;
  }
  return null;
}

describe('a COMMIT that fails', () => {
  it('leaves the connection outside any transaction: the next writes, here and elsewhere, succeed', () => {
    const t = temp();
    const s = storeOf(t.db, new RunsProcess('x'));
    const id = s.insertRun(startedRun(T0));
    expect(String(failingCommit(t.db, id))).toMatch(/FOREIGN KEY constraint failed/);
    expect(runRows(t.db)[0]?.profileId).toBe(1);
    // The same connection writes again, through the store and through the helper.
    s.insertStep(id, toolStep(0), ZERO_PROGRESS);
    briefly(t.db, () => t.db.orm.run(sql`update profile set id = id where id = 1`));
    // Another connection gets the write lock at once.
    const other = t.open();
    other.exec('PRAGMA busy_timeout = 100');
    other.exec('BEGIN IMMEDIATE');
    other.exec('ROLLBACK');
  });

  it('reports the original error when the rollback fails too', () => {
    const t = temp();
    const s = storeOf(t.db, new RunsProcess('x'));
    const id = s.insertRun(startedRun(T0));
    const brokenRollback: Database = {
      ...t.db,
      orm: t.db.orm,
      exec: (text) => {
        if (text === 'ROLLBACK') throw new Error('the rollback failed too');
        t.db.exec(text);
      },
    };
    let error: unknown = null;
    try {
      briefly(brokenRollback, () => {
        t.db.exec('PRAGMA defer_foreign_keys = ON');
        t.db.orm.run(sql`update run set profile_id = 999 where id = ${id}`);
      });
    } catch (e) {
      error = e;
    }
    expect(String(error)).toMatch(/FOREIGN KEY constraint failed/);
    t.db.exec('ROLLBACK');
  });
});

describe('which runs a process holds', () => {
  it('only after a reopen has committed: a reopen that rolls back tracks nothing', () => {
    const t = temp();
    const p = new RunsProcess('p');
    const s = storeOf(t.db, p);
    const id = s.insertRun(startedRun(T0));
    s.insertStep(id, toolStep(0), ZERO_PROGRESS);
    s.close();
    expect(timers.size).toBe(0);
    closeAbandonedRuns({ db: t.db, now: () => T0 + 600_000, process: new RunsProcess('q') });
    expect(runRows(t.db)[0]?.status).toBe('failed');
    // Its own process writes a step that fails (index 0 again) after the reopen.
    expect(() => s.insertStep(id, toolStep(0), ZERO_PROGRESS)).toThrow(/insert into "run_step"/);
    expect(runRows(t.db)[0]?.status).toBe('failed');
    expect(p.open.size).toBe(0);
    expect(timers.size).toBe(0);
  });

  it('forgets a released run once the repair has closed it, or found it no longer running', () => {
    const t = temp();
    const p = new RunsProcess('p');
    const s = storeOf(t.db, p);
    const live = s.insertRun(startedRun(T0));
    const done = s.insertRun(startedRun(T0));
    s.endRun(done, { ...ZERO_PROGRESS, status: 'completed', endedAt: iso(T0) });
    s.release(live);
    s.release(done);
    expect(p.released.size).toBe(2);
    expect(closeAbandonedRuns({ db: t.db, now: () => T0, process: p }).closed).toEqual([live]);
    expect(p.released.size).toBe(0);
  });

  it('by database file: a run open on one file does not hide a dead run of the same id on another', () => {
    const a = temp();
    const b = temp();
    const p = new RunsProcess('shared');
    const sa = storeOf(a.db, p);
    const sb = storeOf(b.db, p);
    const ida = sa.insertRun(startedRun(T0));
    const idb = sb.insertRun(startedRun(T0));
    expect(ida).toBe(idb);
    sb.close();
    // a's run is still held: the repair on a, long after its lease, leaves it.
    expect(closeAbandonedRuns({ db: a.db, now: () => T0 + 600_000, process: p }).closed).toEqual(
      [],
    );
    // b's run is not: the repair on b closes it.
    expect(closeAbandonedRuns({ db: b.db, now: () => T0 + 600_000, process: p }).closed).toEqual([
      idb,
    ]);
  });

  it('two connections to one file agree on what a process holds', () => {
    const t = temp();
    const p = new RunsProcess('p');
    const id = storeOf(t.db, p).insertRun(startedRun(T0));
    const other = t.open();
    expect(closeAbandonedRuns({ db: other, now: () => T0 + 600_000, process: p })).toEqual({
      closed: [],
      held: [],
    });
    expect(runRows(t.db).map((r) => [r.id, r.status])).toEqual([[id, 'running']]);
  });
});

describe('the job under a lock another connection holds', () => {
  it('waits at most 250 ms per part, records what it could not do, and completes', async () => {
    const t = temp();
    const locker = t.open();
    locker.exec('BEGIN IMMEDIATE');
    let partial: unknown = null;
    const context: JobContext = {
      signal: new AbortController().signal,
      runId: 1,
      reason: 'caller',
      coalescedSlots: 0,
      startedAt: iso(Date.now()),
      report: (p) => {
        partial = p;
      },
    };
    const job = runRecordsJob({ db: t.db, now: Date.now, process: new RunsProcess('job') });
    const start = performance.now();
    const detail = await job.handler(context);
    const took = performance.now() - start;
    locker.exec('ROLLBACK');
    expect(detail).toMatchObject({ closedRuns: 0, trimmedSteps: 0, busy: ['repair', 'trim'] });
    expect(partial).toMatchObject({ busy: ['repair', 'trim'] });
    expect(took).toBeLessThan(2000);
    // The trim on its own says so too.
    locker.exec('BEGIN IMMEDIATE');
    const trim = await trimPayloads({ db: t.db, now: Date.now });
    locker.exec('ROLLBACK');
    expect(trim).toMatchObject({ trimmedSteps: 0, batches: 0, busy: true });
  }, 20_000);
});
