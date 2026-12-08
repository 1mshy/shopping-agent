// Who may search the web (S§5.3: "Watch sweeps never call web search; watch re-discovery runs at
// most daily"). The caller states its purpose in every call (SearchPurpose): a user's search or one
// watch's re-discovery. There is no sweep purpose, and a call with any other purpose is refused.
//
// Enforced here: the purpose itself, and at most one re-discovery per watch in any 24 hours, through
// a RediscoveryLedger. The ledger in this module is in process memory, so the daily limit holds
// within one process run. Across a restart it is held by the scheduler, which runs re-discovery as a
// daily job (a missed slot runs once on resume, S§2 invariant 12), and by the 24-hour cache, which
// answers a repeated query of the same watch without a request; the server unit that wires the job
// may pass a ledger backed by its job history instead. That a sweep does not call web search at all
// is a rule for the code that runs sweeps: it has no purpose to state, and must not claim a user's.
import type { SearchPurpose } from './types.ts';

/** A watch is re-discovered at most once in this long. */
export const REDISCOVERY_INTERVAL_MS = 86_400_000;

/** When each watch was last re-discovered. */
export interface RediscoveryLedger {
  /** Epoch ms of the watch's last admitted re-discovery, or null. */
  last(watchId: number): number | null;
  record(watchId: number, at: number): void;
}

/** A RediscoveryLedger in process memory. */
export function memoryRediscoveryLedger(): RediscoveryLedger {
  const last = new Map<number, number>();
  return {
    last: (watchId) => last.get(watchId) ?? null,
    record(watchId, at) {
      last.set(watchId, at);
    },
  };
}

export type PurposeCheck =
  | { readonly ok: true; readonly watchId: number | null }
  | { readonly ok: false; readonly reason: 'purpose' | 'rediscovery_daily' };

/** Whether this purpose may search now. Records nothing (the caller records an admission). */
export function checkPurpose(
  purpose: SearchPurpose,
  ledger: RediscoveryLedger,
  now: number,
): PurposeCheck {
  if (typeof purpose !== 'object' || purpose === null) return { ok: false, reason: 'purpose' };
  if (purpose.kind === 'user_search') return { ok: true, watchId: null };
  if (purpose.kind === 'rediscovery') {
    const { watchId } = purpose;
    if (!Number.isSafeInteger(watchId) || watchId < 1) return { ok: false, reason: 'purpose' };
    const last = ledger.last(watchId);
    // A clock that went back keeps the watch waiting: never a second run inside 24 hours.
    if (last !== null && now - last < REDISCOVERY_INTERVAL_MS) {
      return { ok: false, reason: 'rediscovery_daily' };
    }
    return { ok: true, watchId };
  }
  return { ok: false, reason: 'purpose' };
}
