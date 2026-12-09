// Who may search the web (S§5.3: "Watch sweeps never call web search; watch re-discovery runs at
// most daily"). The caller states its purpose in every call (SearchPurpose): a user's search or one
// search of one run of a watch's re-discovery. There is no sweep purpose, and a call with any other
// purpose is refused. What stops a sweep from claiming a user's purpose is how the server is wired,
// not this module: the unit that wires the jobs (P2-6a) hands a WebSearch only to the search-run
// service and the re-discovery job, and never to the sweep.
//
// A re-discovery run is one lookup of one watch, which S§5.6 step 2 makes as two web searches in
// parallel (name; name + country). The daily limit is kept by a RediscoveryLedger, to five rules:
// - R1: a run (a watch and a run id) makes at most MAX_REDISCOVERY_CALLS searches within 24 h of
//   its first search, whatever their outcomes; once those 24 h are over and it has nothing in
//   flight, the same id starts anew (so a caller may keep one stable id per watch);
// - R2: a watch has at most one run with a search in flight;
// - R3: after a run was used (one of its searches ended `answered` or `empty`; a cached answer is
//   `answered`), no other run of that watch is admitted until 24 h after that run's first search;
// - R4: a run none of whose searches was used, with nothing in flight, lets another run of the
//   watch start, but a watch makes at most MAX_REDISCOVERY_SEARCHES_PER_DAY searches in a 24 h
//   window, counted from the first search after the previous window ended, whatever fails and
//   however many run ids are used;
// - R5: a search admitted and never settled stops counting as in flight after
//   REDISCOVERY_IN_FLIGHT_MS (it is then a failed, unused search, and its late settle is ignored),
//   so a settle that never comes cannot hold a watch for ever.
// The 24 hours count from a run's first search, so a daily job keeps its slot however long a run
// takes, and a clock that went back keeps a watch waiting.
//
// IN MEMORY IN THIS PR: memoryRediscoveryLedger holds the limit within one process run. The unit
// that wires the re-discovery job (P2-6a) is to back the same interface with a table; both methods
// are synchronous and each is one read-modify-write of one watch, so each fits one SQLite
// transaction. A search left in flight by a process that stopped ends by R5.
import type { SearchPurpose } from './types.ts';

/** R1 and R3: a run's searches, and the hold of a used run, last this long from its first. */
export const REDISCOVERY_INTERVAL_MS = 86_400_000;
/** R1: the most searches one re-discovery run makes (S§5.6 step 2 makes two). */
export const MAX_REDISCOVERY_CALLS = 4;
/** R4: the most searches one watch makes in a 24 h window, whatever fails. */
export const MAX_REDISCOVERY_SEARCHES_PER_DAY = 8;
/** R5: a search not settled this long after it was admitted is a failed, unused search. */
export const REDISCOVERY_IN_FLIGHT_MS = 600_000;
/** A run is forgotten this long after its first search (no rule looks back further). */
const FORGET_AFTER_MS = 8 * REDISCOVERY_INTERVAL_MS;

/** A run id: 1 to 64 of `A-Z a-z 0-9 . _ : -`. */
const RUN_ID = /^[A-Za-z0-9._:-]{1,64}$/;

/**
 * Whether one search of a run may start:
 * - `admitted`: it may, and the ledger counts it in flight until `settle` (or R5);
 * - `held`: another run of the watch holds it (R2, R3), or the watch made its 8 searches (R4);
 * - `run_cap`: this run made its MAX_REDISCOVERY_CALLS searches in its 24 h (R1).
 */
export type RediscoveryAdmission = 'admitted' | 'held' | 'run_cap';

/** The re-discovery runs of each watch. Both methods are synchronous and atomic. */
export interface RediscoveryLedger {
  /** Admits one search of `runId` for `watchId` at `now` (epoch ms), or says why not. */
  admit(watchId: number, runId: string, now: number): RediscoveryAdmission;
  /**
   * One admitted search of `runId` ended at `now`; `used` when it ended `answered` or `empty`.
   * Called once per admitted search. A settle with no search of that run in flight is ignored.
   */
  settle(watchId: number, runId: string, used: boolean, now: number): void;
}

/** One run: a run id from its first search for 24 h (R1). */
interface Run {
  readonly runId: string;
  readonly firstAt: number;
  calls: number;
  /** When each search in flight was admitted, oldest first. */
  inFlight: number[];
  used: boolean;
}

interface Watch {
  /** Every run not yet forgotten, oldest first; a run id may have several (R1). */
  runs: Run[];
  /** R4's window: its first search and how many it holds. */
  windowStart: number | null;
  windowCount: number;
}

/** R5: drops the searches in flight for REDISCOVERY_IN_FLIGHT_MS or longer at `now`. */
function expire(watch: Watch, now: number): void {
  for (const run of watch.runs) {
    run.inFlight = run.inFlight.filter((at) => !(now - at >= REDISCOVERY_IN_FLIGHT_MS));
  }
}

/** A RediscoveryLedger in process memory. */
export function memoryRediscoveryLedger(): RediscoveryLedger {
  const watches = new Map<number, Watch>();
  return {
    admit(watchId, runId, now) {
      const watch = watches.get(watchId) ?? { runs: [], windowStart: null, windowCount: 0 };
      watches.set(watchId, watch);
      expire(watch, now);
      watch.runs = watch.runs.filter(
        (r) => r.inFlight.length > 0 || !(now - r.firstAt >= FORGET_AFTER_MS),
      );

      // R1: the run of this id, while its 24 h last or a search of it is in flight.
      const latest = watch.runs.findLast((r) => r.runId === runId);
      const run =
        latest !== undefined &&
        (now < latest.firstAt + REDISCOVERY_INTERVAL_MS || latest.inFlight.length > 0)
          ? latest
          : undefined;
      if (run !== undefined && run.calls >= MAX_REDISCOVERY_CALLS) return 'run_cap';
      for (const other of watch.runs) {
        if (other === run) continue;
        // R2.
        if (other.inFlight.length > 0) return 'held';
        // R3.
        if (other.used && now < other.firstAt + REDISCOVERY_INTERVAL_MS) return 'held';
      }
      // R4.
      const windowOpen =
        watch.windowStart !== null && now < watch.windowStart + REDISCOVERY_INTERVAL_MS;
      if (windowOpen && watch.windowCount >= MAX_REDISCOVERY_SEARCHES_PER_DAY) return 'held';

      if (!windowOpen) {
        watch.windowStart = now;
        watch.windowCount = 0;
      }
      watch.windowCount++;
      const admitted = run ?? { runId, firstAt: now, calls: 0, inFlight: [], used: false };
      if (run === undefined) watch.runs.push(admitted);
      admitted.calls++;
      admitted.inFlight.push(now);
      return 'admitted';
    },
    settle(watchId, runId, used, now) {
      const watch = watches.get(watchId);
      if (watch === undefined) return;
      expire(watch, now);
      const run = watch.runs.find((r) => r.runId === runId && r.inFlight.length > 0);
      if (run === undefined) return;
      run.inFlight.shift();
      if (used) run.used = true;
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
