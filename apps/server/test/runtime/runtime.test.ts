// The composed runtime on a fake clock and a real SQLite file: the scheduler's sweep reads a
// watched listing through scripted reads, a confirmed drop records one event, and the outbox job
// accepts its in-app delivery. No network, no model.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PendingRunEnds } from '@agentic-dasher/agent';
import { schema } from '@agentic-dasher/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRuntime, JOB_NAMES, type Runtime } from '../../src/runtime.ts';
import { createSecretBox } from '../../src/secrets/index.ts';
import { advanceBy, FakeClock, FakeTimers, flush } from '../scheduler/harness.ts';
import {
  CA,
  Clock,
  eventsOf,
  follow,
  insertListing,
  insertStore,
  insertWatch,
  listingRow,
  observationsOf,
  Script,
  T0,
  TempDb,
  watchRow,
} from '../sweep/harness.ts';

const MIN = 60_000;

describe('createRuntime', () => {
  let tmp: TempDb;
  let clock: FakeClock;
  let timers: FakeTimers;
  let runtime: Runtime | undefined;

  beforeEach(() => {
    tmp = new TempDb();
    clock = new FakeClock(new Date(T0).toISOString());
    timers = new FakeTimers(clock);
  });
  afterEach(async () => {
    await runtime?.stop();
    runtime = undefined;
    tmp.dispose();
  });

  function build(
    script: Script,
    market: () => typeof CA | null = () => CA,
    pendingEnds?: PendingRunEnds,
  ): Runtime {
    runtime = createRuntime({
      ...(pendingEnds === undefined ? {} : { pendingEnds }),
      db: tmp.db,
      dataDir: tmp.dir,
      secrets: createSecretBox(new Uint8Array(32).fill(7)),
      market,
      robotsMode: () => 'ignore',
      now: clock.now,
      network: {
        open() {
          throw new Error('the network is not reachable in this test');
        },
      },
      scheduler: { timers, probe: async () => true },
      sweep: { readListing: script.read, endpointReaders: [], logger: () => {} },
      onError: (error, context) => {
        throw new Error(`${context}: ${String(error)}`);
      },
    });
    return runtime;
  }

  function watchedListing(): { listingId: number; watchId: number; url: string } {
    const seed = new Clock();
    seed.ms = clock.ms;
    const listingId = insertListing(tmp.db, seed, { storeId: insertStore(tmp.db) });
    const watchId = insertWatch(tmp.db, seed);
    follow(tmp.db, watchId, listingId);
    return { listingId, watchId, url: listingRow(tmp.db, listingId)?.urlCanonical as string };
  }

  it('P2-H2: stop stops the pending run ends before the database closes', async () => {
    const waiting = new Map<number, () => void>();
    let next = 1;
    const pending = new PendingRunEnds(50, {
      set: (fn) => {
        waiting.set(next, fn);
        return next++;
      },
      clear: (handle) => waiting.delete(handle as number),
    });
    let attempts = 0;
    pending.add({
      attempt: () => {
        attempts += 1;
        return 'waiting';
      },
      drop: () => {},
    });
    expect(waiting.size).toBe(1);
    const rt = build(new Script(), () => CA, pending);
    rt.start();
    await rt.stop();
    runtime = undefined;
    // The retry timer is cleared, and the list tries nothing after the stop.
    expect(waiting.size).toBe(0);
    expect(pending.writeAll()).toEqual({ written: 0, waiting: 1 });
    expect(attempts).toBe(0);
  });

  it('P2-H3: a search stop that rejects still stops the pending ends and the scheduler', async () => {
    const waiting = new Map<number, () => void>();
    let next = 1;
    const pending = new PendingRunEnds(50, {
      set: (fn) => {
        waiting.set(next, fn);
        return next++;
      },
      clear: (handle) => waiting.delete(handle as number),
    });
    pending.add({ attempt: () => 'waiting', drop: () => {} });
    const rt = build(new Script(), () => CA, pending);
    rt.start();
    const failure = new Error('search stop failed');
    (rt.search as { stop: () => Promise<void> }).stop = () => Promise.reject(failure);
    let schedulerStopped = false;
    const stopScheduler = rt.scheduler.stop.bind(rt.scheduler);
    (rt.scheduler as { stop: () => Promise<void> }).stop = async () => {
      schedulerStopped = true;
      await stopScheduler();
    };
    await expect(rt.stop()).rejects.toBe(failure);
    runtime = undefined;
    expect(waiting.size).toBe(0);
    expect(schedulerStopped).toBe(true);
  });

  it('registers the sweep, the outbox and the backup, and reports them', async () => {
    const rt = build(new Script());
    rt.start();
    await flush();
    expect(
      rt
        .jobs()
        .map((j) => j.name)
        .sort(),
    ).toEqual([...JOB_NAMES].sort());
    // Boot schedules a catch-up of every job: the backup job has written one copy.
    await advanceBy(clock, [timers], 2 * MIN);
    expect(existsSync(join(tmp.dir, 'backups'))).toBe(true);
    expect(readdirSync(join(tmp.dir, 'backups')).filter((f) => f.endsWith('.db'))).toHaveLength(1);
  });

  it('reads a watched listing on the schedule, alerts once on a confirmed drop and delivers it in-app', async () => {
    const { listingId, watchId, url } = watchedListing();
    // Six reads at 100.00 set the baseline; then the price drops 10% and stays there.
    const script = new Script().push(
      url,
      ...Array.from({ length: 6 }, () => ({ price: 10_000 })),
      { price: 9_000 },
      { price: 9_000 },
      { price: 9_000 },
    );
    const rt = build(script);
    rt.start();

    // The default interval is 30 minutes: nine reads need a little over four hours. Every wake of
    // them fires when it comes due. The first two minutes hold the boot's backup, which writes a
    // file; after it only promises stand between one wake and the next, so one turn of the event loop
    // is enough for each.
    await advanceBy(clock, [timers], 2 * MIN);
    await advanceBy(clock, [timers], 9 * 31 * MIN - 2 * MIN, 1);

    const observations = observationsOf(tmp.db, listingId);
    expect(observations.map((o) => o.sticker)).toEqual([
      10_000, 10_000, 10_000, 10_000, 10_000, 10_000, 9_000, 9_000, 9_000,
    ]);
    expect(watchRow(tmp.db, watchId)?.currency).toBe('CAD');

    // One event, for the read that confirmed the drop; the third low read adds none.
    const events = eventsOf(tmp.db);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'price_drop',
      watchId,
      listingId,
      observationId: observations[7]?.id,
    });

    // The outbox job delivered it through the in-app channel, the only one on this install.
    const deliveries = tmp.db.orm.select().from(schema.delivery).all();
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({ eventId: events[0]?.id, state: 'accepted' });
    expect(deliveries[0]?.acceptedAt).not.toBeNull();
    // Over four hours of the scheduler's wakes, each with its writes: vitest's own 5 s were not enough
    // on a starved machine.
  }, 60_000);

  it('reads nothing while no market is set, and refresh joins a sweep that is running', async () => {
    const { listingId, url } = watchedListing();
    const rt = build(new Script().push(url, { price: 10_000 }), () => null);
    rt.start();
    await advanceBy(clock, [timers], 5 * MIN);
    expect(observationsOf(tmp.db, listingId)).toHaveLength(0);

    const first = rt.refresh();
    const second = rt.refresh();
    expect(second.runId).toBe(first.runId);
    expect(second.joined).toBe(true);
    await flush();
  });
});
