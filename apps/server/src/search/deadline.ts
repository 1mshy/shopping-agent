// The shared deadline of one search (S§5.6: "a shared deadline object (40 s for reads)"), and the
// guard that keeps every request behind it. One AbortSignal fires at the deadline or at a cancel,
// whichever comes first; every arm and every read gets that signal and that deadline. Nothing is
// trusted to honour them: `race` stops waiting at the cut whatever the work does, and `guard`
// refuses to start a request once the run is cut, so no request starts after a cancel.
import { ABORT_CODE, type Fetcher, type FetcherResult } from '@agentic-dasher/fetch';
import type { Timers } from '../scheduler/time.ts';

export type CutReason = 'deadline' | 'cancelled';

/** What `race` returns when the run was cut before the work settled. */
export const CUT: unique symbol = Symbol('cut');
export type Cut = typeof CUT;

export interface Deadline {
  /** Epoch milliseconds. */
  readonly at: number;
  readonly signal: AbortSignal;
  /** Why the run was cut, or null while it runs. Reads the clock too: a late timer cannot stretch it. */
  cut(): CutReason | null;
  /** The cancel door: cuts the run now. */
  cancel(): void;
  /** The work's value, or CUT as soon as the run is cut; a throw passes through. */
  race<T>(work: Promise<T>): Promise<T | Cut>;
  /** The run has ended (or crashed): the timer goes, and it is cut, so nothing more starts. */
  dispose(): void;
}

export function createDeadline(now: () => number, timers: Timers, ms: number): Deadline {
  const at = now() + ms;
  const controller = new AbortController();
  let reason: CutReason | null = null;
  let handle: unknown = null;
  const stop = (why: CutReason) => {
    if (reason !== null) return;
    reason = why;
    if (handle !== null) timers.clearTimeout(handle);
    controller.abort(new DOMException(why, 'AbortError'));
  };
  handle = timers.setTimeout(() => stop('deadline'), Math.max(0, at - now()));
  const cut = () => {
    if (reason === null && now() >= at) stop('deadline');
    return reason;
  };
  return {
    at,
    signal: controller.signal,
    cut,
    cancel: () => stop('cancelled'),
    race<T>(work: Promise<T>): Promise<T | Cut> {
      if (cut() !== null) {
        work.catch(() => {});
        return Promise.resolve(CUT);
      }
      return new Promise<T | Cut>((resolve, reject) => {
        const onCut = () => resolve(CUT);
        controller.signal.addEventListener('abort', onCut, { once: true });
        work.then(
          (value) => {
            controller.signal.removeEventListener('abort', onCut);
            resolve(value);
          },
          (error: unknown) => {
            controller.signal.removeEventListener('abort', onCut);
            reject(error);
          },
        );
      });
    },
    dispose() {
      stop('cancelled');
    },
  };
}

/** A fetcher that starts no request once the run is cut: it answers "aborted" without asking. */
export function guardFetcher(fetcher: Fetcher, deadline: Deadline): Fetcher {
  return {
    get(request) {
      if (deadline.cut() !== null) {
        const aborted: FetcherResult = {
          outcome: { kind: 'network_error', rung: request.rung, code: ABORT_CODE },
          response: null,
          robots: null,
          closedUntil: null,
        };
        return Promise.resolve(aborted);
      }
      return fetcher.get(request);
    },
  };
}
