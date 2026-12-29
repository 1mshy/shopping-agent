// The outage drill's clock: the machine's own, plus an offset. `offset` mode moves the offset to
// reach an instant; the scheduler is then told to read the clock again, as after a laptop's sleep,
// and its real cron grid decides what is due. `real` mode waits. Timers, HTTP and the model
// adapters' own deadlines run on real time in both, so the clock is never behind the machine's.
import { setTimeout as sleep } from 'node:timers/promises';

export type ClockMode = 'offset' | 'real';

export interface DrillClock {
  readonly now: () => number;
  readonly offsetMs: () => number;
  /** Moves the clock to an instant (`jump`), whatever the mode; never back. */
  jump(at: number): void;
  /** Reaches an instant as the mode says; `wake` is called after a jump. */
  reach(at: number, wake: () => void): Promise<void>;
  /** From here on `reach` waits (`real`) or jumps (`offset`). */
  mode: ClockMode;
}

export function createClock(startAt: number, real: () => number = Date.now): DrillClock {
  let offset = Math.max(0, startAt - real());
  const now = () => real() + offset;
  const jump = (at: number) => {
    offset += Math.max(0, at - now());
  };
  const clock: DrillClock = {
    now,
    offsetMs: () => offset,
    jump,
    mode: 'offset',
    async reach(at, wake) {
      if (clock.mode === 'offset') {
        jump(at);
        wake();
        return;
      }
      // In steps, so that a machine that slept is noticed when it wakes.
      while (now() < at) await sleep(Math.min(5_000, Math.max(1, at - now())));
    },
  };
  return clock;
}

/**
 * The time of day as it is now, counted on from here by a clock that is never set back: what the live
 * drills give the product, which cannot store a step that ends before it began.
 */
export function steadyTime(): () => number {
  const offset = Date.now() - performance.now();
  return () => Math.floor(performance.now() + offset);
}

const QUARTER_MS = 15 * 60_000;
/** The first quarter hour (the health job's grid, S§5.7) after an instant. */
export const nextQuarter = (at: number): number => (Math.floor(at / QUARTER_MS) + 1) * QUARTER_MS;
export { QUARTER_MS };
