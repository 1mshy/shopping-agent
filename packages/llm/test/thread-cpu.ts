// What work costs, for the tests that hold a path to linear time: the processor time this thread used,
// not the time that passed. A test that waits its turn on a busy machine uses none, so a starved run
// reads some two or three times a quiet one (slower cores), where the clock on the wall reads anything.

/** A clock of this thread's processor time, in ms, from when it is made. */
export function cpuClock(): () => number {
  const from = process.threadCpuUsage();
  return () => {
    const used = process.threadCpuUsage(from);
    return (used.user + used.system) / 1_000;
  };
}

/** The processor time of `work`, in ms: the least of `times` runs, as a collection may fall in one. */
export function cpuMs(work: () => unknown, times = 3): number {
  let least = Number.POSITIVE_INFINITY;
  for (let i = 0; i < times; i++) {
    const spent = cpuClock();
    work();
    least = Math.min(least, spent());
  }
  return least;
}
