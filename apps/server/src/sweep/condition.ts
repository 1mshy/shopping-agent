// Goods that are not new, for a watch (S§5.8 "Alert rules", P2-C2). A watch by name means new ones
// only, unless its name says otherwise: a listing the lookup found that says it is not new is held.
// It is followed, read and shown, and the price and restock rules send no alert of it, until the
// person asks for its alerts (`track`) or it no longer says so. Whether it is held is worked out from
// its rows as of a read, never stored. What the hold kept back is not told late: the restock rule
// notes on the link how far it passed over a held listing (`restock_held_through`, evaluate.ts), and
// the price rules judge the next read as they judge any.
import { askedConditionOf, statedConditionOf, titleConditionOf } from '@agentic-dasher/core';
import { type Database, schema } from '@agentic-dasher/db';
import type { Condition, NotNew } from '@agentic-dasher/shared';
import { and, eq, inArray } from 'drizzle-orm';
import { pageUrlOf } from './gone.ts';
import { askedOf, type ListingIdentityVerdict, readTitleOf } from './identity.ts';
import { otherProductOf, refusedNumber } from './other-product.ts';
import {
  checkOf,
  type ListingRow,
  latestObservation,
  newestReadNaming,
  newestStatedCondition,
  newestStatedTitle,
  type ObservationRow,
  optionsOf,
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
    pin === null
      ? optionsOf(listing)
      : (pin.options ?? { ...optionsOf(listing), variant: pin.label });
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
 * What the listing said last of its condition: the word (`conditionSaidBy`, so for a page that states
 * only "used" the one its title had then) of its newest read that stated a condition or gave a title
 * that names one. Later reads that gave neither are passed over. Null where no read did, though the
 * listing's stored title or options can. Not what holds it (`notNewOf`): an older title that says
 * refurbished counts there beside a later page that states new.
 */
export function conditionSaidLast(db: Database, listing: ListingRow): NotNew | 'new' | null {
  const names = (title: string) => titleConditionOf(title) !== null;
  const read = newestReadNaming(db, listing.id, names);
  return read === undefined ? null : conditionSaidBy(db, listing, read);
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
 * and with it any whose ended card they tidied since they last began on a version (`askOnLeave`).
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
 * word, however they leave it, and so does one whose card had ended when they stop following it: they
 * tidy it, and do not turn from the version. It had where its page is confirmed gone, or where its last
 * read was refused as another product's (`refusedNumber`); a wall, a time-out, an outage or a redirect
 * to the home page names no other product. On a card they left before, only "Wrong match" says
 * anything: it ends that version's word, unless no other has one (one that is followed always has). In
 * the caller's transaction, before that write.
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
  if (others.every((r) => r.role !== 'tracked')) {
    endReturned(db, mine, others);
    return 1;
  }
  const { listing } = mine;
  const ended = listing.goneAt !== null || refusedNumber(listing, checkOf(db, listingId)) !== null;
  return action === 'exclude' && ended ? 1 : null;
}

type OwnRow = ReturnType<typeof ownPageOf>[number];

/**
 * The last version is left. One they tidied because the address named another product has no word any
 * more where this one's page was read well after that: the page was there again, and they did not go
 * back to it. So too where the page came back without the tidied version (S§5.8 "Known misses").
 */
function endReturned(db: Database, last: OwnRow, others: readonly OwnRow[]): void {
  const { watchListing } = schema;
  const read = latestObservation(db, last.listing.id)?.observedAt ?? '';
  const returned = others.filter(
    (r) => r.listing.goneAt === null && (otherProductOf(r.listing)?.refused?.at ?? read) < read,
  );
  const ids = returned.map((r) => r.linkId);
  db.orm.update(watchListing).set({ asks: null }).where(inArray(watchListing.id, ids)).run();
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
