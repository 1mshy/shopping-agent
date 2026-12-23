// The chat tools' lookups (S§5.7 "Chat tools"): read only, each within one profile. The listing table
// is shared by every profile, so a listing is a profile's own when a search of the profile found it
// or a watch of the profile follows it; any other id reads as one that does not exist. The tools get
// these functions (`storedReads`), not the database.
import type { ResultRow } from '@agentic-dasher/core';
import { type Database, schema } from '@agentic-dasher/db';
import type { Condition, ListingCurrency, TrustTier } from '@agentic-dasher/shared';
import { and, asc, type Column, desc, eq, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import type { StoredResult } from '../search/types.ts';

export interface StoredListing {
  readonly id: number;
  readonly url: string;
  /** What the store calls it (page text); null until a read names it. */
  readonly title: string | null;
  readonly condition: Condition;
  readonly currency: ListingCurrency;
  readonly gone: boolean;
  readonly host: string;
  readonly marketPrefix: string;
  readonly trustTier: TrustTier;
}

export interface OwnListing {
  readonly listing: StoredListing;
  /** Its row in the profile's newest search that found it. */
  readonly found: { readonly searchId: number; readonly row: ResultRow } | null;
  /** The profile's watches that follow it (not archived), oldest first. */
  readonly watchIds: readonly number[];
}

/** Stored searches read at a time when listings are looked for in them. */
export const SEARCHES_PER_PAGE = 50;

/** As one parameter, so that no number of ids is too many for a statement. */
const among = (column: Column, ids: readonly number[]) =>
  sql`${column} in (select value from json_each(${JSON.stringify(ids)}))`;

/** Stored listings by id. Not scoped: for ids that came from the profile's own rows. */
function listingsById(db: Database, ids: readonly number[]): ReadonlyMap<number, StoredListing> {
  const { listing, store } = schema;
  const rows = db.orm
    .select({
      id: listing.id,
      url: listing.urlCanonical,
      title: listing.title,
      condition: listing.condition,
      currency: listing.currency,
      goneAt: listing.goneAt,
      host: store.host,
      marketPrefix: store.marketPrefix,
      trustTier: store.trustTier,
    })
    .from(listing)
    .innerJoin(store, eq(store.id, listing.storeId))
    .where(among(listing.id, ids))
    .all();
  return new Map(
    rows.map(({ goneAt, title, ...r }) => [
      r.id,
      // A listing no read has named yet carries its own address as its title: that is no name.
      { ...r, title: title === r.url || title === '' ? null : title, gone: goneAt !== null },
    ]),
  );
}

/** Every row of a ranked result, in the core's own order. */
export function rowsOf(result: Extract<StoredResult, { kind: 'ranked' }>['result']): ResultRow[] {
  const { groups, apart } = result;
  return [...groups.exact, ...groups.substitute, ...groups.used, ...apart];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/**
 * The rows of what a search stored, or null when that is no ranked result, or one not whole: a list
 * of rows missing, or something in one that is no row. A lookup passes such a search over, so that
 * one stored result this version cannot read hides no other.
 */
export function readableRows(stored: unknown): ResultRow[] | null {
  if (!isRecord(stored) || stored.kind !== 'ranked' || !isRecord(stored.result)) return null;
  const { groups, apart } = stored.result;
  if (!isRecord(groups)) return null;
  const lists = [groups.exact, groups.substitute, groups.used, apart];
  if (!lists.every((list) => Array.isArray(list) && list.every(isRecord))) return null;
  return rowsOf(stored.result as unknown as Parameters<typeof rowsOf>[0]);
}

/**
 * For each listing, the newest search of the profile whose stored result holds it, with its row
 * there. The searches are read newest first, once for all the listings, until each is found: one
 * that no search holds has every search of the profile read.
 */
function foundBySearches(
  db: Database,
  profileId: number,
  ids: readonly number[],
): ReadonlyMap<number, NonNullable<OwnListing['found']>> {
  const run = schema.searchRun;
  const left = new Set(ids);
  const found = new Map<number, NonNullable<OwnListing['found']>>();
  let before: number | undefined;
  while (left.size > 0) {
    const older = before === undefined ? undefined : lt(run.id, before);
    const page = db.orm
      .select({ id: run.id, result: run.result })
      .from(run)
      .where(and(eq(run.profileId, profileId), isNotNull(run.result), older))
      .orderBy(desc(run.id))
      .limit(SEARCHES_PER_PAGE)
      .all();
    for (const { id: searchId, result } of page) {
      for (const row of readableRows(result) ?? []) {
        if (left.delete(row.listingId)) found.set(row.listingId, { searchId, row });
      }
    }
    if (page.length < SEARCHES_PER_PAGE) break;
    before = page.at(-1)?.id;
  }
  return found;
}

/** Those of the listings that are this profile's; another profile's is absent, as one of none. */
function ownListings(
  db: Database,
  profileId: number,
  ids: readonly number[],
): ReadonlyMap<number, OwnListing> {
  const own = new Map<number, OwnListing>();
  if (ids.length === 0) return own;
  const { watch, watchListing } = schema;
  const watchIds = new Map<number, number[]>();
  const follows = db.orm
    .select({ id: watch.id, listingId: watchListing.listingId })
    .from(watchListing)
    .innerJoin(watch, eq(watch.id, watchListing.watchId))
    .where(
      and(
        among(watchListing.listingId, ids),
        eq(watch.profileId, profileId),
        isNull(watch.archivedAt),
      ),
    )
    .orderBy(asc(watch.id))
    .all();
  for (const { id, listingId } of follows) {
    watchIds.set(listingId, [...(watchIds.get(listingId) ?? []), id]);
  }
  const found = foundBySearches(db, profileId, ids);
  for (const [id, listing] of listingsById(db, [...found.keys(), ...watchIds.keys()])) {
    own.set(id, { listing, found: found.get(id) ?? null, watchIds: watchIds.get(id) ?? [] });
  }
  return own;
}

/** Whether the search is one of this profile's. */
function ownSearch(db: Database, profileId: number, searchId: number): boolean {
  const run = schema.searchRun;
  return (
    db.orm
      .select({ id: run.id })
      .from(run)
      .where(and(eq(run.id, searchId), eq(run.profileId, profileId)))
      .get() !== undefined
  );
}

/** The deadline a search was saved with, or null when its row does not say. */
function searchDeadlineMs(db: Database, searchId: number): number | null {
  const run = schema.searchRun;
  const row = db.orm.select({ budget: run.budget }).from(run).where(eq(run.id, searchId)).get();
  const ms = (row?.budget as { deadlineMs?: unknown } | null | undefined)?.deadlineMs;
  return typeof ms === 'number' ? ms : null;
}

export interface StoredReads {
  // Within the profile given.
  readonly listing: (profileId: number, listingId: number) => OwnListing | null;
  /** The same for many at once, for the price of one: those that are not the profile's are absent. */
  readonly ownListings: (
    profileId: number,
    ids: readonly number[],
  ) => ReadonlyMap<number, OwnListing>;
  readonly ownsSearch: (profileId: number, searchId: number) => boolean;
  // Of any id: a caller passes only ids from the profile's own rows (its search's result, its run).
  readonly listings: (ids: readonly number[]) => ReadonlyMap<number, StoredListing>;
  readonly searchDeadlineMs: (searchId: number) => number | null;
}

/** The lookups over a database, as the tools are given them. */
export function storedReads(db: Database): StoredReads {
  return {
    listing: (profileId, id) => ownListings(db, profileId, [id]).get(id) ?? null,
    ownListings: (profileId, ids) => ownListings(db, profileId, ids),
    listings: (ids) => listingsById(db, ids),
    ownsSearch: (profileId, searchId) => ownSearch(db, profileId, searchId),
    searchDeadlineMs: (searchId) => searchDeadlineMs(db, searchId),
  };
}
