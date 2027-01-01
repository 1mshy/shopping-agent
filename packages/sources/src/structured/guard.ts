// The last line of "readers never throw" (S§2.7): page text is data, and a reader bug on a strange
// page must end as a recorded failed read, not as an exception in a sweep. Every path that a page
// can reach is written not to throw, except to refuse a page past a bound (work.ts); this catches
// both, and says so in `detail`. A refused page is `too_much_work`: it was not read, so it cannot be
// said that it shows no price (P2-W3b). An error of a reader stays `no_price`, its detail says which.
//
// A page one method refused is refused by the methods after it too (JSON-LD, then microdata, then
// the meta tags): those often state only the first or the "from" price, and the data that would have
// contradicted them was not read. JSON-LD outranks the others and answers for itself.
import type { PageResponse } from '@agentic-dasher/fetch';
import type { ReadMethod } from '@agentic-dasher/shared';
import type { DocumentReading } from './product.ts';
import { bounded, PageRefusal, READ_STEPS } from './work.ts';

/** The pages a method refused, and why. */
const refused = new WeakMap<PageResponse, PageRefusal>();

export function guarded(
  method: ReadMethod,
  page: PageResponse,
  run: () => DocumentReading,
): DocumentReading {
  try {
    const before = method === 'json_ld' ? undefined : refused.get(page);
    if (before !== undefined) throw before;
    return bounded(READ_STEPS, run);
  } catch (error) {
    const tooMuch = error instanceof PageRefusal;
    if (tooMuch) refused.set(page, error);
    const message = error instanceof Error ? error.message.slice(0, 200) : 'unknown error';
    return {
      outcome: {
        kind: 'no_read',
        method,
        reason: tooMuch ? 'too_much_work' : 'no_price',
        detail: `the ${method} reader failed on this page: ${message}`,
        candidates: [],
        fetch: null,
      },
      unconfirmed: false,
    };
  }
}
