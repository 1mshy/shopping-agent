// How the board follows a run's stream (S§5.6, S§5.12; P2-7a fix round 1): when it closes its
// source, when it lets the browser reconnect, and which read of the run it keeps.
import type { SearchRunResponse } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import {
  afterCancel,
  afterStreamError,
  cancelAnswered,
  canFollowAgain,
  ERRORS_BEFORE_GIVING_UP,
  GIVE_UP_AFTER_MS,
  issueRead,
  NO_ERRORS,
  NO_READS,
  type Reads,
  readAnswered,
  type StreamErrors,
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
  /** Errors at the given seconds, from a fresh row; the last step's answer. */
  const errorsAt = (seconds: readonly number[], from: StreamErrors = NO_ERRORS) => {
    let row = from;
    let close: 'refused' | 'gave_up' | null = null;
    for (const sec of seconds) {
      const step = afterStreamError(row, false, sec * 1000);
      row = step.row;
      close = step.close;
    }
    return { row, close };
  };

  it('lets the browser reconnect while it retries, even on a run that has ended', () => {
    expect(afterStreamError(NO_ERRORS, false, 1000)).toEqual({
      row: { count: 1, sinceMs: 1000 },
      close: null,
    });
    expect(errorsAt([0, 3, 6, 9]).close).toBeNull();
  });

  it('keeps going after 5 errors in 15 s: a server restart can take longer', () => {
    expect(ERRORS_BEFORE_GIVING_UP).toBe(5);
    expect(GIVE_UP_AFTER_MS).toBe(60_000);
    expect(errorsAt([0, 3, 6, 9, 12, 15])).toEqual({
      row: { count: 6, sinceMs: 0 },
      close: null,
    });
  });

  it('gives up once errors in a row span 60 s since the first of them, and at least 5', () => {
    const seconds = Array.from({ length: 21 }, (_, i) => i * 3); // 0, 3, ... 60
    expect(errorsAt(seconds.slice(0, 20)).close).toBeNull(); // up to 57 s
    expect(errorsAt(seconds).close).toBe('gave_up'); // 60 s
    expect(errorsAt([...seconds.slice(0, 20), 61]).close).toBe('gave_up');
    // Errors spread over 61 s are not enough when there are fewer than 5 of them.
    expect(errorsAt([0, 20, 40, 61]).close).toBeNull();
    expect(errorsAt([0, 20, 40, 50, 61]).close).toBe('gave_up');
  });

  it('starts over after a message: both the count and the clock', () => {
    const before = errorsAt([0, 3, 6, 9, 12, 15, 30, 45]);
    expect(before.close).toBeNull();
    // A message comes at 50 s: the row is NO_ERRORS again; errors from 55 s to 70 s are 15 s.
    expect(errorsAt([55, 58, 61, 64, 67, 70], NO_ERRORS)).toEqual({
      row: { count: 6, sinceMs: 55_000 },
      close: null,
    });
  });

  it('closes at once when the browser was refused a reconnect (a 204, a 404, a 429)', () => {
    expect(afterStreamError(NO_ERRORS, true, 0).close).toBe('refused');
    expect(afterStreamError({ count: 1, sinceMs: 0 }, true, 1000).close).toBe('refused');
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

describe('a cancel', () => {
  it('applies the status the server answered', () => {
    expect(afterCancel(run('running', false), { ok: true, status: 'cancelled' })?.status).toBe(
      'cancelled',
    );
    expect(afterCancel(run('running', false), { ok: false, status: null })?.status).toBe('running');
    expect(afterCancel(null, { ok: true, status: 'cancelled' })).toBeNull();
  });
});

describe('reads of the run, their failures and a cancel (P2-7a-f1)', () => {
  const failed = { text: 'The server cannot be reached.', code: null };
  const notFound = { text: 'No such search.', code: null };
  const issue = (r: Reads) => {
    const next = issueRead(r);
    return { reads: next, n: next.issued };
  };

  it('ignores a failure at open once the read issued at `end` has been applied', () => {
    const open = issue(NO_READS);
    const atEnd = issue(open.reads);
    const applied = readAnswered(atEnd.reads, atEnd.n, { ok: true, run: run('completed', true) });
    const after = readAnswered(applied, open.n, { ok: false, error: failed, notFound: false });
    expect(after).toBe(applied);
    expect(after.error).toBeNull();
    expect(after.run?.status).toBe('completed');
  });

  it('a later success shows the result and clears the failure text', () => {
    const first = issue(NO_READS);
    const failedOnce = readAnswered(first.reads, first.n, {
      ok: false,
      error: failed,
      notFound: false,
    });
    expect(failedOnce.error).toEqual(failed);
    expect(failedOnce.run).toBeNull();
    const again = issue(failedOnce);
    const ok = readAnswered(again.reads, again.n, { ok: true, run: run('completed', true) });
    expect(ok.error).toBeNull();
    expect(ok.notFound).toBe(false);
    expect(ok.run?.status).toBe('completed');
  });

  it('keeps the run already shown when a later read fails', () => {
    const first = issue(NO_READS);
    const ok = readAnswered(first.reads, first.n, { ok: true, run: run('running', false) });
    const second = issue(ok);
    const bad = readAnswered(second.reads, second.n, {
      ok: false,
      error: notFound,
      notFound: true,
    });
    expect(bad.run?.status).toBe('running');
    expect(bad.error).toEqual(notFound);
    expect(bad.notFound).toBe(true);
  });

  it('ignores the older of two reads in flight when it answers last', () => {
    const older = issue(NO_READS);
    const newer = issue(older.reads);
    const applied = readAnswered(newer.reads, newer.n, { ok: true, run: run('completed', true) });
    expect(readAnswered(applied, older.n, { ok: true, run: run('running', false) })).toBe(applied);
    expect(
      readAnswered(applied, older.n, { ok: false, error: failed, notFound: false }).error,
    ).toBeNull();
  });

  it("counts a cancel's answer as a read issued when it arrives: an older read is ignored", () => {
    const opened = issue(NO_READS);
    const shown = readAnswered(opened.reads, opened.n, { ok: true, run: run('queued', false) });
    const inFlight = issue(shown); // issued before the cancel answers
    const cancelled = cancelAnswered(inFlight.reads, { ok: true, status: 'cancelled' });
    expect(cancelled.run?.status).toBe('cancelled');
    const stale = readAnswered(cancelled, inFlight.n, { ok: true, run: run('queued', false) });
    expect(stale.run?.status).toBe('cancelled');
    // A read issued after the cancel's answer is applied.
    const later = issue(cancelled);
    expect(
      readAnswered(later.reads, later.n, { ok: true, run: run('completed', true) }).run?.status,
    ).toBe('completed');
  });

  it("leaves a read failure in place on a cancel's answer (it is not a read of the whole run)", () => {
    const first = issue(NO_READS);
    const bad = readAnswered(first.reads, first.n, { ok: false, error: failed, notFound: false });
    const cancelled = cancelAnswered(bad, { ok: true, status: 'cancelled' });
    expect(cancelled.error).toEqual(failed);
    expect(cancelled.run).toBeNull();
  });
});
