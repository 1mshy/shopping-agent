// One side of a race in store.test.ts: a worker thread with a connection of its own to the test's
// database file, so two of them do meet at the write lock (one connection never would: every store
// call is synchronous). It waits at the gate, then makes its calls, again when the lock was held.
import { parentPort, workerData } from 'node:worker_threads';
import { RunStoreBusyError } from '@agentic-dasher/agent';
import { openDatabase } from '@agentic-dasher/db';
import { createChatStore } from '../../src/chat/store.ts';

export interface Race {
  readonly file: string;
  readonly now: number;
  /** Int32: how many are ready, then 1 once they may go. */
  readonly gate: SharedArrayBuffer;
  readonly call:
    | { readonly kind: 'claim'; readonly ids: readonly number[] }
    | { readonly kind: 'append'; readonly conversationId: number; readonly texts: string[] }
    | { readonly kind: 'add'; readonly conversationId: number; readonly times: number };
}

const { file, now, gate, call } = workerData as Race;
const db = openDatabase(file);
const store = createChatStore({ db, now: () => now });

function again<T>(fn: () => T): T {
  for (;;) {
    try {
      return fn();
    } catch (error) {
      if (!(error instanceof RunStoreBusyError)) throw error;
    }
  }
}

function run(): unknown[] {
  switch (call.kind) {
    case 'claim':
      return call.ids.map((id) => again(() => store.claim(1, id)));
    case 'append':
      return call.texts.map((t) => again(() => store.appendUser(1, call.conversationId, t)));
    case 'add': {
      const proposals = store.proposalsFor({
        profileId: 1,
        conversationId: call.conversationId,
        runId: null,
      });
      const proposal = {
        kind: 'create_watch',
        profileId: 1,
        listingId: 1,
        targetPrice: null,
      } as const;
      return Array.from({ length: call.times }, () => {
        try {
          return again(() => proposals.add(proposal));
        } catch (error) {
          return (error as Error).name;
        }
      });
    }
  }
}

const flags = new Int32Array(gate);
Atomics.add(flags, 0, 1);
Atomics.notify(flags, 0);
Atomics.wait(flags, 1, 0);
const answers = run();
db.close();
parentPort?.postMessage(answers);
