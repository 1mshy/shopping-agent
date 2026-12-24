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
import { and, eq, inArray } from 'drizzle-orm';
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

/** Whether an address is of the page a link watch was made for; a watch by name was made for none. */
function isOwnPage(watch: WatchRow, url: string): boolean {
  return watch.kind === 'product' && pageUrlOf(url) === pageUrlOf(watch.input);
}

/** The listings of a link watch's own page that the person came to: one for each version of it. */
function ownPageOf(db: Database, watch: WatchRow) {
  const { listing, watchListing: link } = schema;
  return db.orm
    .select({ linkId: link.id, role: link.role, asks: link.asks, listing })
    .from(link)
    .innerJoin(listing, eq(listing.id, link.listingId))
    .where(and(eq(link.watchId, watch.id), eq(link.addedBy, 'user')))
    .all()
    .filter((r) => isOwnPage(watch, r.listing.urlCanonical));
}

/**
 * Whether the watch asks for goods that are not new: its name has a word for them, or, for a link
 * watch (it has no name), the person's own page, which its replacements stand in for, was not new.
 * The versions of that page they follow say so, one that is not new being enough. Where they follow
 * none any more, those whose link holds their word do (`watch_listing.asks`): the one they left last,
 * and with it any whose dead card they tidied since they last began on a version (`askOnLeave`).
 */
function asksForNotNew(db: Database, watch: WatchRow): boolean {
  if (watch.kind !== 'product') return askedConditionOf(askedOf(watch).name ?? '') !== null;
  const own = ownPageOf(db, watch);
  const followed = own.filter((r) => r.role === 'tracked');
  const speaks = followed.length > 0 ? followed : own.filter((r) => r.asks === 1);
  return speaks.some((r) => notNewOf(db, r.listing, null) !== null);
}

/**
 * The person follows a listing, or chooses it as the version on a card (`chosen`): what its link's
 * `asks` becomes, for the write that makes it followed. Undefined leaves it: a listing of another
 * page, or one they follow already. To begin on a version ends the word of every one they left. In
 * the caller's transaction, before that write.
 */
export function askOnFollow(
  db: Database,
  watch: WatchRow,
  listingId: number,
  chosen: boolean,
): 1 | undefined {
  const { listing, watchListing } = schema;
  const target = db.orm
    .select({ url: listing.urlCanonical })
    .from(listing)
    .where(eq(listing.id, listingId))
    .get();
  if (target === undefined || !isOwnPage(watch, target.url)) return undefined;
  const own = ownPageOf(db, watch);
  const followed = own.some((r) => r.listing.id === listingId && r.role === 'tracked');
  if (followed && !chosen) return undefined;
  const left = own.filter((r) => r.role !== 'tracked').map((r) => r.linkId);
  db.orm.update(watchListing).set({ asks: null }).where(inArray(watchListing.id, left)).run();
  return 1;
}

/**
 * The person stops following a listing, or calls it a wrong match: what its link's `asks` becomes,
 * for the write that leaves it. Undefined leaves it as it is. The last version they follow keeps its
 * word, however they leave it, and so does one whose page is confirmed gone when they stop following
 * it: they tidy a dead card, and do not turn from the version. On a card they left before, only
 * "Wrong match" says anything: it ends that version's word, unless no other has one (one that is
 * followed always has). In the caller's transaction, before that write.
 */
export function askOnLeave(
  db: Database,
  watch: WatchRow,
  listingId: number,
  action: 'exclude' | 'wrong_match',
): 1 | null | undefined {
  const own = ownPageOf(db, watch);
  const mine = own.find((r) => r.listing.id === listingId);
  if (mine === undefined) return undefined;
  const others = own.filter((r) => r !== mine);
  if (mine.role !== 'tracked')
    return action === 'wrong_match' && others.some((r) => r.asks === 1) ? null : undefined;
  const tidied = action === 'exclude' && mine.listing.goneAt !== null;
  return tidied || others.every((r) => r.role !== 'tracked') ? 1 : null;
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
