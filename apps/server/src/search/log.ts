// What a log record of the search path may say about an error (types.ts SearchLogRecord): its
// class name, never its message, which can carry a URL, a page's text or a provider's.
const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** The error's class name (`error.name`) when it is a plain identifier; else a fixed code. */
export function errorName(error: unknown): string {
  if (error instanceof Error) return NAME.test(error.name) ? error.name : 'Error';
  return 'non_error_thrown';
}
