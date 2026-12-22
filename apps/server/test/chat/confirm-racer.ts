// One side of a race in routes.test.ts: a worker thread with a connection, a store and a watch
// service of its own on the test's database file, which confirms each proposal through the route.
// It waits at the gate, and asks again when the database was busy, as a screen would.
import { parentPort, workerData } from 'node:worker_threads';
import { openDatabase } from '@agentic-dasher/db';
import { createChatRoutes } from '../../src/chat/routes.ts';
import { createChatStore } from '../../src/chat/store.ts';
import { createWatchService } from '../../src/watches/index.ts';

export interface ConfirmRace {
  readonly file: string;
  readonly now: number;
  /** Int32: how many are ready, then 1 once they may go. */
  readonly gate: SharedArrayBuffer;
  readonly ids: readonly number[];
}
export interface ConfirmRaced {
  readonly results: string[];
  /** Times this side's watch service was asked to make or change a watch. */
  readonly writes: number;
}

const { file, now: at, gate, ids } = workerData as ConfirmRace;
const db = openDatabase(file);
const now = () => at;
const market = () => ({ country: 'CA', currency: 'CAD', language: 'en' }) as const;
const service = createWatchService({ db, now, market, log: () => {} });
let writes = 0;
const app = createChatRoutes({
  db,
  chat: createChatStore({ db, now }),
  watches: {
    ...service,
    create: (...args) => {
      writes += 1;
      return service.create(...args);
    },
    update: (...args) => {
      writes += 1;
      return service.update(...args);
    },
  },
  // Not unref'd, as Node's own are here: a worker with nothing else to do would end.
  timers: { setTimeout, clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout) },
});

async function confirm(id: number): Promise<string> {
  for (;;) {
    const res = await app.request(`/chat/proposals/${id}/confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    if (res.status !== 503) return ((await res.json()) as { result: string }).result;
  }
}

const flags = new Int32Array(gate);
Atomics.add(flags, 0, 1);
Atomics.notify(flags, 0);
Atomics.wait(flags, 1, 0);
const results: string[] = [];
for (const id of ids) results.push(await confirm(id));
db.close();
parentPort?.postMessage({ results, writes } satisfies ConfirmRaced);
