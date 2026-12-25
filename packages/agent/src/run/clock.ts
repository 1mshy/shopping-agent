// The clock a run reads its deadline from and sleeps on between retries. Injected, so tests run
// on fake time; the default reads `Date.now()` and sleeps on `setTimeout`.
//
// The time of day can be set back while something runs (a correction from the network, a person, a
// guest that woke). What starts and ends within one run or one search is stamped by a clock of its
// own that never goes back (`neverBack`), made fresh for each, so an end is never before its start
// and a limit is not longer for it. How far such a clock is ahead of the time of day (its lead) ends
// with its run or search.

export interface Clock {
  /** Milliseconds since the epoch, as `Date.now()`. */
  now(): number;
  /**
   * Milliseconds from any origin, never set back, as `performance.now()`: what tells how much time
   * passed when `now` was set back. Left out, `now`'s last value is held until it is reached again.
   */
  monotonic?(): number;
  /** Resolves after `ms`, or as soon as `signal` aborts (never rejects). */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

/** setTimeout's largest delay; a longer one would fire at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export const systemClock: Clock = {
  now: () => Date.now(),
  monotonic: () => performance.now(),
  sleep: (ms, signal) =>
    new Promise((resolve) => {
      if (signal.aborted || ms <= 0) return resolve();
      const until = Date.now() + ms;
      const from = performance.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const arm = () => {
        // Whichever says so first: a clock set back makes no sleep longer, and one that went on
        // while the machine slept ends it, whatever the monotone source did meanwhile.
        const left = Math.min(until - Date.now(), ms - (performance.now() - from));
        if (left <= 0) return done();
        timer = setTimeout(arm, Math.min(left, MAX_TIMER_MS));
      };
      signal.addEventListener('abort', done, { once: true });
      arm();
    }),
};

/**
 * `wall`, never set back: the later of the time of day and the last value plus the time that passed
 * since it by `monotonic` (without one, the last value). In whole milliseconds.
 */
export function neverBack(wall: () => number, monotonic?: () => number): () => number {
  // The last value taken from the time of day, and what `monotonic` read then: the time since is
  // added to that one, so no rounding adds up over the reads.
  let base = wall();
  let from = monotonic?.() ?? 0;
  return () => {
    const day = wall();
    const read = monotonic?.() ?? 0;
    if (day >= base + (read - from)) {
      base = day;
      from = read;
    }
    return Math.floor(base + (read - from));
  };
}

/** `clock` for one run: its `now` never goes back, and a sleep of `ms` ends when it is `ms` on. */
export function runClock(clock: Clock): Clock {
  const { monotonic } = clock;
  const now = neverBack(() => clock.now(), monotonic && (() => monotonic.call(clock)));
  return {
    now,
    sleep: async (ms, signal) => {
      const until = now() + ms;
      await clock.sleep(ms, signal);
      // A clock put right mid-sleep (back, then forward) ends the sleep under it too soon. Held on
      // its last value, `now` cannot tell, so the sleep under it is taken as it is.
      while (monotonic !== undefined && !signal.aborted && now() < until) {
        await clock.sleep(until - now(), signal);
      }
    },
  };
}

/**
 * `deadlineAt`, an instant of the clock `own` (one of `neverBack`), as an instant of the machine's
 * clock, for what reads that one: less `own`'s lead now. A millisecond of the lead is left out, as
 * both are whole milliseconds: what stops at this instant then stops no sooner than `deadlineAt`.
 */
export function onMachineClock(
  deadlineAt: number,
  own: Pick<Clock, 'now'>,
  machine: Pick<Clock, 'now'>,
): number {
  return deadlineAt - Math.max(0, own.now() - machine.now() - 1);
}
