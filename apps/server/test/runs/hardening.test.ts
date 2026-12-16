// Hardening of the run records after the review of their last fix round (PR 71):
// - B-1: a run whose store was locked from its start still gets its row, at its end or from the
//   pending list the run-records job writes before it trims and repairs; the row says how many
//   steps were not stored and why; the repair's reason says what is known (the lease ran out).
// - B-2: `briefly` on a connection already inside a caller's transaction throws a named error and
//   never rolls back what it did not open.
// - A reopened run is held again: its heartbeat keeps it past a lease.

import { readFileSync } from 'node:fs';
import {
  PendingRunEnds,
  type RecorderFailure,
  type RunStore,
  RunStoreBusyError,
  recordRun,
  runAgent,
} from '@agentic-dasher/agent';
import type { Database } from '@agentic-dasher/db';
import { EndpointKey, toolCall } from '@agentic-dasher/llm';
import { FakeAdapter, fakeReply } from '@agentic-dasher/llm/testing';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  briefly,
  closeAbandonedRuns,
  INTERRUPTED,
  NestedTransactionError,
  RELEASED,
  RunsProcess,
  runRecordsJob,
  type SqliteRunStore,
  trimPayloads,
} from '../../src/runs/index.ts';
import type { JobContext } from '../../src/scheduler/index.ts';
import { FakeClock, FakeTimers } from '../scheduler/harness.ts';
import {
  agentOptions,
  budget,
  callEcho,
  DAY,
  drive,
  endpointFor,
  everything,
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

const temps: ReturnType<typeof tempDatabase>[] = [];
const stores: SqliteRunStore[] = [];

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
});
afterEach(() => {
  vi.useRealTimers();
  for (const s of stores.splice(0)) s.close();
  for (const t of temps.splice(0)) t.cleanup();
});

function temp() {
  const t = tempDatabase();
  temps.push(t);
  return t;
}

function keep(s: SqliteRunStore): SqliteRunStore {
  stores.push(s);
  return s;
}

const context = (): JobContext => ({
  signal: new AbortController().signal,
  runId: 1,
  reason: 'caller',
  coalescedSlots: 0,
  startedAt: iso(Date.now()),
  report: () => {},
});

const inTransaction = (db: Database) =>
  (db.orm as unknown as { $client: { inTransaction: boolean } }).$client.inTransaction;

describe('B-2: briefly inside a transaction it did not open', () => {
  it('throws a named error and leaves the caller its transaction and its rows', () => {
    const t = temp();
    t.db.exec('CREATE TABLE zz (x)');
    t.db.exec('BEGIN');
    t.db.exec('INSERT INTO zz VALUES (1)');
    expect(() => briefly(t.db, () => 1)).toThrow(NestedTransactionError);
    expect(inTransaction(t.db)).toBe(true);
    // Through the store too: nothing of the caller's is lost.
    const s = keep(makeStore(t.db, new RunsProcess('p')));
    expect(() => s.insertRun(startedRun(T0))).toThrow(NestedTransactionError);
    expect(inTransaction(t.db)).toBe(true);
    t.db.exec('INSERT INTO zz VALUES (2)');
    t.db.exec('COMMIT');
    expect(t.db.orm.get<{ n: number }>(sql`select count(*) as n from zz`)?.n).toBe(2);
    expect(runRows(t.db)).toEqual([]);
    // The busy timeout is what it was.
    expect(t.db.orm.get<{ timeout: number }>(sql`pragma busy_timeout`)?.timeout).toBe(5000);
  });

  it('where the connection says it is in one: refused before anything is sent to it', () => {
    const t = temp();
    t.db.exec('BEGIN');
    const sent: string[] = [];
    const logged: Database = {
      ...t.db,
      orm: t.db.orm,
      exec: (text) => {
        sent.push(text);
        t.db.exec(text);
      },
    };
    expect(() => briefly(logged, () => 1)).toThrow(NestedTransactionError);
    expect(sent).toEqual([]);
    expect(inTransaction(t.db)).toBe(true);
    t.db.exec('ROLLBACK');
  });

  it('where the connection cannot say whether it is in a transaction: no ROLLBACK after the BEGIN fails', () => {
    const t = temp();
    t.db.exec('CREATE TABLE zz (x)');
    t.db.exec('BEGIN');
    t.db.exec('INSERT INTO zz VALUES (1)');
    const sent: string[] = [];
    const hidden = new Proxy(t.db.orm, {
      get: (target, key) => (key === '$client' ? undefined : Reflect.get(target, key)),
    });
    const opaque: Database = {
      ...t.db,
      orm: hidden,
      exec: (text) => {
        sent.push(text);
        t.db.exec(text);
      },
    };
    expect(() => briefly(opaque, () => 1)).toThrow(NestedTransactionError);
    expect(sent).not.toContain('ROLLBACK');
    expect(inTransaction(t.db)).toBe(true);
    t.db.exec('COMMIT');
    expect(t.db.orm.get<{ n: number }>(sql`select count(*) as n from zz`)?.n).toBe(1);
    expect(t.db.orm.get<{ timeout: number }>(sql`pragma busy_timeout`)?.timeout).toBe(5000);
  });
});

describe('B-1: the run row of a store locked from the run start', () => {
  it('is written by the run-records job from the pending list, with the steps not stored', async () => {
    const t = temp();
    const p = new RunsProcess('locked');
    const s = keep(makeStore(t.db, p));
    const pending = new PendingRunEnds();
    const failures: RecorderFailure[] = [];
    const recorder = recordRun({
      store: s,
      profileId: 1,
      secrets: [],
      pendingEnds: pending,
      onStoreError: (f) => failures.push(f),
    });
    const locker = t.open();
    locker.exec('BEGIN IMMEDIATE');
    const fake = new FakeAdapter([{ reply: fakeReply('hi') }]);
    const result = await drive(
      runAgent({ ...agentOptions(endpointFor(fake)), onEvent: recorder.onEvent }),
    );
    await vi.advanceTimersByTimeAsync(31_000);
    expect(pending.size).toBe(1);
    locker.exec('ROLLBACK');
    expect(runRows(t.db)).toEqual([]);
    const detail = await runRecordsJob({
      db: t.db,
      now: Date.now,
      process: p,
      pendingEnds: pending,
    }).handler(context());
    expect(detail).toMatchObject({ endsWritten: 1, endsWaiting: 0, closedRuns: 0 });
    const [row] = runRows(t.db);
    expect(row).toMatchObject({
      status: 'completed',
      turns: result.turns,
      detail: { steps_not_recorded: 1, store_error: 'SQLITE_BUSY' },
    });
    expect(s.getRun(row?.id ?? 0)?.stepsNotRecorded).toEqual({ count: 1, error: 'SQLITE_BUSY' });
    expect(failures).toEqual([expect.objectContaining({ operation: 'insert_step' })]);
  }, 60_000);

  it('is written before the repair, so a pending end is never closed as interrupted', async () => {
    const t = temp();
    const clock = new FakeClock(iso(T0));
    const timers = new FakeTimers(clock);
    const s = keep(makeStore(t.db, new RunsProcess('owner'), { now: clock.now, timers }));
    let busyEnd = true;
    const store: RunStore = {
      insertRun: (run) => s.insertRun(run),
      insertStep: (id, step, progress) => s.insertStep(id, step, progress),
      endRun: (id, end) => {
        if (busyEnd) throw new RunStoreBusyError('busy');
        s.endRun(id, end);
      },
      release: (id) => s.release(id),
    };
    const pending = new PendingRunEnds();
    const recorder = recordRun({ store, profileId: 1, secrets: [], pendingEnds: pending });
    await drive(
      runAgent({
        ...agentOptions(endpointFor(new FakeAdapter([{ reply: fakeReply('hi') }]))),
        onEvent: recorder.onEvent,
      }),
    );
    await vi.advanceTimersByTimeAsync(31_000);
    expect(pending.size).toBe(1);
    busyEnd = false;
    // Long past the lease, and the job runs as another process would: only the order saves it.
    clock.ms = T0 + 10 * 60_000;
    const detail = await runRecordsJob({
      db: t.db,
      now: clock.now,
      process: new RunsProcess('job'),
      pendingEnds: pending,
    }).handler(context());
    expect(detail).toMatchObject({ endsWritten: 1, closedRuns: 0 });
    const [row] = runRows(t.db);
    expect(row?.status).toBe('completed');
    expect(row?.detail).toBeNull();
  });

  it('the end detail names the steps not recorded, and the store reads it back', () => {
    const t = temp();
    const s = keep(makeStore(t.db, new RunsProcess('p')));
    const id = s.insertRun(startedRun(T0));
    s.insertStep(id, toolStep(0), ZERO_PROGRESS);
    s.endRun(id, {
      ...ZERO_PROGRESS,
      status: 'completed',
      endedAt: iso(T0),
      stepsNotRecorded: { count: 4, error: 'SQLITE_FULL' },
    });
    expect(runRows(t.db)[0]?.detail).toEqual({ steps_not_recorded: 4, store_error: 'SQLITE_FULL' });
    expect(s.getRun(id)?.stepsNotRecorded).toEqual({ count: 4, error: 'SQLITE_FULL' });
    expect(s.listRuns().runs[0]?.stepsNotRecorded).toEqual({ count: 4, error: 'SQLITE_FULL' });
  });
});

describe("the repair's reason", () => {
  it('says the lease ran out, and does not claim the process stopped', () => {
    const t = temp();
    const s = keep(makeStore(t.db, new RunsProcess('dead')));
    const id = s.insertRun(startedRun(T0));
    s.close();
    const r = closeAbandonedRuns({
      db: t.db,
      now: () => T0 + 600_000,
      process: new RunsProcess('q'),
    });
    expect(r.closed).toEqual([id]);
    expect(s.getRun(id)?.endReason).toBe(INTERRUPTED);
    expect(INTERRUPTED).toMatch(/lease/);
    expect(INTERRUPTED).not.toMatch(/stopped/);
  });

  it('for a run its own recorder gave up, says so', () => {
    const t = temp();
    const p = new RunsProcess('p');
    const s = keep(makeStore(t.db, p));
    const id = s.insertRun(startedRun(T0));
    s.release(id);
    closeAbandonedRuns({ db: t.db, now: () => T0, process: p });
    expect(s.getRun(id)?.endReason).toBe(RELEASED);
    expect(RELEASED).not.toMatch(/stopped/);
  });
});

describe('a reopened run', () => {
  it('is held again by its process: its heartbeat keeps it open past one lease', () => {
    const t = temp();
    const clock = new FakeClock(iso(T0));
    const timers = new FakeTimers(clock);
    const s = keep(makeStore(t.db, new RunsProcess('owner'), { now: clock.now, timers }));
    const id = s.insertRun(startedRun(T0));
    // The store stops holding it (its loop stalled past the lease, say) and another process's
    // repair, its clock far ahead, closes the run that is in fact live.
    s.close();
    const other = new RunsProcess('other');
    closeAbandonedRuns({ db: t.open(), now: () => clock.now() + 600_000, process: other });
    expect(runRows(t.db)[0]?.status).toBe('failed');
    s.insertStep(id, toolStep(0, T0), ZERO_PROGRESS);
    expect(runRows(t.db)[0]?.status).toBe('running');
    // Two leases pass, the heartbeat firing every 5 s.
    for (let i = 0; i < 24; i++) {
      clock.ms += 5_000;
      while (timers.fireDue()) {}
    }
    const r = closeAbandonedRuns({ db: t.open(), now: clock.now, process: other });
    expect(r.closed).toEqual([]);
    expect(runRows(t.db)[0]?.status).toBe('running');
  });
});

describe("the reviewer's cases, carried into the suite", () => {
  it('a COMMIT that fails with a full disk stops the steps; the end is still written, saying so', async () => {
    const t = temp();
    let fail = 0;
    const wrapped: Database = {
      ...t.db,
      orm: t.db.orm,
      exec: (text: string) => {
        if (text === 'COMMIT' && fail === 1) {
          fail = 2;
          throw Object.assign(new Error('SQLITE_FULL: simulated'), { code: 'SQLITE_FULL' });
        }
        t.db.exec(text);
      },
    };
    const p = new RunsProcess('full');
    const s = keep(makeStore(wrapped, p));
    const failures: RecorderFailure[] = [];
    const recorder = recordRun({
      store: s,
      profileId: 1,
      secrets: [],
      onStoreError: (f) => failures.push(f),
    });
    const fake = new FakeAdapter([
      { reply: callEcho('c1', 'a'), delayMs: 10 },
      { reply: callEcho('c2', 'b'), delayMs: 10 },
      { reply: fakeReply('done'), delayMs: 10 },
    ]);
    const result = await drive(
      runAgent({
        ...agentOptions(endpointFor(fake)),
        onEvent: (e) => {
          if (e.type === 'model_call' && fail === 0) fail = 1;
          recorder.onEvent(e);
        },
      }),
    );
    expect(failures).toEqual([expect.objectContaining({ operation: 'insert_step', runId: 1 })]);
    expect(stepRows(t.db)).toEqual([]);
    expect(runRows(t.db)[0]).toMatchObject({
      status: 'completed',
      turns: result.turns,
      costNanos: result.cost.source === 'none' ? null : result.cost.amountNanos,
      detail: { steps_not_recorded: 5, store_error: 'SQLITE_FULL' },
    });
    expect(closeAbandonedRuns({ db: t.db, now: () => T0 + 600_000, process: p }).closed).toEqual(
      [],
    );
  });

  it('a COMMIT that fails busy is written later, in order', async () => {
    const t = temp();
    let fail = 0;
    const wrapped: Database = {
      ...t.db,
      orm: t.db.orm,
      exec: (text: string) => {
        if (text === 'COMMIT' && fail === 1) {
          fail = 2;
          throw Object.assign(new Error('SQLITE_BUSY: simulated'), { code: 'SQLITE_BUSY' });
        }
        t.db.exec(text);
      },
    };
    const s = keep(makeStore(wrapped, new RunsProcess('busy')));
    const recorder = recordRun({ store: s, profileId: 1, secrets: [] });
    const fake = new FakeAdapter([
      { reply: callEcho('c1', 'a'), delayMs: 10 },
      { reply: callEcho('c2', 'b'), delayMs: 10 },
      { reply: fakeReply('done'), delayMs: 10 },
    ]);
    await drive(
      runAgent({
        ...agentOptions(endpointFor(fake)),
        onEvent: (e) => {
          if (e.type === 'model_call' && fail === 0) fail = 1;
          recorder.onEvent(e);
        },
      }),
    );
    expect(recorder.failure).toBeNull();
    expect(stepRows(t.db).map((x) => x.index)).toEqual([0, 1, 2, 3, 4]);
    expect(runRows(t.db)[0]).toMatchObject({ status: 'completed', detail: null });
  });

  it('a lock held for a while mid-run, then released: every step, in order', async () => {
    const t = temp();
    const s = keep(makeStore(t.db, new RunsProcess('qa')));
    const locker = t.open();
    let n = 0;
    const recorder = recordRun({ store: s, profileId: 1, secrets: [] });
    const script = [
      ...Array.from({ length: 6 }, (_, i) => ({ reply: callEcho(`c${i}`, `t${i}`), delayMs: 10 })),
      { reply: fakeReply('done'), delayMs: 10 },
    ];
    await drive(
      runAgent({
        ...agentOptions(endpointFor(new FakeAdapter(script)), { budget: budget({ maxTurns: 20 }) }),
        onEvent: (e) => {
          n++;
          if (n === 3) locker.exec('BEGIN IMMEDIATE');
          if (n === 9) locker.exec('ROLLBACK');
          recorder.onEvent(e);
        },
      }),
    );
    expect(recorder.failure).toBeNull();
    expect(stepRows(t.db).map((x) => x.index)).toEqual(Array.from({ length: 13 }, (_, i) => i));
    expect(runRows(t.db)[0]?.status).toBe('completed');
  }, 30_000);

  it('a lock held past 64 waiting steps: the run row ends with its real totals, never left running', async () => {
    // The store's own busy answer (RunStoreBusyError, caused by SQLITE_BUSY), as under a lock
    // another connection holds, without waiting 250 ms for each of the 64 tries.
    const t = temp();
    const p = new RunsProcess('qb');
    const s = keep(makeStore(t.db, p));
    let held = false;
    const busy = () => {
      if (!held) return;
      const cause = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
      throw new RunStoreBusyError('the database was locked', { cause });
    };
    const locked: RunStore = {
      insertRun: (run) => {
        busy();
        return s.insertRun(run);
      },
      insertStep: (id, step, progress) => {
        busy();
        s.insertStep(id, step, progress);
      },
      endRun: (id, end) => {
        busy();
        s.endRun(id, end);
      },
      release: (id) => s.release(id),
    };
    let n = 0;
    const failures: RecorderFailure[] = [];
    const recorder = recordRun({
      store: locked,
      profileId: 1,
      secrets: [],
      onStoreError: (f) => failures.push(f),
    });
    const script = [
      ...Array.from({ length: 35 }, (_, i) => ({ reply: callEcho(`c${i}`, `t${i}`), delayMs: 10 })),
      { reply: fakeReply('done'), delayMs: 10 },
    ];
    const result = await drive(
      runAgent({
        ...agentOptions(endpointFor(new FakeAdapter(script)), { budget: budget({ maxTurns: 60 }) }),
        onEvent: (e) => {
          n++;
          if (n === 4) held = true;
          recorder.onEvent(e);
        },
      }),
    );
    // The row stays running, with the totals of its stored steps, while the end is retried...
    expect(runRows(t.db)[0]).toMatchObject({ status: 'running', turns: 1 });
    await vi.advanceTimersByTimeAsync(5_000);
    held = false;
    await vi.advanceTimersByTimeAsync(1_000);
    // ...and ends, once the lock is free, with the run's real status and totals.
    expect(failures).toEqual([expect.objectContaining({ operation: 'insert_step', runId: 1 })]);
    const total = 2 * 35 + 1;
    expect(stepRows(t.db).map((x) => x.index)).toEqual(Array.from({ length: 65 }, (_, i) => i));
    const [row] = runRows(t.db);
    expect(row).toMatchObject({
      status: 'completed',
      turns: result.turns,
      costNanos: result.cost.source === 'none' ? null : result.cost.amountNanos,
      inputTokens: result.usage['gen_ai.usage.input_tokens'],
      detail: { steps_not_recorded: total - 65, store_error: 'SQLITE_BUSY' },
    });
    expect([...p.released]).toEqual([]);
    expect(s.listRuns().runs[0]?.stepsNotRecorded).toEqual({
      count: total - 65,
      error: 'SQLITE_BUSY',
    });
  });

  it('a run the repair closed and its process took back ends with the totals a clean run has', async () => {
    const t = temp();
    const s = keep(makeStore(t.db, new RunsProcess('owner')));
    const recorder = recordRun({ store: s, profileId: 1, secrets: [] });
    let k = 0;
    let closedMid: readonly number[] = [];
    const script = () => [
      { reply: callEcho('c1', 'a'), delayMs: 10 },
      { reply: callEcho('c2', 'b'), delayMs: 10 },
      { reply: fakeReply('done'), delayMs: 10 },
    ];
    await drive(
      runAgent({
        ...agentOptions(endpointFor(new FakeAdapter(script()))),
        onEvent: (e) => {
          recorder.onEvent(e);
          if (++k === 3) {
            closedMid = closeAbandonedRuns({
              db: t.open(),
              now: () => Date.now() + 600_000,
              process: new RunsProcess('other'),
            }).closed;
          }
        },
      }),
    );
    const clean = temp();
    const cs = keep(makeStore(clean.db, new RunsProcess('clean')));
    const rc = recordRun({ store: cs, profileId: 1, secrets: [] });
    await drive(
      runAgent({ ...agentOptions(endpointFor(new FakeAdapter(script()))), onEvent: rc.onEvent }),
    );
    const pick = (r: ReturnType<typeof runRows>[number] | undefined) =>
      r && [r.status, r.turns, r.costSource, r.costNanos, r.inputTokens, r.outputTokens];
    expect(closedMid).toEqual([1]);
    expect(recorder.failure).toBeNull();
    expect(pick(runRows(t.db)[0])).toEqual(pick(runRows(clean.db)[0]));
    expect(runRows(t.db)[0]?.detail).toMatchObject({
      interrupted: { reopenedAt: expect.any(String) },
    });
    expect(stepRows(t.db).map((x) => x.index)).toEqual([0, 1, 2, 3, 4]);
  });

  it('stated limits: a key in another encoding, or split in runs under 8 characters, is not scrubbed', async () => {
    const t = temp();
    const s = keep(makeStore(t.db, new RunsProcess('p')));
    const SECRET = 'sk-test-REVIEWKEY0123456789abcdefXYZ';
    const key = new EndpointKey(SECRET);
    const b64 = Buffer.from(SECRET).toString('base64');
    const hex = Buffer.from(SECRET).toString('hex');
    const recorder = recordRun({ store: s, profileId: 1, secrets: [key] });
    const fake = new FakeAdapter([
      { reply: fakeReply([toolCall('c1', 'echo', JSON.stringify({ text: SECRET }))]) },
      {
        reply: fakeReply([
          { type: 'text', text: `b64 ${b64} hex ${hex} part one ${SECRET.slice(0, 7)}` },
          { type: 'text', text: `${SECRET.slice(7, 14)} and ${SECRET.slice(14)}` },
        ]),
      },
    ]);
    await drive(
      runAgent({ ...agentOptions(endpointFor(fake, { key })), onEvent: recorder.onEvent }),
    );
    const all = everything(t.db);
    expect(recorder.failure).toBeNull();
    expect(all.includes(SECRET)).toBe(false);
    expect(all.includes(SECRET.slice(14))).toBe(false);
    // The limits, as the spec states them (S§4.4): string matching only.
    expect(all.includes(b64)).toBe(true);
    expect(all.includes(hex)).toBe(true);
    expect(all.includes(SECRET.slice(0, 7))).toBe(true);
  });

  it('stated limit: a trimmed payload leaves the table, its bytes may stay in the file', async () => {
    vi.useRealTimers();
    const t = temp();
    const s = keep(makeStore(t.db, new RunsProcess('t')));
    const id = s.insertRun(startedRun(T0));
    const MARK = 'PAYLOADMARKER_'.repeat(400);
    const step = toolStep(0, T0, T0);
    s.insertStep(
      id,
      { ...step, payload: { ...(step.payload as object), content: MARK } } as typeof step,
      ZERO_PROGRESS,
    );
    s.endRun(id, { ...ZERO_PROGRESS, status: 'completed', endedAt: iso(T0) });
    t.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    expect((await trimPayloads({ db: t.db, now: () => T0 + 14 * DAY - 1 })).trimmedSteps).toBe(0);
    expect((await trimPayloads({ db: t.db, now: () => T0 + 14 * DAY })).trimmedSteps).toBe(1);
    t.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    expect(stepRows(t.db)[0]?.payload ?? null).toBeNull();
    expect(everything(t.db).includes('PAYLOADMARKER_')).toBe(false);
    const file =
      t.db.orm.get<{ file: string }>(sql`select file from pragma_database_list where name = 'main'`)
        ?.file ?? '';
    expect(t.db.orm.get<{ secure_delete: number }>(sql`pragma secure_delete`)?.secure_delete).toBe(
      0,
    );
    expect(readFileSync(file).toString('latin1').includes('PAYLOADMARKER_PAYLOADMARKER_')).toBe(
      true,
    );
  });
});
