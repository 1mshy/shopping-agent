// What a log record of the search path may say about an error (types.ts SearchLogRecord): the
// name of its class, never its message, nor an instance's own `name` (either can carry a URL, a
// page's text or a provider's).
const NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;

/**
 * The error's constructor's own name when it is an identifier of at most 64 characters, else
 * `Error`; `NonError` for anything thrown that is not an Error.
 */
export function errorName(error: unknown): string {
  if (!(error instanceof Error)) return 'NonError';
  const ctor: unknown = Object.getPrototypeOf(error)?.constructor;
  if (typeof ctor !== 'function') return 'Error';
  const own = Object.getOwnPropertyDescriptor(ctor, 'name')?.value;
  return typeof own === 'string' && NAME.test(own) ? own : 'Error';
}
