// What the chat's controllers are given, so that a test can stand in for the server, the stream and
// the clock; and the small state holder they share with the components.
import { ApiFailure, openEventStream, request, streamStatus } from '../http.ts';
import { monotonicMs } from '../search/follow.ts';
import { t, type Worded, worded } from '../strings.ts';

export interface ChatDeps {
  readonly request: typeof request;
  readonly openStream: typeof openEventStream;
  readonly streamStatus: typeof streamStatus;
  /** A clock that never steps, ms. */
  readonly now: () => number;
  /** Asks the person a yes or no question. */
  readonly ask: (question: string) => boolean;
}

export const BROWSER_DEPS: ChatDeps = {
  request,
  openStream: openEventStream,
  streamStatus,
  now: monotonicMs,
  ask: (question) => window.confirm(question),
};

export const plain = (text: string): Worded => ({ text, code: null });

/** What went wrong with a request, in words; a send and a decision have words of their own. */
export function chatError(err: unknown): Worded {
  // An answer came and was not what this app reads.
  if (!(err instanceof ApiFailure)) return plain(t.chat.errorUnread);
  // The whole app goes to the sign-in form then (http.ts), which says the same.
  if (err.status === 401) return plain(t.sessionEnded);
  return worded(t.chat.error, err.code, t.chat.errorUnknown);
}

/**
 * What is known of a request that was to change something and was not answered as it should be:
 * `refused`: the server turned it down, so nothing was done; `failed`, `lost`, `unread`: it may have
 * been done. A 408 is a wait someone on the way gave up.
 */
export function fateOf(err: unknown): 'refused' | 'failed' | 'lost' | 'unread' {
  if (!(err instanceof ApiFailure)) return 'unread';
  if (err.status === 0) return 'lost';
  return err.status < 500 && err.status !== 408 ? 'refused' : 'failed';
}

/** Whether the server itself answered with this refusal, so that nothing was done. */
export const refusedWith = (err: unknown, code: string): boolean =>
  err instanceof ApiFailure && err.code === code;

/** A state and who listens to it, in the shape React's `useSyncExternalStore` takes. */
export class Held<T> {
  #state: T;
  readonly #listeners = new Set<() => void>();

  constructor(initial: T) {
    this.#state = initial;
  }

  readonly get = (): T => this.#state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  readonly set = (change: Partial<T>): void => {
    this.#state = { ...this.#state, ...change };
    for (const listener of [...this.#listeners]) listener();
  };
}
