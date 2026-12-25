// The machine's clock set back while the scheduler runs, or while it is off (P2-S13b). Before, every
// cron job waited until the clock had reached its old next run again: an hour back stopped prices,
// alerts and lookups for an hour. Held here: L9 (each job runs by its first slot after the time it
// now is, never twice at once, one-off jobs as before), L12 (a restart clears what is stuck) and
// L16 (a next run that lies late for a lawful reason is not brought forward).
import type { Database } from '@agentic-dasher/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createScheduler,
  type JobContext,
  type Scheduler,
  type SchedulerOptions,
} from '../../src/scheduler/index.ts';
import {
  advanceBy,
  advanceTo,
  at,
  FakeClock,
  FakeTimers,
  flush,
  heldHandler,
  jobOf,
  MOST_READS_AT_ONCE,
  moveClock,
  ms,
  openRunsOf,
  quickHandler,
  runsOf,
  tempDatabase,
} from './harness.ts';

const SEC = 1_000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
/** The longest the loop sleeps before it looks at the clock again (the default). */
const LOOK = 30 * SEC;

let temp: ReturnType<typeof tempDatabase>;
let db: Database;
let clock: FakeClock;
let timers: FakeTimers;
let errors: unknown[];
let running: { scheduler: Scheduler; timers: FakeTimers }[];

beforeEach(() => {
  temp = tempDatabase();
  db = temp.open();
  clock = new FakeClock(at('09:47:00'), MOST_READS_AT_ONCE);
  timers = new FakeTimers(clock);
  errors = [];
  running = [];
});

afterEach(async () => {
  vi.useRealTimers();
  for (const r of running) await stop(r.scheduler, r.timers);
  temp.cleanup();
  expect(errors).toEqual([]);
});

function make(extra: Partial<SchedulerOptions> = {}): Scheduler {
  const own = (extra.timers as FakeTimers | undefined) ?? timers;
  const scheduler = createScheduler({
    db,
    now: clock.now,
    monotonic: clock.monotonic,
    timers: own,
    probe: async () => true,
    onError: (error) => errors.push(error),
    ...extra,
  });
  running.push({ scheduler, timers: own });
  return scheduler;
}

async function stop(scheduler: Scheduler, own: FakeTimers = timers): Promise<void> {
  running = running.filter((r) => r.scheduler !== scheduler);
  const stopping = scheduler.stop();
  await advanceBy(clock, [own], 10 * SEC);
  await stopping;
}

const cronJob = (
  name: string,
  cron: string,
  handler: (context: JobContext) => Promise<unknown>,
  deadlineMs = 10 * MIN,
) => ({ name, cron, deadlineMs, networkGate: false, handler });

/** The starts of the job's runs after the first `skip` of them. */
const startsAfter = (name: string, skip: number) =>
  runsOf(db, name)
    .slice(skip)
    .map((r) => r.startedAt);

/** The first slot after `from` of a cadence of `every` ms whose slots begin at `offset` in UTC. */
const firstSlot = (from: number, every: number, offset = 0) =>
  (Math.floor((from - offset) / every) + 1) * every + offset;

describe('L9: the clock is set back while the scheduler runs', () => {
  const DAY = 24 * HOUR;
  const CADENCES = [
    { name: 'minutely', cron: '* * * * *', every: MIN, offset: 0 },
    { name: 'half-hourly', cron: '*/30 * * * *', every: 30 * MIN, offset: 0 },
    { name: 'hourly', cron: '7 * * * *', every: HOUR, offset: 7 * MIN },
    { name: 'daily', cron: '15 3 * * *', every: DAY, offset: 3 * HOUR + 15 * MIN },
  ];
  const BACK = [MIN, 10 * MIN, HOUR, 5 * HOUR, 26 * HOUR];
  // The last one has the daily slot just ahead of it once the clock is 5 h back.
  const MOMENTS = ['10:00:00', '10:00:20', '10:07:45', '11:59:59', '08:14:50'];

  for (const back of BACK) {
    it(`${back / MIN} min back: every job runs by its first slot after the time it now is`, async () => {
      for (const moment of MOMENTS) {
        const day = moment === '08:14:50' ? '19' : '18';
        const s = make();
        for (const c of CADENCES) {
          s.register(
            cronJob(c.name, c.cron, async () => {
              expect(openRunsOf(db, c.name)).toHaveLength(1);
            }),
          );
        }
        clock.ms = ms(at(moment, day)) - 3 * MIN;
        s.start();
        await advanceTo(clock, [timers], ms(at(moment, day)), 1);
        const before = new Map(CADENCES.map((c) => [c.name, runsOf(db, c.name).length]));

        moveClock(clock, [timers], -back);
        const from = clock.ms;
        // Watched to a second after each slot (the daily one only when it is less than 2 h away).
        for (const c of CADENCES) {
          const slot = firstSlot(from, c.every, c.offset);
          if (slot - from > 2 * HOUR) continue;
          if (clock.ms < slot) await advanceTo(clock, [timers], slot, 1);
          const [first] = startsAfter(c.name, before.get(c.name) as number);
          expect(first, `${c.name}, ${back / MIN} min back at ${moment}`).toBeDefined();
          expect(ms(first as string)).toBeGreaterThanOrEqual(from);
          expect(ms(first as string)).toBeLessThanOrEqual(slot);
        }
        // From then on on its cadence: one run a slot, none missed, none twice.
        const seen = runsOf(db, 'minutely').length;
        const resumed = clock.ms;
        await advanceBy(clock, [timers], 5 * MIN, 1);
        const starts = startsAfter('minutely', seen).map(ms);
        expect(starts).toHaveLength(5);
        expect(starts[0]).toBe(firstSlot(resumed, MIN));
        for (let i = 1; i < 5; i++)
          expect((starts[i] as number) - (starts[i - 1] as number)).toBe(MIN);
        await stop(s);
        db.exec('delete from job_run');
        db.exec('delete from job');
      }
    });
  }

  it('a slot that passes between the set-back and the next look is run at that look', async () => {
    const minutely = quickHandler();
    const daily = quickHandler();
    const s = make();
    s.register(cronJob('minutely', '* * * * *', minutely.handler));
    s.register(cronJob('daily', '0 9 * * *', daily.handler));
    s.start();
    await advanceTo(clock, [timers], ms(at('10:00:40')));
    // The loop looked at 10:00:30 and looks again in 20 s; at 08:59:55 the clock passes 09:00:00.
    moveClock(clock, [timers], -HOUR - 45 * SEC);
    expect(clock.iso).toBe(at('08:59:55'));
    await advanceTo(clock, [timers], ms(at('09:00:55')));
    expect(startsAfter('daily', 1)).toEqual([at('09:00:15')]);
    expect(startsAfter('minutely', 14)).toEqual([at('09:00:15')]);
    expect(jobOf(db, 'daily').nextRunAt).toBe(at('09:00:00', '18'));
    expect(jobOf(db, 'minutely').nextRunAt).toBe(at('09:01:00'));
  });

  it('a set-back in the middle of a look is seen at the next one', async () => {
    const held = heldHandler();
    const daily = quickHandler();
    let armed = false;
    const s = make({
      // The clock is moved right after the look has read it, before the loop sets its timer.
      now: () => {
        const read = clock.now();
        if (armed) {
          armed = false;
          moveClock(clock, [timers], -HOUR - 3 * SEC);
        }
        return read;
      },
    });
    s.register(cronJob('ten-minutely', '*/10 * * * *', held.handler));
    s.register(cronJob('daily', '0 9 * * *', daily.handler));
    s.start();
    await flush();
    held.resolve(0);
    await advanceTo(clock, [timers], ms(at('09:59:59')));
    clock.set(at('10:00:00'));
    armed = true;
    expect(timers.fireDue()).toBe(true);
    expect(clock.iso).toBe(at('08:59:57'));
    // The loop sleeps over 09:00:00: until the heartbeat of the run it just started.
    expect(timers.nextAt()).toBe(ms(at('09:00:02')));
    await advanceTo(clock, [timers], ms(at('09:00:02')));
    expect(startsAfter('daily', 1)).toEqual([at('09:00:02')]);
    held.resolve(1);
    await flush();
  });

  it('the person’s refresh is the first to look: no slot is lost, and it joins or starts one run', async () => {
    const sweep = heldHandler();
    const daily = quickHandler();
    const s = make();
    s.register(cronJob('sweep', '* * * * *', sweep.handler));
    s.register(cronJob('daily', '0 9 * * *', daily.handler));
    s.start();
    await flush();
    sweep.resolve(0);
    await flush();
    await advanceTo(clock, [timers], ms(at('09:47:20')));
    moveClock(clock, [timers], -47 * MIN - 25 * SEC);
    await advanceBy(clock, [timers], 6 * SEC); // 08:59:55 to 09:00:01, no look between
    const refresh = s.trigger('sweep');
    await flush();
    expect(openRunsOf(db, 'sweep').map((r) => r.id)).toEqual([refresh.runId]);
    expect(startsAfter('daily', 1)).toEqual([at('09:00:01')]);
    sweep.resolve(1);
    expect(await refresh.outcome).toMatchObject({ status: 'completed' });
    await advanceTo(clock, [timers], ms(at('09:01:00')));
    expect(openRunsOf(db, 'sweep').map((r) => r.startedAt)).toEqual([at('09:01:00')]);
    sweep.resolve(2);
  });

  it('an hour forward and back: the jobs go on in the right hour', async () => {
    const minutely = quickHandler();
    const half = quickHandler();
    const s = make();
    s.register(cronJob('minutely', '* * * * *', minutely.handler));
    s.register(cronJob('half', '*/30 * * * *', half.handler));
    s.start();
    await advanceTo(clock, [timers], ms(at('09:50:10')));
    moveClock(clock, [timers], HOUR);
    await advanceBy(clock, [timers], 70 * SEC);
    expect(jobOf(db, 'half').nextRunAt).toBe(at('11:00:00'));
    const runs = runsOf(db, 'minutely').length;
    moveClock(clock, [timers], -HOUR);
    expect(clock.iso).toBe(at('09:51:20'));
    await advanceTo(clock, [timers], ms(at('10:00:00')));
    expect(startsAfter('minutely', runs)).toEqual(
      ['52', '53', '54', '55', '56', '57', '58', '59']
        .map((m) => at(`09:${m}:00`))
        .concat(at('10:00:00')),
    );
    expect(runsOf(db, 'half').at(-1)).toMatchObject({ reason: 'slot', startedAt: at('10:00:00') });
    expect(jobOf(db, 'half').nextRunAt).toBe(at('10:30:00'));
  });

  it('a job that runs across the set-back is not started a second time; its slot runs when it ends', async () => {
    const held = heldHandler();
    const s = make();
    s.register(cronJob('sweep', '* * * * *', held.handler));
    s.start();
    await advanceTo(clock, [timers], ms(at('09:47:20')));
    moveClock(clock, [timers], -HOUR);
    await advanceTo(clock, [timers], ms(at('08:49:30')));
    expect(held.calls).toHaveLength(1);
    expect(jobOf(db, 'sweep').nextRunAt).toBe(at('08:48:00'));
    held.resolve(0);
    await flush();
    expect(runsOf(db, 'sweep').map((r) => [r.reason, r.coalescedSlots, r.startedAt])).toEqual([
      ['boot', 0, at('09:47:00')],
      ['slot', 2, at('08:49:30')],
    ]);
    held.resolve(1);
  });

  it('a run that hangs across the set-back ends at its deadline of true time, not an hour later', async () => {
    const held = heldHandler();
    const s = make();
    s.register(cronJob('sweep', '* * * * *', held.handler, 5 * MIN + 2 * SEC));
    s.start();
    await advanceTo(clock, [timers], ms(at('09:49:02')));
    moveClock(clock, [timers], -HOUR);
    // 122 s had passed: 180 s are left, to the second.
    await advanceTo(clock, [timers], ms(at('08:52:01')));
    expect(openRunsOf(db, 'sweep')).toHaveLength(1);
    expect(held.calls[0]?.signal.aborted).toBe(false);
    await advanceTo(clock, [timers], ms(at('08:52:02')));
    expect(held.calls[0]?.signal.aborted).toBe(true);
    expect(runsOf(db, 'sweep').map((r) => r.status)).toEqual(['timed_out', 'running']);
    // The next run's own limit is whole again.
    await advanceTo(clock, [timers], ms(at('08:57:03')));
    expect(held.calls[1]?.signal.aborted).toBe(false);
    await advanceTo(clock, [timers], ms(at('08:57:04')));
    expect(held.calls[1]?.signal.aborted).toBe(true);
  });

  it('two set-backs in one run add up', async () => {
    const held = heldHandler();
    const s = make();
    s.register(cronJob('sweep', '* * * * *', held.handler, 5 * MIN));
    s.start();
    await advanceTo(clock, [timers], ms(at('09:48:02')));
    moveClock(clock, [timers], -HOUR);
    await advanceBy(clock, [timers], MIN);
    moveClock(clock, [timers], -2 * HOUR);
    // 122 s had passed.
    await advanceBy(clock, [timers], 177 * SEC);
    expect(held.calls[0]?.signal.aborted).toBe(false);
    await advanceBy(clock, [timers], SEC);
    expect(held.calls[0]?.signal.aborted).toBe(true);
  });

  // [seconds into the run, what the clock is moved by then], and when the run ends, in seconds.
  it.each<[string, [number, number][], number]>([
    [
      'back and right again',
      [
        [20, -HOUR],
        [80, HOUR],
      ],
      600,
    ],
    [
      'back and right again between two looks',
      [
        [21, -HOUR],
        [22, HOUR],
      ],
      600,
    ],
    [
      'back and half of it given back',
      [
        [20, -HOUR],
        [80, HOUR / 2],
      ],
      600,
    ],
    [
      'back and right again, three times',
      [
        [20, -MIN],
        [50, MIN],
        [90, -HOUR],
        [200, HOUR],
        [300, -5 * SEC],
        [400, 5 * SEC],
      ],
      600,
    ],
    [
      'forward and right again',
      [
        [20, 5 * MIN],
        [80, -5 * MIN],
      ],
      600,
    ],
    // As before set-backs were looked at: by the time of day, where that is ahead.
    [
      'back and 5 min past right',
      [
        [20, -HOUR],
        [80, HOUR + 5 * MIN],
      ],
      300,
    ],
    ['forward', [[20, 5 * MIN]], 300],
  ])(
    'the clock goes %s: a run ends when the longer of the time of day and the steady source reaches its deadline',
    async (_, moves, endsAt) => {
      const held = heldHandler();
      const s = make();
      s.register(cronJob('sweep', '0 0 1 1 *', held.handler));
      s.start();
      const from = clock.monotonic();
      const until = (sec: number) =>
        advanceBy(clock, [timers], from + sec * SEC - clock.monotonic());
      for (const [sec, by] of moves) {
        await until(sec);
        moveClock(clock, [timers], by);
      }
      await until(endsAt - 1);
      expect(held.calls[0]?.signal.aborted).toBe(false);
      await until(endsAt);
      expect(held.calls[0]?.signal.aborted).toBe(true);
    },
  );

  it('a set-back in the middle of a look is not counted twice: the run goes on', async () => {
    const held = heldHandler();
    let armed = false;
    const s = make({
      now: () => {
        const read = clock.now();
        if (armed) {
          armed = false;
          moveClock(clock, [timers], -HOUR);
        }
        return read;
      },
    });
    s.register(cronJob('sweep', '0 0 1 1 *', held.handler));
    s.start();
    await advanceBy(clock, [timers], 10 * SEC);
    armed = true;
    s.wake();
    await advanceBy(clock, [timers], 10 * MIN - 11 * SEC);
    expect(held.calls[0]?.signal.aborted).toBe(false);
    await advanceBy(clock, [timers], SEC);
    expect(held.calls[0]?.signal.aborted).toBe(true);
  });

  it('two runs in progress each keep their own deadline over a set-back', async () => {
    const [older, younger] = [heldHandler(), heldHandler()];
    const s = make();
    s.register(cronJob('older', '0 0 1 1 *', older.handler, 8 * MIN));
    s.register(cronJob('younger', '0 0 1 1 *', younger.handler, 5 * MIN));
    s.start();
    await flush();
    younger.resolve(0);
    await advanceBy(clock, [timers], MIN);
    s.trigger('younger'); // a minute after the other
    await advanceBy(clock, [timers], MIN);
    moveClock(clock, [timers], -HOUR);
    const aborted = () => [older.calls[0]?.signal.aborted, younger.calls[1]?.signal.aborted];
    await advanceBy(clock, [timers], 4 * MIN - SEC);
    expect(aborted()).toEqual([false, false]);
    await advanceBy(clock, [timers], SEC);
    expect(aborted()).toEqual([false, true]);
    await advanceBy(clock, [timers], 2 * MIN - SEC);
    expect(aborted()).toEqual([false, true]);
    await advanceBy(clock, [timers], SEC);
    expect(aborted()).toEqual([true, true]);
  });

  it('a steady source a fraction of a millisecond ahead ends no run sooner than the clock says', async () => {
    const held = heldHandler();
    const from = clock.monotonic();
    const s = make({ monotonic: () => clock.monotonic() + (clock.monotonic() === from ? 0 : 0.9) });
    s.register(cronJob('sweep', '0 0 1 1 *', held.handler, MIN));
    s.start();
    await advanceTo(clock, [timers], ms(at('09:47:59')) + 999);
    s.wake();
    expect(held.calls[0]?.signal.aborted).toBe(false);
    await advanceBy(clock, [timers], 1);
    expect(held.calls[0]?.signal.aborted).toBe(true);
  });

  it('with the machine’s own clock and timers a run ends at its deadline, an hour back or not', async () => {
    // Real timers and the real steady source; only the time of day is set, by hand.
    vi.useFakeTimers({ toFake: ['Date'] });
    const s = createScheduler({ db, probe: async () => true, onError: (e) => errors.push(e) });
    try {
      s.register(cronJob('sweep', '0 0 1 1 *', heldHandler().handler, 80));
      s.start();
      const run = s.trigger('sweep');
      expect(run.joined).toBe(true);
      vi.setSystemTime(Date.now() - HOUR);
      expect((await run.outcome).status).toBe('timed_out');
    } finally {
      await s.stop();
    }
  });

  it('a one-off job is unchanged: it waits for its time, and one that ran does not run again', async () => {
    const early = quickHandler();
    const late = quickHandler();
    const s = make();
    const oneOff = { deadlineMs: MIN, networkGate: false };
    s.register({ name: 'early', at: at('09:50:00'), ...oneOff, handler: early.handler });
    s.register({ name: 'late', at: at('10:30:00'), ...oneOff, handler: late.handler });
    s.start();
    await advanceTo(clock, [timers], ms(at('10:00:00')));
    moveClock(clock, [timers], -HOUR);
    await advanceTo(clock, [timers], ms(at('10:29:59')), 1);
    expect(runsOf(db, 'late')).toEqual([]);
    expect(jobOf(db, 'late').nextRunAt).toBe(at('10:30:00'));
    await advanceTo(clock, [timers], ms(at('11:00:00')), 1);
    expect(runsOf(db, 'early').map((r) => r.startedAt)).toEqual([at('09:50:00')]);
    expect(runsOf(db, 'late').map((r) => r.startedAt)).toEqual([at('10:30:00')]);
  });
});

describe('L9 and L12: the clock was set back while the server was off', () => {
  it('a restart runs each job once, and each goes on by its first slot after now', async () => {
    const jobs = [
      ['minutely', '* * * * *'],
      ['half', '*/30 * * * *'],
    ] as const;
    const first = make();
    for (const [name, cron] of jobs) first.register(cronJob(name, cron, quickHandler().handler));
    first.start();
    await advanceTo(clock, [timers], ms(at('10:20:00')));
    await stop(first);
    clock.set(at('09:20:30'));

    const second = make();
    for (const [name, cron] of jobs) second.register(cronJob(name, cron, quickHandler().handler));
    const before = jobs.map(([name]) => runsOf(db, name).length);
    second.start();
    await flush();
    expect(runsOf(db, 'half').at(-1)).toMatchObject({
      reason: 'boot',
      coalescedSlots: 0,
      startedAt: at('09:20:30'),
    });
    await advanceTo(clock, [timers], ms(at('09:30:00')));
    expect(startsAfter('minutely', before[0] as number)).toEqual([
      at('09:20:30'),
      ...[21, 22, 23, 24, 25, 26, 27, 28, 29, 30].map((m) => at(`09:${m}:00`)),
    ]);
    expect(startsAfter('half', before[1] as number)).toEqual([at('09:20:30'), at('09:30:00')]);
  });

  it('a run a crash left, its heartbeat ahead of the clock, holds its job a lease, not an hour', async () => {
    const dead = heldHandler();
    const crashed = make();
    crashed.register(cronJob('sweep', '* * * * *', dead.handler));
    crashed.start();
    await advanceTo(clock, [timers], ms(at('09:48:00')));
    dead.calls[0]?.report({ checked: 3 });
    // The process dies: nothing of it runs any more, its run stays open.
    running = [];
    clock.set(at('08:48:30'));
    const own = new FakeTimers(clock);
    const next = quickHandler();
    const s = make({ timers: own });
    s.register(cronJob('sweep', '* * * * *', next.handler));
    s.start();
    // Not taken at once: it could be a process that has not looked at the clock yet.
    await advanceTo(clock, [own], ms(at('08:48:49')));
    expect(next.calls).toHaveLength(0);
    await advanceBy(clock, [own], LOOK + SEC);
    expect(runsOf(db, 'sweep')[0]).toMatchObject({
      status: 'failed',
      startedAt: at('09:47:00'),
      detail: { error: expect.stringMatching(/^interrupted/), partial: { checked: 3 } },
    });
    expect(next.calls.length).toBeGreaterThan(0);
  });

  it('a second set-back while that lease runs starts it again, not the hour', async () => {
    const crashed = make();
    crashed.register(cronJob('sweep', '* * * * *', heldHandler().handler));
    crashed.start();
    await advanceTo(clock, [timers], ms(at('09:48:00')));
    running = [];
    clock.set(at('08:48:30'));
    const own = new FakeTimers(clock);
    const next = quickHandler();
    const s = make({ timers: own });
    s.register(cronJob('sweep', '* * * * *', next.handler));
    s.start();
    await advanceBy(clock, [own], 10 * SEC);
    moveClock(clock, [own], -HOUR);
    await advanceBy(clock, [own], 2 * LOOK + SEC);
    expect(runsOf(db, 'sweep')[0]).toMatchObject({ status: 'failed' });
    expect(next.calls.length).toBeGreaterThan(0);
  });

  it('a run another living process holds across the set-back is left to it', async () => {
    const held = heldHandler();
    const owner = make({ instanceId: 'owner' });
    owner.register(cronJob('sweep', '* * * * *', held.handler));
    owner.start();
    const own = new FakeTimers(clock);
    const idle = quickHandler();
    const other = make({ timers: own, instanceId: 'other' });
    other.register(cronJob('sweep', '* * * * *', idle.handler));
    other.start();
    await advanceTo(clock, [timers, own], ms(at('09:47:12')));
    moveClock(clock, [timers, own], -HOUR);
    await advanceBy(clock, [timers, own], 3 * MIN);
    expect(idle.calls).toHaveLength(0);
    // Set back a little more, and the other looks before the owner has stamped again.
    moveClock(clock, [timers, own], -8 * SEC);
    other.wake();
    await advanceBy(clock, [timers, own], MIN);
    expect(idle.calls).toHaveLength(0);
    expect(openRunsOf(db, 'sweep')).toHaveLength(1);
    expect(held.calls).toHaveLength(1);
    held.resolve(0);
    await flush();
    held.resolve(1);
    await flush();
    await stop(other, own);
  });
});

describe('L16: a next run that lies late for a lawful reason is not brought forward', () => {
  it('a changed cron starts at its first slot at or after the old next slot', async () => {
    const first = make();
    first.register(cronJob('job', '0 * * * *', quickHandler().handler));
    first.start();
    await advanceTo(clock, [timers], ms(at('10:05:00')));
    await stop(first);

    const second = make();
    second.register(cronJob('job', '*/5 * * * *', quickHandler().handler));
    const before = runsOf(db, 'job').length;
    second.start();
    await advanceTo(clock, [timers], ms(at('11:05:00')));
    // The boot run, then nothing until the hour the old cadence would have run at.
    expect(startsAfter('job', before)).toEqual([at('10:05:10'), at('11:00:00'), at('11:05:00')]);
  });

  it('and another job’s run after the time it now is says nothing of it', async () => {
    const first = make();
    first.register(cronJob('job', '0 12 * * *', quickHandler().handler));
    first.start();
    await advanceTo(clock, [timers], ms(at('09:50:00')));
    await stop(first);
    const second = make();
    second.register(cronJob('job', '*/5 * * * *', quickHandler().handler));
    second.register(cronJob('minutely', '* * * * *', quickHandler().handler));
    second.start();
    await advanceTo(clock, [timers], ms(at('10:05:00')));
    // Back to a time after the job's own last run: its next one was never reckoned from later.
    moveClock(clock, [timers], -10 * MIN);
    await advanceTo(clock, [timers], ms(at('10:04:00')));
    expect(jobOf(db, 'job').nextRunAt).toBe(at('12:00:00'));
    expect(runsOf(db, 'job').at(-1)?.startedAt).toBe(at('09:50:10'));
    expect(runsOf(db, 'minutely').at(-1)?.startedAt).toBe(at('10:04:00'));
  });

  it('a failed run’s retry waits its minute, and neither it nor the slot moves the other', async () => {
    let calls = 0;
    const s = make();
    s.register(
      cronJob('flaky', '0 * * * *', async () => {
        calls += 1;
        if (calls === 1) throw new Error('first try fails');
      }),
    );
    s.start();
    await flush();
    expect(jobOf(db, 'flaky')).toMatchObject({
      retryAt: at('09:48:00'),
      nextRunAt: at('10:00:00'),
    });
    await advanceTo(clock, [timers], ms(at('09:47:59')));
    expect(runsOf(db, 'flaky')).toHaveLength(1);
    await advanceTo(clock, [timers], ms(at('10:00:00')));
    expect(startsAfter('flaky', 1)).toEqual([at('09:48:00'), at('10:00:00')]);
  });

  it('a retry stored before a set-back is not brought forward; the slot’s run stands for it', async () => {
    let fail = true;
    const s = make();
    s.register(
      cronJob('flaky', '*/10 * * * *', async () => {
        if (fail) throw new Error('fails');
      }),
    );
    s.start();
    await flush();
    moveClock(clock, [timers], -HOUR);
    fail = false;
    await advanceTo(clock, [timers], ms(at('08:49:59')));
    expect(runsOf(db, 'flaky')).toHaveLength(1);
    expect(jobOf(db, 'flaky').retryAt).toBe(at('09:48:00'));
    await advanceTo(clock, [timers], ms(at('08:50:00')));
    expect(startsAfter('flaky', 1)).toEqual([at('08:50:00')]);
    expect(jobOf(db, 'flaky')).toMatchObject({ retryAt: null, nextRunAt: at('09:00:00') });
  });

  it('a caller’s run and a late boot leave the cadence where it is', async () => {
    const s = make();
    s.register(cronJob('job', '*/30 * * * *', quickHandler().handler));
    s.start();
    await advanceTo(clock, [timers], ms(at('09:55:00')));
    await s.trigger('job').outcome;
    expect(jobOf(db, 'job').nextRunAt).toBe(at('10:00:00'));
    await advanceTo(clock, [timers], ms(at('10:00:00')));
    expect(startsAfter('job', 1)).toEqual([at('09:55:00'), at('10:00:00')]);
  });

  it('a changed cron and a set-back together: the set-back rules, by the new cron’s first slot', async () => {
    const first = make();
    first.register(cronJob('job', '0 * * * *', quickHandler().handler));
    first.start();
    await advanceTo(clock, [timers], ms(at('10:05:00')));
    await stop(first);
    clock.set(at('09:06:00'));
    const second = make();
    second.register(cronJob('job', '*/5 * * * *', quickHandler().handler));
    const before = runsOf(db, 'job').length;
    second.start();
    await advanceTo(clock, [timers], ms(at('09:10:00')));
    expect(startsAfter('job', before)).toEqual([at('09:06:00'), at('09:10:00')]);
  });
});
