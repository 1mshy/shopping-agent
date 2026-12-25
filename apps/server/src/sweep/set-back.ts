// The next reads a clock set back left in the old hour (P2-S13b, S§5.8 "Per-listing scheduling").
//
// A listing's next read is its last read plus the interval. After an hour back both lie an hour
// ahead, and nothing was read until the clock had come there again. A listing whose last read is
// stamped after now is therefore due one interval from now at the latest. In true time that is
// never sooner than an interval after its last read, which was made before the set-back.
//
// Only the listing's own interval is counted anew. These keep their time:
//   - a listing with failed reads in a row (its back-off), or confirmed gone (its weekly re-read);
//   - one that waits for its host. A read that gave a price can store the host's opening as the
//     listing's next time, with no error counted (its product endpoint is walled while the page
//     answers, or a Retry-After was stated), and so does a read put off (check.ts 4c). Such a time
//     is further from the last read than the interval, and the host's own row still holds it.
// No row of a host, a delivery or a lookup is changed here: earlier could mean sent twice, or a
// shop asked before it allows.
import { type Database, schema } from '@agentic-dasher/db';
import { hostKey, parseTarget } from '@agentic-dasher/fetch';
import { and, eq, gt, inArray, isNull } from 'drizzle-orm';
import { iso } from './policy.ts';
import { immediate } from './rows.ts';

/** A stated pause is counted twice, by the pacer and then by the check, within one read's end. */
const SAME_PAUSE_MS = 1_000;

/**
 * When the listing's host opens again by its own rows, epoch ms: the later of its back-offs for the
 * kinds of page a check asks and its next start. 0 when it has none.
 */
function hostOpensAt(db: Database, url: string): number {
  const parsed = parseTarget(url);
  if (!parsed.ok) return 0;
  const host = hostKey(parsed.target);
  const { hostAccess, hostPacing } = schema;
  const backoffs = db.orm
    .select({ at: hostAccess.backoffUntil })
    .from(hostAccess)
    .where(and(eq(hostAccess.host, host), inArray(hostAccess.pageKind, ['api', 'product'])))
    .all();
  const starts = db.orm
    .select({ at: hostPacing.nextStartAt })
    .from(hostPacing)
    .where(eq(hostPacing.host, host))
    .all();
  return Math.max(
    0,
    ...[...backoffs, ...starts].map((r) => (r.at === null ? 0 : Date.parse(r.at))),
  );
}

/** Bounds the next reads left behind by a clock set back (see the header). None is made due. */
export function boundNextChecks(db: Database, nowMs: number, intervalMs: number): void {
  const bound = iso(nowMs + intervalMs);
  const { listing: l, listingCheck: lc } = schema;
  immediate(db, () => {
    const ahead = db.orm
      .select({ id: l.id, url: l.urlCanonical, next: lc.nextCheckAt, last: lc.lastReadAt })
      .from(lc)
      .innerJoin(l, eq(l.id, lc.listingId))
      .where(
        and(
          gt(lc.lastReadAt, iso(nowMs)),
          gt(lc.nextCheckAt, bound),
          eq(l.consecutiveErrors, 0),
          isNull(l.goneAt),
        ),
      )
      .all();
    for (const { id, url, next, last } of ahead) {
      const nextMs = Date.parse(next as string);
      const pastInterval = nextMs - Date.parse(last as string) > intervalMs;
      if (pastInterval && nextMs <= hostOpensAt(db, url) + SAME_PAUSE_MS) continue;
      db.orm.update(lc).set({ nextCheckAt: bound }).where(eq(lc.listingId, id)).run();
    }
  });
}
