// How the board follows a run's stream (S§5.6, S§5.12; P2-7a fix round 1), as plain decisions.
// The source is closed only on `end`, on a message the reducer refuses, on unmount, when the
// browser was refused a reconnect (a 204, a 404, a 429: the source is then CLOSED), or after
// ERRORS_BEFORE_GIVING_UP errors in a row with no message between them. An error on a run that
// has ended lets the browser reconnect, so a replay goes on from its last id.
import type { CancelSearchResponse, SearchRunResponse } from '@agentic-dasher/shared';
import type { LiveState } from './live.ts';

export const ERRORS_BEFORE_GIVING_UP = 5;

/** After an error: the errors in a row so far, and whether (and why) to close the source. */
export function afterStreamError(
  errorsInRow: number,
  closed: boolean,
): { errorsInRow: number; close: 'refused' | 'gave_up' | null } {
  const n = errorsInRow + 1;
  if (closed) return { errorsInRow: n, close: 'refused' };
  return { errorsInRow: n, close: n >= ERRORS_BEFORE_GIVING_UP ? 'gave_up' : null };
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

/** Reads of the run that may overlap: an answer is applied only if no later one has been. */
export function latestOnly(): { issue(): number; apply(n: number): boolean } {
  let issued = 0;
  let applied = 0;
  return {
    issue: () => {
      issued += 1;
      return issued;
    },
    apply: (n) => {
      if (n <= applied) return false;
      applied = n;
      return true;
    },
  };
}

/** The run as the cancel's answer leaves it: its status, when the server gave one. */
export function afterCancel(
  run: SearchRunResponse | null,
  res: CancelSearchResponse,
): SearchRunResponse | null {
  if (run === null || res.status === null) return run;
  return { ...run, status: res.status };
}
