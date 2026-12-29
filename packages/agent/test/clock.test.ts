// The clock that is never set back (P2-S13a, clock.ts), apart from any run: its values against a
// time of day and a monotone source that a test moves by hand, its sleeps, and the instant an
// adapter is handed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Clock, neverBack, onMachineClock, runClock, systemClock } from '../src/index.ts';
import { T0, useFakeClock } from './helpers.ts';

/** A machine: the true time passes, and the time of day may be set to anything beside it. */
function machine(start = T0) {
  const m = { true: 0, day: start };
  return {
    pass: (ms: number) => {
      m.true += ms;
      m.day += ms;
    },
    set: (by: number) => {
      m.day += by;
    },
    day: () => m.day,
    mono: () => m.true,
  };
}

/** A small seeded generator (mulberry32), so a failing walk can be run again. */
function random(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

describe('neverBack', () => {
  it('is the time of day while that is not set back', () => {
    const m = machine();
    const now = neverBack(m.day, m.mono);
    for (const ms of [0, 1, 999, 60_000]) {
      m.pass(ms);
      expect(now()).toBe(m.day());
    }
  });

  it('goes on by the true time from the last value when the day is set back', () => {
    const m = machine();
    const now = neverBack(m.day, m.mono);
    m.pass(100);
    now();
    m.set(-3_600_000);
    expect(now()).toBe(T0 + 100);
    m.pass(5_000);
    expect(now()).toBe(T0 + 5_100);
    // Set right again: it is the time of day, with no jump.
    m.set(3_600_000);
    expect(now()).toBe(T0 + 5_100);
    expect(now()).toBe(m.day());
  });

  it('counts the time since the last read when the day was set back in between', () => {
    const m = machine();
    const now = neverBack(m.day, m.mono);
    m.pass(4_000);
    m.set(-20);
    expect(now()).toBe(T0 + 4_000);
  });

  it('takes a jump forward, and keeps it when the day is set back after a read', () => {
    const m = machine();
    const now = neverBack(m.day, m.mono);
    m.set(60_000);
    expect(now()).toBe(T0 + 60_000);
    m.set(-60_000);
    m.pass(10);
    expect(now()).toBe(T0 + 60_010);
  });

  it('holds the last value without a monotone source, until the day has reached it', () => {
    const m = machine();
    const now = neverBack(m.day);
    m.pass(100);
    now();
    m.set(-1_000);
    m.pass(400);
    expect(now()).toBe(T0 + 100);
    m.pass(700);
    expect(now()).toBe(T0 + 200);
  });

  it('is in whole milliseconds, and no rounding adds up over the reads', () => {
    const m = machine();
    const now = neverBack(() => Math.floor(m.day()), m.mono);
    m.set(-3_600_000);
    for (let i = 0; i < 100_000; i++) {
      m.pass(0.3);
      now();
    }
    expect(Number.isInteger(now())).toBe(true);
    expect(Math.abs(now() - (T0 + 30_000))).toBeLessThanOrEqual(1);
    const fraction = neverBack(() => T0 + 0.7);
    expect(fraction()).toBe(T0);
  });

  it('over 300 walks: never back, never behind the day, never slower than the true time', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const next = random(seed);
      const m = machine();
      const now = neverBack(m.day, m.mono);
      let last = now();
      let passed = 0;
      for (let i = 0; i < 60; i++) {
        const ms = Math.floor(next() * 5_000);
        m.pass(ms);
        passed += ms;
        if (next() < 0.4) m.set(Math.floor((next() - 0.6) * 7_200_000));
        if (next() < 0.5) continue;
        const value = now();
        const step = `seed ${seed}, step ${i}`;
        expect(value, step).toBeGreaterThanOrEqual(last + passed);
        expect(value, step).toBe(Math.max(m.day(), last + passed));
        last = value;
        passed = 0;
      }
    }
  });
});

describe('onMachineClock', () => {
  it.each([
    ['no lead', 0, 0],
    ['behind, as when the day went on between the two reads', -1, 0],
    ['a lead of one, which may be rounding alone', 1, 0],
    ['a lead of two', 2, 1],
    ['a lead of an hour', 3_600_000, 3_599_999],
  ])('%s', (_, lead, less) => {
    const deadline = T0 + 60_000;
    expect(onMachineClock(deadline, { now: () => T0 + lead }, { now: () => T0 })).toBe(
      deadline - less,
    );
  });
});

describe('sleeps', () => {
  beforeEach(useFakeClock);
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  const signal = new AbortController().signal;
  /** The true time a sleep took, with `moves` of the day at their own times. */
  async function slept(clock: Clock, ms: number, moves: readonly [at: number, by: number][]) {
    const from = performance.now();
    for (const [at, by] of moves) setTimeout(() => vi.setSystemTime(Date.now() + by), at);
    let took = Number.NaN;
    void clock.sleep(ms, signal).then(() => {
      took = performance.now() - from;
    });
    for (let i = 0; i < 50 && Number.isNaN(took); i++) {
      await vi.advanceTimersByTimeAsync(0);
      if (Number.isNaN(took)) await vi.advanceTimersToNextTimerAsync();
    }
    return took;
  }

  it('the system clock sleeps as long as asked when the day is set back', async () => {
    expect(await slept(systemClock, 5_000, [[1_000, -3_600_000]])).toBe(5_000);
  });

  it('the system clock ends by the time of day where the monotone source stands still', async () => {
    const still = performance.now();
    vi.spyOn(performance, 'now').mockReturnValue(still);
    let over = false;
    void systemClock.sleep(5_000, signal).then(() => {
      over = true;
    });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(over).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(over).toBe(true);
  });

  it("a run's sleep is not cut short by a clock put right during it", async () => {
    // Set back before the sleep and put right during it: the day alone says the sleep is over.
    // What wakes the sleep early is its timer, so one is made to wake each second.
    const early: Clock = {
      ...systemClock,
      sleep: (ms, s) => systemClock.sleep(Math.min(ms, 1_000), s),
    };
    expect(await slept(runClock(early), 5_000, [[1_500, 3_600_000 - 1]])).toBe(2_000);
    vi.setSystemTime(T0);
    const clock = runClock(early);
    vi.setSystemTime(T0 - 3_600_000);
    expect(await slept(clock, 5_000, [[1_500, 3_600_000]])).toBe(5_000);
  });

  it("a run's sleep without a monotone source is the sleep it was given, once", async () => {
    const asked: number[] = [];
    const clock = runClock({
      now: () => T0,
      sleep: async (ms) => {
        asked.push(ms);
      },
    });
    await clock.sleep(5_000, signal);
    expect(asked).toEqual([5_000]);
  });

  it("a run's sleep that woke early sleeps for what is left, by its clock's own fields", async () => {
    // A clock that is an object with state: both its functions are called on it.
    class Stepping implements Clock {
      at = 0;
      readonly asked: number[] = [];
      now() {
        return T0;
      }
      monotonic() {
        return this.at;
      }
      async sleep(ms: number) {
        this.asked.push(ms);
        this.at += Math.min(ms, 2_000);
      }
    }
    const clock = new Stepping();
    await runClock(clock).sleep(5_000, signal);
    expect(clock.asked).toEqual([5_000, 3_000, 1_000]);
  });

  it("a run's sleep ends at once when its signal fires", async () => {
    const stop = new AbortController();
    let over = false;
    void runClock(systemClock)
      .sleep(5_000, stop.signal)
      .then(() => {
        over = true;
      });
    await vi.advanceTimersByTimeAsync(1_000);
    stop.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(over).toBe(true);
  });
});
