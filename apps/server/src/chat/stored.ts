// The chat tools' lookups (S§5.7 "Chat tools"): read only, each within one profile. The listing table
// is shared by every profile, so a listing is a profile's own when a search of the profile found it
// or a watch of the profile follows it; any other id reads as one that does not exist.
import type { ResultRow } from '@agentic-dasher/core';
import { type Database, schema } from '@agentic-dasher/db';
import type { ListingCurrency, TrustTier } from '@agentic-dasher/shared';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { StoredResult } from '../search/types.ts';

export interface StoredListing {
  readonly id: number;
  readonly url: string;
  /** What the store calls it (page text); null until a read names it. */
  readonly title: string | null;
  readonly condition: string;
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

/** Stored listings by id. Not scoped: for ids that came from the profile's own rows. */
export function listingsById(
  db: Database,
  ids: readonly number[],
): ReadonlyMap<number, StoredListing> {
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
    .where(inArray(listing.id, [...ids]))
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

/** The newest search of the profile whose stored result holds the listing, with its row there. */
function foundBySearch(db: Database, profileId: number, listingId: number): OwnListing['found'] {
  const run = schema.searchRun;
  const holds = (path: string) =>
    sql`exists (select 1 from json_each(${run.result}, ${path}) e
      where json_extract(e.value, '$.listingId') = ${listingId})`;
  const newest = db.orm
    .select({ id: run.id, result: run.result })
    .from(run)
    .where(
      and(
        eq(run.profileId, profileId),
        sql`(${holds('$.result.groups.exact')} or ${holds('$.result.groups.substitute')}
          or ${holds('$.result.groups.used')} or ${holds('$.result.apart')})`,
      ),
    )
    .orderBy(desc(run.id))
    .limit(1)
    .get();
  const stored = newest?.result as StoredResult | undefined;
  if (newest === undefined || stored?.kind !== 'ranked') return null;
  const row = rowsOf(stored.result).find((r) => r.listingId === listingId);
  return row === undefined ? null : { searchId: newest.id, row };
}

/** A listing of this profile, or null: the same for another profile's and for none at all. */
export function ownListing(db: Database, profileId: number, listingId: number): OwnListing | null {
  const { watch, watchListing } = schema;
  const watchIds = db.orm
    .select({ id: watch.id })
    .from(watchListing)
    .innerJoin(watch, eq(watch.id, watchListing.watchId))
    .where(
      and(
        eq(watchListing.listingId, listingId),
        eq(watch.profileId, profileId),
        isNull(watch.archivedAt),
      ),
    )
    .orderBy(asc(watch.id))
    .all()
    .map((w) => w.id);
  const found = foundBySearch(db, profileId, listingId);
  if (found === null && watchIds.length === 0) return null;
  const listing = listingsById(db, [listingId]).get(listingId);
  return listing === undefined ? null : { listing, found, watchIds };
}

/** Whether the search is one of this profile's. */
export function ownSearch(db: Database, profileId: number, searchId: number): boolean {
  const run = schema.searchRun;
  return (
    db.orm
      .select({ id: run.id })
      .from(run)
      .where(and(eq(run.id, searchId), eq(run.profileId, profileId)))
      .get() !== undefined
  );
}
