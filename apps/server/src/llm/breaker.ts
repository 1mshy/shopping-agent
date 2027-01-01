// The per-endpoint circuit breaker (S§5.7 "Reliability"), persisted in the endpoint's row
// (migration 0010: consecutive_failures, last_failure_at, breaker_open_until; 0022: worked_at, the
// last call that worked with none failed since, for the health job), behind the interface the
// harness calls (`EndpointBreaker`, packages/agent run.ts). The harness decides what is evidence (a
// 429, a refusal, a bad request and a cancel are never reported); this counts what it reports. Writes
// go through `briefly`, so a locked database costs a model call at most 250 ms: a write that cannot
// get the lock is dropped and logged by code, and until a later write lands the breaker answers from
// what this process holds. State is in the row, so it survives a restart.
//
// After the open window one trial call is let through, and the breaker reads open to every other
// caller while it is out; its failure opens the window again at once, its success closes the
// breaker. A trial that never reports (the harness reports nothing for a 429 or a cancel) frees the
// next one after BREAKER_TRIAL_MS, and one whose start is later than now (a clock stepped back) is
// over. A breaker belongs to the connection it was built for (the row's creation, wire, base URL,
// model and key): a report that arrives after any of them changed is dropped. The trial belongs to
// the connection too: the service holds one per connection and hands it to every served object it
// builds for it, so an edit that builds a second object (a rename) does not let a second trial out.
import { type EndpointBreaker, RunStoreBusyError } from '@agentic-dasher/agent';
import type { Database } from '@agentic-dasher/db';
import { eq } from 'drizzle-orm';
import { briefly } from '../runs/tx.ts';
import { type Connection, iso, sameConnection, T } from './store.ts';

/** Consecutive failed calls that open the breaker (S§5.7). */
export const BREAKER_FAILURES = 3;
/** How long an open breaker refuses calls (S§5.7). */
export const BREAKER_OPEN_MS = 300_000;
/**
 * How long the one trial call after the window holds the others back when it never reports: past
 * the fast search's and the chat's per-call limits (20 s, 90 s).
 */
export const BREAKER_TRIAL_MS = 120_000;

interface State {
  readonly failures: number;
  readonly lastFailureAt: string | null;
  readonly openUntil: string | null;
  readonly workedAt: string | null;
}

/** The trial call of one connection: when it started, or null while none is out. */
export interface Trial {
  startedAt: number | null;
}

export interface BreakerOptions {
  readonly db: Database;
  readonly endpointId: number;
  /** The connection the served object was built for. */
  readonly connection: Connection;
  /** The connection's trial, shared by every served object of the connection. */
  readonly trial: Trial;
  readonly now: () => number;
  readonly log: (line: string) => void;
}

/** The breaker as the harness calls it, and its window alone, for what must not take the trial. */
export interface PersistedBreaker extends EndpointBreaker {
  /** Whether it is within its open window. Asking this lets no trial call through. */
  windowOpen(): boolean;
}

export function persistedBreaker(options: BreakerOptions): PersistedBreaker {
  const { db, endpointId: id, now, log, connection, trial } = options;
  /** The row's breaker state, or null when the row is gone or is now another connection. */
  const select = (): State | null => {
    const row = db.orm
      .select({
        f: T.consecutiveFailures,
        last: T.lastFailureAt,
        open: T.breakerOpenUntil,
        worked: T.workedAt,
        createdAt: T.createdAt,
        wire: T.wire,
        baseUrl: T.baseUrl,
        modelId: T.modelId,
        authEnc: T.authEnc,
      })
      .from(T)
      .where(eq(T.id, id))
      .get();
    if (row === undefined || !sameConnection(row, connection)) return null;
    const { last: lastFailureAt, open: openUntil, worked: workedAt } = row;
    return { failures: row.f ?? 0, lastFailureAt, openUntil, workedAt };
  };
  let held: State = { failures: 0, lastFailureAt: null, openUntil: null, workedAt: null };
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
        const current = select();
        // Another connection now, or gone: this report is not about it.
        if (current === null) return;
        const s = next(current);
        db.orm
          .update(T)
          .set({
            consecutiveFailures: s.failures,
            lastFailureAt: s.lastFailureAt,
            breakerOpenUntil: s.openUntil,
            workedAt: s.workedAt,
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

  const windowOpen = (): boolean => {
    const t = now();
    const s = read();
    if (s.openUntil === null) return false;
    if (Date.parse(s.openUntil) > t + BREAKER_OPEN_MS) {
      // Further ahead than a window can be: the clock was stepped back. At most one window.
      const at = iso(t);
      write((x) => ({
        ...x,
        lastFailureAt: x.lastFailureAt !== null && x.lastFailureAt > at ? at : x.lastFailureAt,
        openUntil: iso(t + BREAKER_OPEN_MS),
      }));
      return true;
    }
    return Date.parse(s.openUntil) > t;
  };

  return {
    windowOpen,
    isOpen: () => {
      if (windowOpen()) return true;
      const t = now();
      if (held.failures < BREAKER_FAILURES) return false;
      // After the window: one trial call at a time, for every served object of the connection.
      const start = trial.startedAt;
      if (start !== null && start <= t && t < start + BREAKER_TRIAL_MS) return true;
      trial.startedAt = t;
      return false;
    },
    recordSuccess: () => {
      trial.startedAt = null;
      write((s) => ({ ...s, failures: 0, openUntil: null, workedAt: iso(now()) }));
    },
    recordFailure: () => {
      trial.startedAt = null;
      write((s) => {
        const t = now();
        const failures = s.failures + 1;
        const failed = { failures, lastFailureAt: iso(t), workedAt: null };
        const open = s.openUntil !== null && Date.parse(s.openUntil) > t;
        if (open || failures < BREAKER_FAILURES) {
          return { ...failed, openUntil: open ? s.openUntil : null };
        }
        log(`llm: breaker_opened endpoint=${id} failures=${failures}`);
        return { ...failed, openUntil: iso(t + BREAKER_OPEN_MS) };
      });
    },
  };
}
