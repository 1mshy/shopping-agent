// The chat tools' lookups (S§5.7 "Chat tools"): read only, each within one profile. The listing table
// is shared by every profile, so a listing is a profile's own when a search of the profile found it
// or a watch of the profile follows it; any other id reads as one that does not exist. The tools get
// these functions (`storedReads`), not the database.
import type { ResultRow } from '@agentic-dasher/core';
import { type Database, schema } from '@agentic-dasher/db';
import {
  type Availability,
  type Condition,
  type ListingCurrency,
  MATCH_RELATIONS,
  type Money,
  type SearchRunStatus,
  type TrustTier,
} from '@agentic-dasher/shared';
import { and, asc, type Column, desc, eq, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import type { StoredResult } from '../search/types.ts';
import { itsOwn } from '../sweep/rows.ts';
import { type Searched, searchedBy } from './searched.ts';
import type { Starter } from './starters.ts';
import type { Made, Verdict } from './verdicts.ts';

export interface StoredListing {
  readonly id: number;
  readonly url: string;
  /** What the store calls it (page text); null until a read names it. */
  readonly title: string | null;
  /** The first one a read stated, which no later read changes: `lastStated` has the last. */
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
  if (ids.length === 0) return new Map();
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

const isId = (value: unknown) => Number.isSafeInteger(value) && (value as number) > 0;

/** Whether a stored value has what this version reads of a row. */
function isRow(value: unknown): boolean {
  if (!isRecord(value) || !isId(value.listingId)) return false;
  const { observationId, observedAt, price, relation } = value;
  return (
    (observationId === null || isId(observationId)) &&
    (observedAt === null || typeof observedAt === 'string') &&
    (price === null ||
      (isRecord(price) &&
        Number.isSafeInteger(price.amountMinor) &&
        typeof price.currency === 'string')) &&
    (MATCH_RELATIONS as readonly unknown[]).includes(relation)
  );
}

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
  if (!lists.every((list) => Array.isArray(list) && list.every(isRow))) return null;
  return rowsOf(stored.result as unknown as Parameters<typeof rowsOf>[0]);
}

/** One for each database: what is kept of its searches is kept once, whoever asks. */
const searched = new WeakMap<Database, Searched>();
function searchedOf(db: Database): Searched {
  const its = searched.get(db) ?? searchedBy(db, readableRows);
  searched.set(db, its);
  return its;
}

/**
 * For each listing, the newest search of the profile whose stored result holds it, with its row
 * there. The newest page of searches is read, once for all the listings; of one that none there
 * holds, what is kept of the searches says which does (searched.ts), and that one is read. When
 * `searchIds` is given those are read, and no other.
 */
function foundBySearches(
  db: Database,
  profileId: number,
  ids: readonly number[],
  searchIds?: readonly number[],
): ReadonlyMap<number, NonNullable<OwnListing['found']>> {
  const run = schema.searchRun;
  const within = searchIds && among(run.id, searchIds);
  const left = new Set(ids);
  const found = new Map<number, NonNullable<OwnListing['found']>>();
  let before: number | undefined;
  while (left.size > 0) {
    const older = before === undefined ? undefined : lt(run.id, before);
    const page = db.orm
      .select({ id: run.id, result: run.result })
      .from(run)
      .where(and(eq(run.profileId, profileId), isNotNull(run.result), older, within))
      .orderBy(desc(run.id))
      .limit(SEARCHES_PER_PAGE)
      .all();
    for (const { id: searchId, result } of page) {
      for (const row of readableRows(result) ?? []) {
        if (left.delete(row.listingId)) found.set(row.listingId, { searchId, row });
      }
    }
    if (page.length < SEARCHES_PER_PAGE) break;
    if (searchIds === undefined && left.size > 0) {
      const older = searchedOf(db).judged(profileId, [...left]);
      const newest = [...older.values()].flatMap(([first]) => (first ? [first.searchId] : []));
      for (const [id, its] of foundBySearches(db, profileId, [...left], newest)) found.set(id, its);
      break;
    }
    before = page.at(-1)?.id;
  }
  return found;
}

/** Those of the listings that are this profile's; another profile's is absent, as one of none. */
function ownListings(
  db: Database,
  profileId: number,
  ids: readonly number[],
  searchIds?: readonly number[],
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
  const found = foundBySearches(db, profileId, ids, searchIds);
  for (const [id, listing] of listingsById(db, [...found.keys(), ...watchIds.keys()])) {
    own.set(id, { listing, found: found.get(id) ?? null, watchIds: watchIds.get(id) ?? [] });
  }
  return own;
}

/** What a search made of a listing, and the read of it that its row holds. */
export interface Judgement extends Verdict, Made {
  readonly observationId: number | null;
}

/** A condition, and the read that stated it. */
export interface StatedCondition {
  readonly condition: Condition;
  /** Null where no such read is kept (those from before migration 0016). `bySearch`, else a watch's. */
  readonly read: {
    readonly id: number;
    readonly at: string;
    readonly bySearch: boolean;
  } | null;
}

/**
 * Of each of these listings the condition a read stated last, a search's read or a watch's and
 * whoever's, one that stated none passed over; where no read's statement is kept the listing's own
 * column. All that the chat's model is told of a condition as of now is asked here.
 */
function lastStated(db: Database, ids: readonly number[]): ReadonlyMap<number, StatedCondition> {
  if (ids.length === 0) return new Map();
  const { listing, priceObservation: o } = schema;
  const own = ids.flatMap((id) => {
    const its = itsOwn(db, id);
    return its ? [sql` and (${listing.id} <> ${id} or ${its})`] : [];
  });
  // Inside the brackets `price_observation` is the inner one, which `itsOwn` then speaks of.
  const newest = sql`${o.id} = (
    select ${o.id} from ${o}
    where ${o.listingId} = ${listing.id} and ${o.statedCondition} <> 'unknown'${sql.join(own)}
    order by ${o.observedAt} desc, ${o.id} desc limit 1
  )`;
  const rows = db.orm
    .select({
      listingId: listing.id,
      first: listing.condition,
      last: o.statedCondition,
      id: o.id,
      at: o.observedAt,
      origin: o.origin,
    })
    .from(listing)
    .leftJoin(o, newest)
    .where(among(listing.id, ids))
    .all();
  return new Map(
    rows.map(({ listingId, first, last, id, at, origin }) => [
      listingId,
      last === null || id === null || at === null
        ? { condition: first, read: null }
        : { condition: last, read: { id, at, bySearch: origin === 'search' } },
    ]),
  );
}

/** One read of a listing, as its row holds it for good. */
export interface StoredObservation {
  readonly listingId: number;
  /** Null when it gave no price, or one in no known currency. */
  readonly price: Money | null;
  readonly readAt: string;
  readonly availability: Availability;
}

/** Observations by id. Not scoped: for ids that came from the profile's own rows. */
function observationsById(
  db: Database,
  ids: readonly number[],
): ReadonlyMap<number, StoredObservation> {
  if (ids.length === 0) return new Map();
  const o = schema.priceObservation;
  const rows = db.orm
    .select({
      id: o.id,
      listingId: o.listingId,
      readAt: o.observedAt,
      currency: o.currency,
      effective: o.effective,
      availability: o.availability,
    })
    .from(o)
    .where(among(o.id, ids))
    .all();
  return new Map(
    rows.map(({ id, currency, effective, ...read }) => {
      const known = effective !== null && currency !== 'unknown';
      return [id, { ...read, price: known ? { amountMinor: effective, currency } : null }];
    }),
  );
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

/** What a search looked for and what became of it: of its result only whether it holds a listing. */
export interface StoredSearch {
  readonly query: string | null;
  readonly status: SearchRunStatus;
  readonly foundNone: boolean;
}

/** Those of these searches that are the profile's. No result is read whole: it can be long. */
function searchesById(
  db: Database,
  profileId: number,
  ids: readonly number[],
): ReadonlyMap<number, StoredSearch> {
  if (ids.length === 0) return new Map();
  const run = schema.searchRun;
  // Null where the result has no such list, and so for a sum with one that is missing.
  const held = (list: string) => sql`json_array_length(${run.result}, ${`$.result.${list}`})`;
  const listings = sql<number | null>`${held('groups.exact')} + ${held('groups.substitute')}
    + ${held('groups.used')} + ${held('apart')}`;
  const rows = db.orm
    .select({ id: run.id, query: run.input, status: run.status, listings })
    .from(run)
    .where(and(eq(run.profileId, profileId), among(run.id, ids)))
    .all();
  return new Map(
    rows.map(({ id, listings, ...said }) => [id, { ...said, foundNone: listings === 0 }]),
  );
}

/**
 * Who started each of these searches of the profile's, as the chat's model is told it. Not `origin` alone:
 * that says whose words a search has, and one of the chat's that the person narrowed on the search page
 * keeps the chat's. Only that page narrows one (`refines`). One of an origin this version does not know
 * is absent, as one is that is not the profile's.
 */
function startersOf(
  db: Database,
  profileId: number,
  ids: readonly number[],
): ReadonlyMap<number, Starter> {
  if (ids.length === 0) return new Map();
  const run = schema.searchRun;
  const rows = db.orm
    .select({ id: run.id, origin: run.origin, budget: run.budget })
    .from(run)
    .where(and(eq(run.profileId, profileId), among(run.id, ids)))
    .all();
  return new Map(
    rows.flatMap(({ id, origin, budget }): (readonly [number, Starter])[] => {
      const refines = (budget as { refines?: unknown } | null | undefined)?.refines;
      if (origin === 'user' || refines != null) return [[id, 'the person']];
      return origin === 'chat' ? [[id, 'the chat']] : [];
    }),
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
  /**
   * Those followed by the profile's watches, or held by one of these searches of its own: no other
   * search is read, so one that only another search holds is absent.
   */
  readonly ownAmong: (
    profileId: number,
    ids: readonly number[],
    searchIds: readonly number[],
  ) => ReadonlyMap<number, StoredListing>;
  readonly ownsSearch: (profileId: number, searchId: number) => boolean;
  /** These searches, in one look: one that is not the profile's is absent. */
  readonly searches: (
    profileId: number,
    ids: readonly number[],
  ) => ReadonlyMap<number, StoredSearch>;
  /** What every search of the profile that holds one of these made of it, newest first. */
  readonly judged: (
    profileId: number,
    ids: readonly number[],
  ) => ReadonlyMap<number, readonly Judgement[]>;
  /** Who started each of these searches; one that is not the profile's is absent. */
  readonly starters: (
    profileId: number,
    searchIds: readonly number[],
  ) => ReadonlyMap<number, Starter>;
  // Of any id: a caller passes only ids from the profile's own rows (its search's result, its run).
  readonly listings: (ids: readonly number[]) => ReadonlyMap<number, StoredListing>;
  readonly observations: (ids: readonly number[]) => ReadonlyMap<number, StoredObservation>;
  readonly searchDeadlineMs: (searchId: number) => number | null;
  readonly lastStated: (ids: readonly number[]) => ReadonlyMap<number, StatedCondition>;
}

/** The lookups over a database, as the tools are given them. */
export function storedReads(db: Database): StoredReads {
  return {
    listing: (profileId, id) => ownListings(db, profileId, [id]).get(id) ?? null,
    ownListings: (profileId, ids) => ownListings(db, profileId, ids),
    ownAmong: (profileId, ids, searchIds) =>
      new Map([...ownListings(db, profileId, ids, searchIds)].map(([id, l]) => [id, l.listing])),
    listings: (ids) => listingsById(db, ids),
    observations: (ids) => observationsById(db, ids),
    ownsSearch: (profileId, searchId) => ownSearch(db, profileId, searchId),
    searches: (profileId, ids) => searchesById(db, profileId, ids),
    judged: (profileId, ids) => searchedOf(db).judged(profileId, ids),
    starters: (profileId, searchIds) => startersOf(db, profileId, searchIds),
    searchDeadlineMs: (searchId) => searchDeadlineMs(db, searchId),
    lastStated: (ids) => lastStated(db, ids),
  };
}
