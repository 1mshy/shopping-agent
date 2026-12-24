// For the tests that must bound a call by the clock on the wall: a call can wait, sleep or work, and
// only that clock sees all three. It also sees a machine that gave this process no time. A second
// thread tells that apart: it does nothing but run, so what passed on the wall and not on its
// processor was denied to a thread that wanted to run. A fault of the code under test runs in the
// test's own thread and denies the second one nothing.
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';

const BUSY = `
const { parentPort, workerData } = require('node:worker_threads');
const used = new Float64Array(workerData);
const read = () => {
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1000;
};
used[0] = read();
parentPort.postMessage('running');
for (;;) used[0] = read();
`;

/** Below this part of the time that passed, denied time explains nothing: a quiet machine's is about 1%. */
const QUIET = 0.1;

export interface Timed<T> {
  readonly value: T;
  /** How long it took, in ms on the wall. */
  readonly wall: number;
  /** The same, less what the machine denied meanwhile. */
  readonly granted: number;
}

export async function timed<T>(work: () => Promise<T>): Promise<Timed<T>> {
  const memory = new SharedArrayBuffer(Float64Array.BYTES_PER_ELEMENT);
  const used = new Float64Array(memory);
  const busy = new Worker(BUSY, { eval: true, workerData: memory });
  try {
    await once(busy, 'message');
    const ranFrom = used[0] ?? 0;
    const from = performance.now();
    const value = await work();
    const wall = performance.now() - from;
    const denied = wall - ((used[0] ?? 0) - ranFrom);
    return { value, wall, granted: denied > QUIET * wall ? wall - denied : wall };
  } finally {
    await busy.terminate();
  }
}

/**
 * The attempt to judge, on the wall. One that is too slow there, and not too slow in the time the
 * machine granted, is made again; the third is judged whatever the machine denied. So a fault that is
 * there each time fails on any machine, and on a quiet one the first attempt is the only one.
 */
export async function attempted<T>(
  attempt: () => Promise<T>,
  tooSlow: (made: T, clock: 'wall' | 'granted') => boolean,
): Promise<T> {
  let made = await attempt();
  for (let n = 1; n < 3 && tooSlow(made, 'wall') && !tooSlow(made, 'granted'); n += 1) {
    made = await attempt();
  }
  return made;
}
