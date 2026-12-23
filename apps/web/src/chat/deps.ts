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
}

export const BROWSER_DEPS: ChatDeps = {
  request,
  openStream: openEventStream,
  streamStatus,
  now: monotonicMs,
};

/** A refusal or a network failure in words. */
export function chatError(err: unknown): Worded {
  const code = err instanceof ApiFailure ? err.code : 'network';
  return worded(t.chat.error, code, t.chat.errorUnknown);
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
