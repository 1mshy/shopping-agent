// The one way the run records write (the store, the repair, the trim): a BEGIN IMMEDIATE
// transaction that waits at most RUN_LOCK_WAIT_MS for the write lock and always leaves the
// connection outside a transaction, whatever fails. Not the scheduler's `immediate()`
// (scheduler/store.ts), which does not roll back a COMMIT that fails.
import { RunStoreBusyError } from '@agentic-dasher/agent';
import type { Database } from '@agentic-dasher/db';
import { sql } from 'drizzle-orm';

/** How long a run-record write waits for the database's write lock. */
export const RUN_LOCK_WAIT_MS = 250;

function isBusy(error: unknown): boolean {
  for (let e: unknown = error; e instanceof Error; e = e.cause) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && code.startsWith('SQLITE_BUSY')) return true;
  }
  return false;
}

/**
 * Whether the connection is inside a transaction: better-sqlite3's `inTransaction`, read through
 * drizzle's `$client`; null when it cannot be read (then a rollback is tried anyway).
 */
function inTransaction(db: Database): boolean | null {
  const client = (db.orm as unknown as { $client?: { inTransaction?: unknown } }).$client;
  const state = client?.inTransaction;
  return typeof state === 'boolean' ? state : null;
}

/** After a failure: if the connection is still in a transaction, roll it back. Never throws. */
function leaveTransaction(db: Database): void {
  if (inTransaction(db) === false) return;
  try {
    db.exec('ROLLBACK');
  } catch {
    // The caller reports the original error, which is what went wrong.
  }
}

/**
 * Sets the connection's busy timeout back. After a failure (`quiet`) a restore that throws too is
 * dropped, so the original error is what the caller sees.
 */
function restoreTimeout(db: Database, before: number, quiet: boolean): void {
  try {
    db.exec(`PRAGMA busy_timeout = ${before}`);
  } catch (error) {
    if (!quiet) throw error;
  }
}

/**
 * Runs `fn` in a BEGIN IMMEDIATE transaction that waits at most RUN_LOCK_WAIT_MS for the write
 * lock. How the wait is bounded: the connection's busy timeout (5,000 ms, set in packages/db
 * open.ts) is read with `PRAGMA busy_timeout`, set to RUN_LOCK_WAIT_MS, and set back to what was
 * read once the transaction has committed or been rolled back. Reading, lowering, the transaction and restoring are one synchronous block
 * (better-sqlite3 is synchronous), so no other code uses the connection while its timeout is low.
 *
 * On any failure (the BEGIN, `fn`, or the COMMIT itself, as on a full disk or a deferred foreign key)
 * the connection is left outside a transaction: a rollback if it is still in one, and the original
 * error is what is thrown, even when the rollback fails too. A lock not obtained in time is a
 * RunStoreBusyError: nothing was written, and the write can be tried again.
 */
export function briefly<T>(db: Database, fn: () => T): T {
  const row = db.orm.get<{ timeout: number }>(sql`pragma busy_timeout`);
  const before = row?.timeout;
  if (!(typeof before === 'number' && Number.isSafeInteger(before) && before >= 0)) {
    throw new Error('run records: the connection has no busy timeout to restore');
  }
  db.exec(`PRAGMA busy_timeout = ${RUN_LOCK_WAIT_MS}`);
  let result: T;
  try {
    db.exec('BEGIN IMMEDIATE');
    result = fn();
    db.exec('COMMIT');
  } catch (error) {
    leaveTransaction(db);
    restoreTimeout(db, before, true);
    if (isBusy(error)) {
      throw new RunStoreBusyError(
        `the database was locked for more than ${RUN_LOCK_WAIT_MS} ms; nothing was written`,
        { cause: error },
      );
    }
    throw error;
  }
  restoreTimeout(db, before, false);
  return result;
}
