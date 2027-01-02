// A run-record write against a database another connection has locked: it waits at most 250 ms
// for the lock (the connection's own 5-s busy timeout restored after), fails as busy, and the
// recorder writes it later; the heartbeat skips. Real time: the block is measured.
import { RunStoreBusyError, recordRun, runAgent } from '@agentic-dasher/agent';
import type { Database } from '@agentic-dasher/db';
import { FakeAdapter, fakeReply } from '@agentic-dasher/llm/testing';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RUN_LOCK_WAIT_MS, RunsProcess, type SqliteRunStore } from '../../src/runs/index.ts';
import { briefly } from '../../src/runs/tx.ts';
import {
  agentOptions,
  callEcho,
  endpointFor,
  iso,
  store as makeStore,
  startedRun,
  tempDatabase,
  toolStep,
  ZERO_PROGRESS,
} from './harness.ts';

let temp: ReturnType<typeof tempDatabase>;
let db: Database;
let locker: Database;
let store: SqliteRunStore;
let errors: unknown[];

beforeEach(() => {
  temp = tempDatabase();
  db = temp.db;
  locker = temp.open();
  errors = [];
  store = makeStore(db, new RunsProcess('p'), { onError: (e) => errors.push(e) });
});
afterEach(() => {
  store.close();
  temp.cleanup();
});

const busyTimeout = (on: Database) =>
  (on.orm.get<{ timeout: number }>(sql`pragma busy_timeout`) as { timeout: number }).timeout;

/** How long `fn` held the event loop, and what it threw. */
function timed(fn: () => void): { ms: number; error: unknown } {
  const start = performance.now();
  let error: unknown = null;
  try {
    fn();
  } catch (e) {
    error = e;
  }
  return { ms: performance.now() - start, error };
}

describe('a run-record write under a lock another connection holds', () => {
  it('waits at most 250 ms, fails as busy, and restores the busy timeout', () => {
    expect(RUN_LOCK_WAIT_MS).toBe(250);
    expect(busyTimeout(db)).toBe(5000);
    const id = store.insertRun(startedRun(Date.now()));
    locker.exec('BEGIN IMMEDIATE');
    const now = Date.now();
    const writes = [
      timed(() => store.insertRun(startedRun(now))),
      timed(() => store.insertStep(id, toolStep(0, now, now), ZERO_PROGRESS)),
      timed(() => store.endRun(id, { ...ZERO_PROGRESS, status: 'completed', endedAt: iso(now) })),
      timed(() => store.heartbeat()),
    ];
    locker.exec('ROLLBACK');
    for (const w of writes.slice(0, 3)) {
      expect(w.error).toBeInstanceOf(RunStoreBusyError);
      expect(w.ms).toBeGreaterThanOrEqual(200);
      expect(w.ms).toBeLessThan(1000);
    }
    // The heartbeat skips: no error, no report.
    expect(writes[3]?.error).toBeNull();
    expect(writes[3]?.ms).toBeLessThan(1000);
    expect(errors).toEqual([]);
    // Restored after a failed write, and after one that succeeds.
    expect(busyTimeout(db)).toBe(5000);
    store.insertStep(id, toolStep(0, now, now), ZERO_PROGRESS);
    expect(busyTimeout(db)).toBe(5000);
    expect(db.orm.get(sql`select count(*) as n from run_step where run_id = ${id}`)).toEqual({
      n: 1,
    });
    const longest = Math.max(...writes.map((w) => w.ms));
    process.stdout.write(`longest block under a held lock: ${Math.round(longest)} ms\n`);
  });

  it('does not wait at all when asked not to, and restores the busy timeout (P2-W4d)', () => {
    const write = () => briefly(db, () => db.exec('CREATE TABLE t (x)'), 0);
    locker.exec('BEGIN IMMEDIATE');
    const tries = [timed(write), timed(write), timed(write)];
    locker.exec('ROLLBACK');
    for (const t of tries) expect(t.error).toBeInstanceOf(RunStoreBusyError);
    // A wait would be in each of them; a slow moment of the machine is not.
    expect(Math.min(...tries.map((t) => t.ms))).toBeLessThan(100);
    expect(busyTimeout(db)).toBe(5000);
    expect(timed(write).error).toBeNull();
    expect(busyTimeout(db)).toBe(5000);
  });

  it('loses nothing of a run: the recorder writes what waited once the lock is free', async () => {
    locker.exec('BEGIN IMMEDIATE');
    const recorder = recordRun({ store, profileId: 1, secrets: [] });
    const blocks: number[] = [];
    let locked = true;
    const fake = new FakeAdapter([{ reply: callEcho('c1', 'a') }, { reply: fakeReply('done') }]);
    await runAgent({
      ...agentOptions(endpointFor(fake)),
      onEvent: (event) => {
        if (locked && event.type === 'step_started' && event.index === 1) {
          locker.exec('ROLLBACK');
          locked = false;
        }
        const start = performance.now();
        recorder.onEvent(event);
        blocks.push(performance.now() - start);
      },
    });
    expect(recorder.failure).toBeNull();
    const stored = store.getRun(recorder.runId ?? 0);
    expect(stored?.record.status).toBe('completed');
    expect(stored?.steps.map((s) => s.index)).toEqual([0, 1, 2]);
    expect(Math.max(...blocks)).toBeLessThan(1000);
  });
});
