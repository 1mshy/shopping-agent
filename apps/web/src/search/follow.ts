// How the board follows a run's stream (S§5.6, S§5.12; P2-7a fix round 1), as plain decisions.
// The source is closed only on `end`, on unmount, when the
// browser was refused a reconnect (a 204, a 404, a 429: the source is then CLOSED), or after
// errors in a row with no message between them, at least ERRORS_BEFORE_GIVING_UP of them spanning
// at least GIVE_UP_AFTER_MS since the first (P2-7a-f1: the server's `retry` is 3 s, and a restart
// can take longer than five of them). An error on a run that has ended lets the browser
// reconnect, so a replay goes on from its last id. After a message the reducer refuses nothing more is
// taken from the stream but its `end`, at which the run is read again (P2-W4).
import type { CancelSearchResponse, SearchRunResponse } from '@agentic-dasher/shared';
import type { Worded } from '../strings.ts';
import { ENDED } from './board.ts';
import type { LiveState } from './live.ts';

export const ERRORS_BEFORE_GIVING_UP = 5;
export const GIVE_UP_AFTER_MS = 60_000;

/** The errors in a row since the last message: how many, and when the first came. */
export interface StreamErrors {
  readonly count: number;
  readonly sinceMs: number | null;
}

/** No error since the last message (also what a message resets the row to). */
export const NO_ERRORS: StreamErrors = { count: 0, sinceMs: null };

/**
 * The clock the give-up rule reads: monotonic, so a wall clock stepped forward or back (a sync, a
 * sleep) neither gives up early nor never (P2-7a-f1 fix round).
 */
export function monotonicMs(): number {
  return performance.now();
}

/** After an error at `nowMs` (from `monotonicMs`): the row so far, and whether (and why) to close the source. */
export function afterStreamError(
  errors: StreamErrors,
  closed: boolean,
  nowMs: number,
): { row: StreamErrors; close: 'refused' | 'gave_up' | null } {
  const row = { count: errors.count + 1, sinceMs: errors.sinceMs ?? nowMs };
  if (closed) return { row, close: 'refused' };
  const gaveUp = row.count >= ERRORS_BEFORE_GIVING_UP && nowMs - row.sinceMs >= GIVE_UP_AFTER_MS;
  return { row, close: gaveUp ? 'gave_up' : null };
}

/**
 * Whether to offer "follow again": not while followed; for a stored result held without the whole
 * log (its stream-only details are missing), whatever the status; or for a run still going.
 */
export function canFollowAgain(b: {
  following: boolean;
  live: LiveState;
  run: SearchRunResponse | null;
}): boolean {
  if (b.following || b.live.end !== null || b.run === null) return false;
  if (b.run.result?.kind === 'ranked') return true;
  return b.run.status === 'running' || b.run.status === 'queued';
}

/**
 * The run as the board's reads have left it (P2-7a-f1): reads may overlap, and an answer, a
 * success or a failure, is applied only if no later read has been. An applied success clears the
 * read's failure; an applied failure keeps the run already shown.
 */
export interface Reads {
  readonly issued: number;
  readonly applied: number;
  readonly run: SearchRunResponse | null;
  /** The last applied read's failure in words; null once a later read succeeded. */
  readonly error: Worded | null;
  readonly notFound: boolean;
}

export type ReadAnswer =
  | { readonly ok: true; readonly run: SearchRunResponse }
  | { readonly ok: false; readonly error: Worded; readonly notFound: boolean };

export const NO_READS: Reads = { issued: 0, applied: 0, run: null, error: null, notFound: false };

/** A read is sent: its number is the result's `issued`. */
export function issueRead(r: Reads): Reads {
  return { ...r, issued: r.issued + 1 };
}

/** The answer to read `n`; the same state when a later read has been applied. */
export function readAnswered(r: Reads, n: number, answer: ReadAnswer): Reads {
  if (n <= r.applied) return r;
  return answer.ok
    ? { ...r, applied: n, run: answer.run, error: null, notFound: false }
    : { ...r, applied: n, error: answer.error, notFound: answer.notFound };
}

/**
 * A cancel is sent: it takes the next read number, like a read (P2-7a-f1 fix round). Its number
 * is the result's `issued`.
 */
export function cancelSent(r: Reads): Reads {
  return issueRead(r);
}

/**
 * The answer to the cancel numbered `n`: its status is applied to the run only if no later read
 * has been applied, and then any read sent before the cancel is ignored. It is not a read of the
 * whole run, so a read's failure stays. What the answer says to the person is not decided here.
 */
export function cancelAnswered(r: Reads, n: number, res: CancelSearchResponse): Reads {
  if (n <= r.applied) return r;
  return { ...r, applied: n, run: afterCancel(r.run, res) };
}

/**
 * Whether to read the run again once the cancel has answered (P2-7a-f2), from what the board knows
 * then: the cancel was sent unfollowed; the stream has stopped on `end` or a refused message by
 * now (the live ref, not the render that sent it); or the answer says the run has ended (the
 * stream may have stopped just before the click, and its own read lost to the cancel's number).
 * A run the cancel left going is not read: its stream brings `end`, and the read at `end`.
 */
export function readAfterCancel(b: {
  followedWhenSent: boolean;
  live: LiveState;
  res: CancelSearchResponse;
}): boolean {
  if (!b.followedWhenSent || b.live.end !== null || b.live.broken !== null) return true;
  const status = b.res.status ?? null;
  return status !== null && ENDED.has(status);
}

/** The run as the cancel's answer leaves it: its status, when the server gave one. */
export function afterCancel(
  run: SearchRunResponse | null,
  res: CancelSearchResponse,
): SearchRunResponse | null {
  if (run === null || res.status === null) return run;
  return { ...run, status: res.status };
}
