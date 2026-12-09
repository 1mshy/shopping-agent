// Review round 1 of the repair of abandoned runs and of what a run row holds while it runs and
// once it is repaired, read in SQL: the lease decides, never a connection's open set; a released
// run closes at once; a repaired run's totals are unknown; its own process may take it back; a
// heartbeat in the future does not hold a run for ever.

import { recordRun, runAgent } from '@agentic-dasher/agent';
import type { Database } from '@agentic-dasher/db';
import { FakeAdapter, fakeReply } from '@agentic-dasher/llm/testing';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  closeAbandonedRuns,
  INTERRUPTED,
  RUN_LEASE_MS,
  RUN_RECORDS_JOB_NAME,
  RunsProcess,
  runRecordsJob,
  type SqliteRunStore,
} from '../../src/runs/index.ts';
import { createScheduler, type Scheduler } from '../../src/scheduler/index.ts';
import { advanceBy, FakeClock, FakeTimers, flush, runsOf } from '../scheduler/harness.ts';
import {
  agentOptions,
  callEcho,
  DAY,
  drive,
  endpointFor,
  iso,
  store as makeStore,
  startedRun,
  T0,
  tempDatabase,
  toolStep,
  ZERO_PROGRESS,
} from './harness.ts';

let temp: ReturnType<typeof tempDatabase>;
let db: Database;
let stores: SqliteRunStore[];

beforeEach(() => {
  temp = tempDatabase();
  db = temp.db;
  stores = [];
});
afterEach(() => {
  for (const s of stores) s.close();
  vi.useRealTimers();
  temp.cleanup();
});

function storeOf(process: RunsProcess, now: () => number, on: Database = db): SqliteRunStore {
  const s = makeStore(on, process, {
    now,
    timers: { setTimeout: () => 0, clearTimeout: () => {} },
  });
  stores.push(s);
  return s;
}

const row = (id: number) =>
  db.orm.get<Record<string, unknown>>(sql`select status, ended_at, cost_source, cost_nanos,
    cost_currency, input_tokens, cache_read_input_tokens, cache_write_input_tokens, output_tokens,
    reasoning_output_tokens, turns, budget_hits_json, detail_json from run where id = ${id}`);

const NULL_TOTALS = {
  cost_source: 'none',
  cost_nanos: null,
  cost_currency: null,
  input_tokens: null,
  cache_read_input_tokens: null,
  cache_write_input_tokens: null,
  output_tokens: null,
  reasoning_output_tokens: null,
};

describe('which runs the repair closes', () => {
  it('not a live run another connection of this process holds: its lease is fresh', () => {
    const p = new RunsProcess('p');
    const id = storeOf(p, () => T0).insertRun(startedRun(T0));
    const other = temp.open();
    expect(closeAbandonedRuns({ db: other, now: () => T0 + 1, process: p }).closed).toEqual([]);
    expect(row(id)).toMatchObject({ status: 'running' });
  });

  it('not a run naming this process that no store holds, until its lease runs out', () => {
    const id = storeOf(new RunsProcess('p'), () => T0).insertRun(startedRun(T0));
    // The same instance id, without the set of runs open: as after the open set was lost.
    const same = new RunsProcess('p');
    expect(closeAbandonedRuns({ db, now: () => T0 + RUN_LEASE_MS - 1, process: same })).toEqual({
      closed: [],
      held: [{ id, heartbeatAt: iso(T0), leaseEndsAt: T0 + RUN_LEASE_MS }],
    });
    expect(closeAbandonedRuns({ db, now: () => T0 + RUN_LEASE_MS, process: same }).closed).toEqual([
      id,
    ]);
  });

  it('a run its own recorder released after a store failure, at once', () => {
    const p = new RunsProcess('p');
    const s = storeOf(p, () => T0);
    const id = s.insertRun(startedRun(T0));
    s.release(id);
    expect(closeAbandonedRuns({ db: temp.open(), now: () => T0 + 1, process: p }).closed).toEqual([
      id,
    ]);
  });

  it("not another process's run whose loop stalled 25 s: the lease is 60 s", () => {
    expect(RUN_LEASE_MS).toBe(60_000);
    const id = storeOf(new RunsProcess('live'), () => T0).insertRun(startedRun(T0));
    const job = new RunsProcess('job');
    expect(closeAbandonedRuns({ db, now: () => T0 + 25_000, process: job }).closed).toEqual([]);
    expect(closeAbandonedRuns({ db, now: () => T0 + 60_000, process: job }).closed).toEqual([id]);
  });

  it('a heartbeat in the future holds a run no longer than one lease from now', () => {
    const dead = storeOf(new RunsProcess('dead'), () => T0 + 365 * DAY);
    const id = dead.insertRun(startedRun(T0));
    const { closed, held } = closeAbandonedRuns({
      db,
      now: () => T0 + 1000,
      process: new RunsProcess('job'),
    });
    expect(closed).toEqual([]);
    expect(held).toEqual([
      { id, heartbeatAt: iso(T0 + 365 * DAY), leaseEndsAt: T0 + 1000 + RUN_LEASE_MS },
    ]);
  });
});

describe('the job and a lease', () => {
  let clock: FakeClock;
  let timers: FakeTimers;
  let schedulers: Scheduler[];
  beforeEach(() => {
    clock = new FakeClock(iso(T0));
    timers = new FakeTimers(clock);
    schedulers = [];
  });
  afterEach(async () => {
    for (const s of schedulers) {
      const stopping = s.stop();
      await advanceBy(clock, [timers], 10_000);
      await stopping;
    }
  });

  it('waits at most one lease, once, and closes a run whose future heartbeat did not move', async () => {
    const dead = storeOf(new RunsProcess('dead'), () => T0 + 365 * DAY);
    const id = dead.insertRun(startedRun(T0));
    dead.close();
    const errors: unknown[] = [];
    const s = createScheduler({
      db,
      now: clock.now,
      timers,
      probe: async () => true,
      onError: (e) => errors.push(e),
    });
    s.register(runRecordsJob({ db, now: clock.now, timers, process: new RunsProcess('job') }));
    schedulers.push(s);
    s.start();
    await flush();
    expect(row(id)).toMatchObject({ status: 'running' });
    await advanceBy(clock, [timers], RUN_LEASE_MS);
    expect(row(id)).toMatchObject({ status: 'failed' });
    const [run] = runsOf(db, RUN_RECORDS_JOB_NAME);
    expect(run).toMatchObject({ status: 'completed', detail: { closedRuns: 1 } });
    expect(Date.parse(run?.endedAt ?? '')).toBeLessThanOrEqual(T0 + RUN_LEASE_MS);
    expect(errors).toEqual([]);
  });
});

describe('the totals a run row holds', () => {
  it('before the first step ends: cost none and every usage count null, never zero', async () => {
    vi.useFakeTimers({ now: T0 });
    const s = storeOf(new RunsProcess('p'), Date.now);
    const recorder = recordRun({ store: s, profileId: 1, secrets: [] });
    const fake = new FakeAdapter([{ reply: fakeReply('late'), delayMs: 5000 }]);
    const pending = runAgent({ ...agentOptions(endpointFor(fake)), onEvent: recorder.onEvent });
    await vi.advanceTimersByTimeAsync(10);
    expect(row(1)).toMatchObject({ status: 'running', turns: 0, ...NULL_TOTALS });
    await drive(pending);
    expect(row(1)).toMatchObject({ status: 'completed', cost_source: 'settings' });
  });

  it('after a step on an endpoint with no prices: cost none, null', async () => {
    vi.useFakeTimers({ now: T0 });
    const s = storeOf(new RunsProcess('p'), Date.now);
    const recorder = recordRun({ store: s, profileId: 1, secrets: [] });
    const fake = new FakeAdapter([
      { reply: callEcho('c1', 'a') },
      { reply: fakeReply('done'), delayMs: 5000 },
    ]);
    const pending = runAgent({
      ...agentOptions(endpointFor(fake, { prices: null })),
      onEvent: recorder.onEvent,
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(row(1)).toMatchObject({
      status: 'running',
      turns: 1,
      cost_source: 'none',
      cost_nanos: null,
    });
    await drive(pending);
  });

  it('once repaired: unknown, whatever the steps say, and the detail says why; steps keep theirs', () => {
    const p = new RunsProcess('dead');
    const s = storeOf(p, () => T0);
    const id = s.insertRun(startedRun(T0));
    const chat = {
      'gen_ai.operation.name': 'chat' as const,
      index: 0,
      startedAt: iso(T0),
      endedAt: iso(T0 + 1000),
      payload: { request: {}, attempts: [] },
      role: 'chat' as const,
      promptVersion: 'chat-1',
      'gen_ai.provider.name': 'chat_completions',
      'gen_ai.request.model': 'fake-model',
      'gen_ai.response.model': 'fake-model',
      'gen_ai.response.id': 'r1',
      'gen_ai.response.finish_reasons': ['end_turn'],
      'gen_ai.usage.input_tokens': 100,
      'gen_ai.usage.cache_read.input_tokens': 0,
      'gen_ai.usage.cache_write.input_tokens': 0,
      'gen_ai.usage.output_tokens': 20,
      'gen_ai.usage.reasoning.output_tokens': 0,
      cost: { source: 'settings' as const, amountNanos: 120_000, currency: 'USD' as const },
    };
    s.insertStep(id, chat, {
      ...ZERO_PROGRESS,
      turns: 1,
      budgetHits: ['spend', 'turns'],
      cost: chat.cost,
      'gen_ai.usage.input_tokens': 100,
      'gen_ai.usage.output_tokens': 20,
    });
    closeAbandonedRuns({ db, now: () => T0 + DAY, process: new RunsProcess('job') });
    const repaired = row(id);
    expect(repaired).toMatchObject({ status: 'failed', turns: 1, ...NULL_TOTALS });
    // No spend hit where the cost is unknown (S§4.4).
    expect(JSON.parse(repaired?.budget_hits_json as string)).toEqual(['turns']);
    expect(JSON.parse(repaired?.detail_json as string)).toEqual({
      error: INTERRUPTED,
      instance: 'dead',
      totals: expect.stringMatching(/^unknown: /),
    });
    expect(
      db.orm.get(sql`select cost_source, cost_nanos, input_tokens, output_tokens from run_step`),
    ).toEqual({
      cost_source: 'settings',
      cost_nanos: 120_000,
      input_tokens: 100,
      output_tokens: 20,
    });
    expect(s.getRun(id)?.record.cost).toEqual({ source: 'none' });
  });
});

describe('a run the repair closed while its process lived', () => {
  it('is taken back by its own process on its next write, and then ends normally', () => {
    let now = T0;
    const live = storeOf(new RunsProcess('live'), () => now);
    const id = live.insertRun(startedRun(T0));
    now = T0 + RUN_LEASE_MS; // the machine slept a minute
    expect(
      closeAbandonedRuns({ db: temp.open(), now: () => now, process: new RunsProcess('job') })
        .closed,
    ).toEqual([id]);
    now += 1000;
    live.insertStep(id, toolStep(0, now - 500, now), ZERO_PROGRESS);
    const reopened = row(id);
    expect(reopened).toMatchObject({ status: 'running', ended_at: null });
    expect(JSON.parse(reopened?.detail_json as string)).toMatchObject({
      instance: 'live',
      heartbeatAt: iso(now),
      interrupted: { closedAt: iso(T0 + RUN_LEASE_MS), reopenedAt: iso(now) },
    });
    live.endRun(id, { ...ZERO_PROGRESS, status: 'completed', endedAt: iso(now + 1) });
    expect(row(id)).toMatchObject({ status: 'completed', ended_at: iso(now + 1) });
    expect(JSON.parse(row(id)?.detail_json as string)).toEqual({
      interrupted: { closedAt: iso(T0 + RUN_LEASE_MS), reopenedAt: iso(now) },
    });
    expect(live.getRun(id)?.endReason).toBeNull();
  });

  it('stays closed to another process, and a run closed for another reason stays closed', () => {
    let now = T0;
    const live = storeOf(new RunsProcess('live'), () => now);
    const id = live.insertRun(startedRun(T0));
    now = T0 + RUN_LEASE_MS;
    closeAbandonedRuns({ db, now: () => now, process: new RunsProcess('job') });
    const intruder = storeOf(new RunsProcess('intruder'), () => now);
    expect(() => intruder.insertStep(id, toolStep(0), ZERO_PROGRESS)).toThrow(/not running/);
    expect(row(id)).toMatchObject({ status: 'failed' });

    const done = live.insertRun(startedRun(now));
    live.endRun(done, { ...ZERO_PROGRESS, status: 'cancelled', endedAt: iso(now) });
    expect(() => live.insertStep(done, toolStep(0), ZERO_PROGRESS)).toThrow(/not running/);
    expect(row(done)).toMatchObject({ status: 'cancelled' });
  });
});
