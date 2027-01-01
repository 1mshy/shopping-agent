// The work one read of a page may cause (S§2.7 page text is data). The structured-data readers
// follow references and compare every variant with every other, so their work is not bounded by the
// page's length alone: they charge it here, in steps, and a read that spends its budget ends with a
// `PageRefusal`. The page is then not read, and the read says so. It is never read in part: a figure
// left out could be the cheaper offer or the variant asked for.
//
// The meter is one module-level counter because the readers are synchronous: a scope is entered and
// left within one call, and nothing awaits inside it. Outside a scope nothing is counted.

/**
 * Steps one reader may spend on one page. A step is about the work of reading one value; the
 * largest kept page spends under a hundredth of this.
 */
export const READ_STEPS = 10_000_000;

/** Why a page was not read ("the page was not read: …"). Turned into a failed read by guard.ts. */
export class PageRefusal extends Error {}

let left = Number.POSITIVE_INFINITY;

/** Charges `steps` to the read under way. Throws `PageRefusal` once its budget is spent. */
export function spend(steps: number): void {
  left -= steps;
  if (left < 0)
    throw new PageRefusal('the page was not read: its product data takes too many steps to read');
}

/** Runs `run` with at most `limit` steps, also charged to the scope around it. */
export function bounded<T>(limit: number, run: () => T): T {
  const outer = left;
  const granted = Math.min(limit, outer);
  left = granted;
  try {
    return run();
  } finally {
    left = outer - (granted - left);
  }
}
