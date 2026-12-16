// How the board follows a run's stream (S§5.6, S§5.12; P2-7a fix round 1): when it closes its
// source, when it lets the browser reconnect, and which read of the run it keeps.
import type { SearchRunResponse } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import {
  afterCancel,
  afterStreamError,
  canFollowAgain,
  ERRORS_BEFORE_GIVING_UP,
  latestOnly,
} from './follow.ts';
import { EMPTY_LIVE, type LiveState } from './live.ts';

const run = (status: string, ranked: boolean): SearchRunResponse =>
  ({
    id: 7,
    status,
    input: 'x',
    market: null,
    intent: null,
    coverage: null,
    result: ranked ? { kind: 'ranked', result: {}, rulesOnly: true, clarify: null } : null,
    createdAt: null,
    endedAt: null,
    cancelRequestedAt: null,
    refines: null,
  }) as SearchRunResponse;

describe('an error on the stream', () => {
  it('lets the browser reconnect while it retries, even on a run that has ended', () => {
    expect(afterStreamError(0, false)).toEqual({ errorsInRow: 1, close: null });
    expect(afterStreamError(3, false)).toEqual({ errorsInRow: 4, close: null });
  });

  it('gives up after 5 errors in a row with no message between them', () => {
    expect(ERRORS_BEFORE_GIVING_UP).toBe(5);
    expect(afterStreamError(4, false)).toEqual({ errorsInRow: 5, close: 'gave_up' });
  });

  it('closes when the browser was refused a reconnect (a 204, a 404, a 429)', () => {
    expect(afterStreamError(0, true)).toEqual({ errorsInRow: 1, close: 'refused' });
  });
});

describe('following again', () => {
  const ended: LiveState = {
    ...EMPTY_LIVE,
    end: { event: 'end', seq: 3, status: 'completed', coverage: { sources: [] } },
  };

  it('is offered when a stored result is held without the whole log, whatever the status', () => {
    for (const status of ['completed', 'cancelled', 'running']) {
      expect(canFollowAgain({ following: false, live: EMPTY_LIVE, run: run(status, true) })).toBe(
        true,
      );
    }
  });

  it('is offered for a run still going that is not followed', () => {
    expect(canFollowAgain({ following: false, live: EMPTY_LIVE, run: run('running', false) })).toBe(
      true,
    );
    expect(canFollowAgain({ following: false, live: EMPTY_LIVE, run: run('queued', false) })).toBe(
      true,
    );
  });

  it('is not offered while followed, once the whole log is held, or for an ended run with no result', () => {
    expect(canFollowAgain({ following: true, live: EMPTY_LIVE, run: run('completed', true) })).toBe(
      false,
    );
    expect(canFollowAgain({ following: false, live: ended, run: run('completed', true) })).toBe(
      false,
    );
    expect(canFollowAgain({ following: false, live: EMPTY_LIVE, run: run('failed', false) })).toBe(
      false,
    );
    expect(canFollowAgain({ following: false, live: EMPTY_LIVE, run: null })).toBe(false);
  });
});

describe('overlapping reads of the run', () => {
  it('applies an answer only when no later read has been applied', () => {
    const reads = latestOnly();
    const first = reads.issue();
    const second = reads.issue();
    expect(reads.apply(second)).toBe(true);
    expect(reads.apply(first)).toBe(false);
    const third = reads.issue();
    expect(reads.apply(third)).toBe(true);
  });
});

describe('a cancel', () => {
  it('applies the status the server answered', () => {
    expect(afterCancel(run('running', false), { ok: true, status: 'cancelled' })?.status).toBe(
      'cancelled',
    );
    expect(afterCancel(run('running', false), { ok: false, status: null })?.status).toBe('running');
    expect(afterCancel(null, { ok: true, status: 'cancelled' })).toBeNull();
  });
});
