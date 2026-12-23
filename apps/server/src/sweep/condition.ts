// Goods that are not new, for a watch (S§5.8 "Alert rules", P2-C2). A watch by name means new ones
// only, unless its name says otherwise: a listing the lookup found that says it is not new is held.
// It is followed, read and shown, and the price and restock rules send no alert of it, until the
// person asks for its alerts (`track`) or it no longer says so. Nothing is stamped for a held alert:
// whether a listing is held, or was at an earlier read, is worked out from the stored rows, so what
// the hold kept back is not told late, and what comes after it is judged afresh.
import { statedConditionOf, titleConditionOf } from '@agentic-dasher/core';
import { type Database, schema } from '@agentic-dasher/db';
import type { Condition, NotNew } from '@agentic-dasher/shared';
import { and, eq } from 'drizzle-orm';
import { pageUrlOf } from './gone.ts';
import { askedOf, type ListingIdentityVerdict, readTitleOf } from './identity.ts';
import {
  type ListingRow,
  newestStatedCondition,
  newestStatedTitle,
  pinOf,
  type ReadPoint,
  type WatchListingRow,
  type WatchRow,
} from './rows.ts';

const PAGE_SAYS: Readonly<Record<Condition, NotNew | null>> = {
  ...{ new: null, unknown: null, open_box: 'open_box', refurbished: 'refurbished' },
  ...{ used_like_new: 'used', used_good: 'used', used_fair: 'used', for_parts: 'for_parts' },
};

/**
 * The condition a listing's page stated last, a read that stated none passed over. The listing's own
 * column, which keeps the first one stated, stands in only where no read's statement is kept (those
 * from before migration 0016). As of the read `upTo` when one is given.
 */
export function statedConditionAsOf(
  db: Database,
  listing: ListingRow,
  upTo: ReadPoint | null,
): Condition {
  // The first read that states a condition gives it to the column: `unknown` there, none has.
  if (listing.condition === 'unknown') return 'unknown';
  const stated = newestStatedCondition(db, listing.id, upTo);
  if (stated !== null) return stated;
  const later = upTo !== null && newestStatedCondition(db, listing.id, null) !== null;
  return later ? 'unknown' : listing.condition;
}

/**
 * What a listing says it is when it is not new, or null: by the condition its page stated last, else
 * by the words of its stored title, of the newest title a read gave and of its variant's options
 * (S§5.5 "Title signal"), which count beside a page that states new. As of the read `upTo` when one
 * is given.
 */
export function notNewOf(db: Database, listing: ListingRow, upTo: ReadPoint | null): NotNew | null {
  const page = PAGE_SAYS[statedConditionAsOf(db, listing, upTo)];
  if (page !== null) return page;
  const titles = [readTitleOf(listing), newestStatedTitle(db, listing.id, upTo)];
  const pin = pinOf(listing);
  // A pin whose options did not fit its schema still has the store's name for the variant.
  const options =
    pin === null ? listing.variant : (pin.options ?? { ...listing.variant, variant: pin.label });
  return statedConditionOf(
    titles.filter((title) => title !== null),
    options,
  );
}

/**
 * Whether the watch asks for goods that are not new: its name has a word for them, or, for a link
 * watch (it has no name), the person's own page, which its replacements stand in for, was not new.
 */
function asksForNotNew(db: Database, watch: WatchRow): boolean {
  if (watch.kind !== 'product') return titleConditionOf(askedOf(watch).name ?? '') !== null;
  const { listing, watchListing: link } = schema;
  const page = pageUrlOf(watch.input);
  return db.orm
    .select({ listing })
    .from(link)
    .innerJoin(listing, eq(listing.id, link.listingId))
    .where(and(eq(link.watchId, watch.id), eq(link.addedBy, 'user'), eq(link.role, 'tracked')))
    .all()
    .some((r) => pageUrlOf(r.listing.urlCanonical) === page && notNewOf(db, r.listing, null));
}

export interface HoldInput {
  readonly watch: WatchRow;
  readonly link: Pick<WatchListingRow, 'addedBy'>;
  readonly listing: ListingRow;
  readonly identity: ListingIdentityVerdict;
}

/** What a listing says it is, when that holds its alerts for the watch; null when nothing does. */
export function conditionHoldOf(
  db: Database,
  { watch, link, listing, identity }: HoldInput,
  upTo: ReadPoint | null,
): NotNew | null {
  if (link.addedBy !== 'discovery' || identity.by === 'person') return null;
  const says = notNewOf(db, listing, upTo);
  return says === null || asksForNotNew(db, watch) ? null : says;
}

/**
 * Whether the hold kept back what this earlier read of the listing showed: it said so then that it is
 * not new, and the person had not yet asked for its alerts. A return to stock from then is not news
 * once the hold ends, as one from before the restock rule was switched on is not.
 */
export function heldAtRead(
  db: Database,
  { watch, link, listing, identity }: HoldInput,
  read: ReadPoint,
): boolean {
  const before =
    identity.personAt === null
      ? link.addedBy === 'discovery'
      : read.observedAt <= identity.personAt && pinOf(listing)?.by !== 'person';
  return before && notNewOf(db, listing, read) !== null && !asksForNotNew(db, watch);
}
