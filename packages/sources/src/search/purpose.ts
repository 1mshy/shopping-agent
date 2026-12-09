// Who may search the web (S§5.3: "Watch sweeps never call web search; watch re-discovery runs at
// most daily"). The caller states its purpose in every call (SearchPurpose): a user's search or one
// run of one watch's re-discovery. There is no sweep purpose, and a call with any other purpose is
// refused. That a sweep does not call web search at all is a rule for the code that runs sweeps: it
// has no purpose to state, and must not claim a user's.
//
// A re-discovery run is one lookup of one watch, which S§5.6 step 2 makes as two web searches in
// parallel (name; name + country). So the daily limit counts runs, not searches, through a
// RediscoveryLedger:
// - the searches of the run that holds a watch are admitted, at most MAX_REDISCOVERY_CALLS of them;
// - another run of that watch is refused while a run holds it: while that run has a search in
//   flight, and for 24 hours from the start of that run once it is used;
// - a run is used once any of its searches ends `answered` or `empty` (a cached answer is
//   `answered`);
// - a run none of whose searches got that far (every provider failed, timed out or was cancelled)
//   releases the watch when its last search in flight ends, so a failed run does not cost the day.
// The 24 hours count from the run's start, so a daily job keeps its slot however long a run takes.
//
// IN MEMORY IN THIS PR: memoryRediscoveryLedger holds the limit within one process run. The unit
// that wires the re-discovery job (P2-6a) is to back the same interface with a table; both methods
// are synchronous and each is one read-modify-write, so each fits one SQLite transaction. A table
// must not trust an in-flight count left by a process that stopped: it can only be counted in the
// process that admitted those searches.
import type { SearchPurpose } from './types.ts';

/** A watch is re-discovered at most once in this long. */
export const REDISCOVERY_INTERVAL_MS = 86_400_000;
/** The most searches one re-discovery run makes (S§5.6 step 2 makes two). */
export const MAX_REDISCOVERY_CALLS = 4;

/** A run id: 1 to 64 of `A-Z a-z 0-9 . _ : -`. */
const RUN_ID = /^[A-Za-z0-9._:-]{1,64}$/;

/**
 * Whether one search of a run may start:
 * - `admitted`: it may, and the ledger counts it in flight until `settle`;
 * - `held`: another run of the watch holds it (in flight, or used less than 24 hours ago);
 * - `run_cap`: this run has made its MAX_REDISCOVERY_CALLS searches.
 */
export type RediscoveryAdmission = 'admitted' | 'held' | 'run_cap';

/** Which run holds each watch's re-discovery. Both methods are synchronous and atomic. */
export interface RediscoveryLedger {
  /** Admits one search of `runId` for `watchId` at `now` (epoch ms), or says why not. */
  admit(watchId: number, runId: string, now: number): RediscoveryAdmission;
  /**
   * One admitted search of `runId` ended; `used` when it ended `answered` or `empty`. Called once
   * per admitted search. A settle the ledger did not admit is ignored.
   */
  settle(watchId: number, runId: string, used: boolean): void;
}

interface RunState {
  readonly runId: string;
  readonly startedAt: number;
  calls: number;
  inFlight: number;
  used: boolean;
}

/** A RediscoveryLedger in process memory: one entry per watch, its latest run. */
export function memoryRediscoveryLedger(): RediscoveryLedger {
  const runs = new Map<number, RunState>();
  return {
    admit(watchId, runId, now) {
      const held = runs.get(watchId);
      if (held !== undefined) {
        if (held.runId === runId) {
          if (held.calls >= MAX_REDISCOVERY_CALLS) return 'run_cap';
          held.calls++;
          held.inFlight++;
          return 'admitted';
        }
        if (held.inFlight > 0) return 'held';
        // A clock that went back keeps the watch waiting: never a second run inside 24 hours.
        if (held.used && now - held.startedAt < REDISCOVERY_INTERVAL_MS) return 'held';
      }
      runs.set(watchId, { runId, startedAt: now, calls: 1, inFlight: 1, used: false });
      return 'admitted';
    },
    settle(watchId, runId, used) {
      const held = runs.get(watchId);
      if (held === undefined || held.runId !== runId || held.inFlight < 1) return;
      held.inFlight--;
      if (used) held.used = true;
      if (held.inFlight === 0 && !held.used) runs.delete(watchId);
    },
  };
}

/** A re-discovery purpose, checked: the watch and the run. */
export interface RediscoveryRun {
  readonly watchId: number;
  readonly runId: string;
}

export type PurposeCheck =
  | { readonly ok: true; readonly rediscovery: RediscoveryRun | null }
  | { readonly ok: false; readonly reason: 'purpose' };

/** Whether `purpose` is one a caller may state. Touches no ledger. */
export function checkPurpose(purpose: SearchPurpose): PurposeCheck {
  if (typeof purpose !== 'object' || purpose === null) return { ok: false, reason: 'purpose' };
  if (purpose.kind === 'user_search') return { ok: true, rediscovery: null };
  if (purpose.kind === 'rediscovery') {
    const { watchId, runId } = purpose;
    if (!Number.isSafeInteger(watchId) || watchId < 1) return { ok: false, reason: 'purpose' };
    if (typeof runId !== 'string' || !RUN_ID.test(runId)) return { ok: false, reason: 'purpose' };
    return { ok: true, rediscovery: { watchId, runId } };
  }
  return { ok: false, reason: 'purpose' };
}
