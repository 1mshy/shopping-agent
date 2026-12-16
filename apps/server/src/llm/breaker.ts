// The per-endpoint circuit breaker (S§5.7 "Reliability"), persisted in the endpoint's row
// (migration 0010: consecutive_failures, last_failure_at, breaker_open_until), behind the
// interface the harness calls (`EndpointBreaker`, packages/agent run.ts). The harness decides what
// is evidence (a 429, a refusal, a bad request and a cancel are never reported); this counts what
// it reports. Writes go through `briefly`, so a locked database costs a model call at most 250 ms:
// a write that cannot get the lock is dropped and logged by code, and until a later write lands the
// breaker answers from what this process holds. State is in the row, so it survives a restart.
import { type EndpointBreaker, RunStoreBusyError } from '@agentic-dasher/agent';
import type { Database } from '@agentic-dasher/db';
import { eq } from 'drizzle-orm';
import { briefly } from '../runs/tx.ts';
import { iso, T } from './store.ts';

/** Consecutive failed calls that open the breaker (S§5.7). */
export const BREAKER_FAILURES = 3;
/** How long an open breaker refuses calls (S§5.7). */
export const BREAKER_OPEN_MS = 300_000;

interface State {
  readonly failures: number;
  readonly lastFailureAt: string | null;
  readonly openUntil: string | null;
}

export interface BreakerOptions {
  readonly db: Database;
  readonly endpointId: number;
  readonly now: () => number;
  readonly log: (line: string) => void;
}

export function persistedBreaker(options: BreakerOptions): EndpointBreaker {
  const { db, endpointId: id, now, log } = options;
  const select = (): State | null => {
    const row = db.orm
      .select({ f: T.consecutiveFailures, last: T.lastFailureAt, open: T.breakerOpenUntil })
      .from(T)
      .where(eq(T.id, id))
      .get();
    return row === undefined
      ? null
      : { failures: row.f ?? 0, lastFailureAt: row.last, openUntil: row.open };
  };
  let held: State = { failures: 0, lastFailureAt: null, openUntil: null };
  /** True while a write was dropped and none has landed since: the row is behind what is held. */
  let behind = false;

  const read = (): State => {
    if (behind) return held;
    try {
      held = select() ?? held;
    } catch {
      log(`llm: breaker_read_failed endpoint=${id}`);
    }
    return held;
  };
  read();

  const write = (next: (s: State) => State) => {
    try {
      briefly(db, () => {
        const s = next(select() ?? held);
        db.orm
          .update(T)
          .set({
            consecutiveFailures: s.failures,
            lastFailureAt: s.lastFailureAt,
            breakerOpenUntil: s.openUntil,
          })
          .where(eq(T.id, id))
          .run();
        held = s;
      });
      behind = false;
    } catch (error) {
      if (!(error instanceof RunStoreBusyError)) throw error;
      held = next(held);
      behind = true;
      log(`llm: breaker_write_dropped endpoint=${id}`);
    }
  };

  return {
    isOpen: () => {
      const s = read();
      return s.openUntil !== null && Date.parse(s.openUntil) > now();
    },
    recordSuccess: () => write((s) => ({ ...s, failures: 0, openUntil: null })),
    recordFailure: () =>
      write((s) => {
        const t = now();
        const failures = s.failures + 1;
        const open = s.openUntil !== null && Date.parse(s.openUntil) > t;
        if (open || failures < BREAKER_FAILURES) {
          return { failures, lastFailureAt: iso(t), openUntil: open ? s.openUntil : null };
        }
        log(`llm: breaker_opened endpoint=${id} failures=${failures}`);
        return { failures, lastFailureAt: iso(t), openUntil: iso(t + BREAKER_OPEN_MS) };
      }),
  };
}
