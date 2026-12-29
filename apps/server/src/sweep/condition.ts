// Goods that are not new, for a watch (S§5.8 "Alert rules", P2-C2). A watch by name means new ones
// only, unless its name says otherwise: a listing the lookup found that says it is not new is held.
// It is followed, read and shown, and the price and restock rules send no alert of it, until the
// person asks for its alerts (`track`) or it no longer says so. Whether it is held is worked out from
// its rows as of a read, never stored. What the hold kept back is not told late: the restock rule
// notes on the link how far it passed over a held listing (`restock_held_through`, evaluate.ts), and
// the price rules judge the next read as they judge any.
import { askedConditionOf, statedConditionOf } from '@agentic-dasher/core';
import { type Database, schema } from '@agentic-dasher/db';
import type { Condition, NotNew } from '@agentic-dasher/shared';
import { and, eq } from 'drizzle-orm';
import { pageUrlOf } from './gone.ts';
import { askedOf, type ListingIdentityVerdict, readTitleOf } from './identity.ts';
import {
  type ListingRow,
  newestReadWith,
  newestStatedCondition,
  newestStatedTitle,
  type ObservationRow,
  pinOf,
  type ReadPoint,
  type WatchListingRow,
  type WatchRow,
} from './rows.ts';

const PAGE_SAYS: Readonly<Record<Condition, NotNew | null>> = {
  ...{ new: null, unknown: null, used: 'used' },
  ...{ open_box: 'open_box', refurbished: 'refurbished' },
  ...{ used_like_new: 'used', used_good: 'used', used_fair: 'used', for_parts: 'for_parts' },
};

/**
 * The condition a listing's page stated last, a read that stated none passed over. The listing's own
 * column, which keeps the first one stated (`used` only until another is), stands in only where no
 * read's statement is kept (those from before migration 0016). As of the read `upTo` when one is given.
 */
export function statedConditionAsOf(
  db: Database,
  listing: ListingRow,
  upTo: ReadPoint | null,
): Condition {
  // A read that states a condition gives it to a column that has none: `unknown` there, none has.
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
  const titles = [readTitleOf(listing), newestStatedTitle(db, listing.id, upTo)];
  const stated = statedConditionAsOf(db, listing, upTo);
  return pageSays(listing, stated, titles) ?? wordsOf(listing, titles);
}

/**
 * What a page's statement says when that is not new. Where a page says only "used", the app says the
 * word that the title and the variant's options give, by the order it has for a title with several
 * (`statedConditionOf`), and "used" only where they give none (owner, 2026-12-28): shops state "used"
 * of goods that their titles call open box.
 */
function pageSays(
  listing: ListingRow,
  stated: Condition,
  titles: readonly (string | null)[],
): NotNew | null {
  return (stated === 'used' ? wordsOf(listing, titles) : null) ?? PAGE_SAYS[stated];
}

/** The condition a listing's page stated last, "used" in the word the app says for it (`pageSays`). */
export function shownConditionOf(db: Database, listing: ListingRow): Condition {
  const stated = statedConditionAsOf(db, listing, null);
  return stated === 'used' ? (notNewOf(db, listing, null) ?? stated) : stated;
}

/** What the words of these titles and of the listing's variant say, when that is not new. */
function wordsOf(listing: ListingRow, titles: readonly (string | null)[]): NotNew | null {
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
 * What one read said of the condition itself: its page's when that is not new, else the words of the
 * title it gave and of the variant, else `new` where its page states that. Null where it said nothing:
 * an older read's condition is never put on it.
 */
export function conditionSaidBy(
  db: Database,
  listing: ListingRow,
  read: ObservationRow,
): NotNew | 'new' | null {
  const stated = read.statedCondition ?? 'unknown';
  const title = read.statedTitleId === null ? null : newestStatedTitle(db, listing.id, read);
  // Beside "used" the title stands that the listing had at that read, also where the read gave none.
  const beside = title ?? newestStatedTitle(db, listing.id, read) ?? readTitleOf(listing);
  return (
    pageSays(listing, stated, [beside]) ??
    wordsOf(listing, [title]) ??
    (stated === 'new' ? 'new' : null)
  );
}

/**
 * What the listing said last of its condition: by the newest read that said anything of it
 * (`conditionSaidBy`). Null where none did, though its stored title can. Not what holds it
 * (`notNewOf`): an older title that says refurbished counts there beside a later page that states new.
 */
export function conditionSaidLast(db: Database, listing: ListingRow): NotNew | 'new' | null {
  const stated = newestReadWith(db, listing.id, 'condition');
  const titled = newestReadWith(db, listing.id, 'title');
  const isLater = (a: ReadPoint, b: ReadPoint) =>
    a.observedAt === b.observedAt ? a.id > b.id : a.observedAt > b.observedAt;
  const reads = [stated, titled].filter((read) => read !== undefined);
  reads.sort((a, b) => (isLater(a, b) ? -1 : 1));
  for (const read of reads) {
    const said = conditionSaidBy(db, listing, read);
    if (said !== null) return said;
  }
  return null;
}

/**
 * Whether the watch asks for goods that are not new: its name has a word for them, or, for a link
 * watch (it has no name), the person's own page, which its replacements stand in for, was not new.
 * That page is the listing of it that they follow, and where they follow none any more (its page is
 * dead) the one they came to follow last: a variant they left for another does not speak for the one
 * they chose.
 */
function asksForNotNew(db: Database, watch: WatchRow): boolean {
  if (watch.kind !== 'product') return askedConditionOf(askedOf(watch).name ?? '') !== null;
  const { listing, watchListing: link } = schema;
  const page = pageUrlOf(watch.input);
  const own = db.orm
    .select({ listing, role: link.role, since: link.trackedSince })
    .from(link)
    .innerJoin(listing, eq(listing.id, link.listingId))
    .where(and(eq(link.watchId, watch.id), eq(link.addedBy, 'user')))
    .all()
    .filter((r) => pageUrlOf(r.listing.urlCanonical) === page);
  const followed = own.filter((r) => r.role === 'tracked');
  const last = own.reduce((at, r) => ((r.since ?? '') > at ? (r.since ?? '') : at), '');
  const speaks = followed.length > 0 ? followed : own.filter((r) => (r.since ?? '') === last);
  return speaks.some((r) => notNewOf(db, r.listing, null) !== null);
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
