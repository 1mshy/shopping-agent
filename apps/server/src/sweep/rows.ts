// The sweep's SQL side: the rows it reads and the transaction it writes in. Every read here is of
// tables other units own; the sweep writes price_observation, listing_title, listing, listing_check,
// store health, watch reference and lookup columns, and (through the outbox) notification_event and delivery.
import { isTrackingParameter } from '@agentic-dasher/core';
import { type Database, schema } from '@agentic-dasher/db';
import { type Condition, VariantPin, VariantsSeen } from '@agentic-dasher/shared';
import type { ListingRead, VariantSelector } from '@agentic-dasher/sources';
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gte,
  isNull,
  lte,
  or,
  type SQL,
  type SQLWrapper,
  sql,
} from 'drizzle-orm';
import { otherProductOf } from './other-product.ts';

export type ListingRow = typeof schema.listing.$inferSelect;
export type StoreRow = typeof schema.store.$inferSelect;
export type CheckRow = typeof schema.listingCheck.$inferSelect;
export type WatchRow = typeof schema.watch.$inferSelect;
export type WatchListingRow = typeof schema.watchListing.$inferSelect;
export type ObservationRow = typeof schema.priceObservation.$inferSelect;
/** Where an observation stands among its listing's: by time, then id. */
export type ReadPoint = Pick<ObservationRow, 'id' | 'observedAt'>;

/**
 * Runs `fn` in a `BEGIN IMMEDIATE` transaction: the write lock is taken before the first read, so
 * two writers on one database file (two sweeps, a sweep and a route) decide one after the other.
 * `fn` is synchronous, so nothing else in this process runs in between either.
 */
export function immediate<T>(db: Database, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  let result: T;
  try {
    result = fn();
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  db.exec('COMMIT');
  return result;
}

/**
 * The options of a listing's variant: what its reads send and every judgement of its product or
 * condition takes. A row can hold its link's tracking parameters as options, stored by an intake that
 * did not know them yet: they say nothing of the product and no page answers them, so they are left
 * out. Only what the address itself carries is: a shop can name an option of its own "Tag" or "Ref".
 *
 * The row stays as it is, and its verdicts are keyed by all it holds (identity.ts
 * `listingIdentityOf`, which does not use this). Of a name its link had twice a row holds the last
 * value only: one stored from `?athena=Red&athena=true` has no option left, and is read as the plain
 * product.
 */
export function optionsOf(
  listing: Pick<ListingRow, 'variant' | 'urlCanonical'>,
): Record<string, string> {
  const carried = URL.parse(listing.urlCanonical)?.searchParams;
  return Object.fromEntries(
    Object.entries(listing.variant).filter(
      ([name, value]) =>
        !isTrackingParameter(name, value) || carried?.getAll(name).includes(value) !== true,
    ),
  );
}

/**
 * The variant selector a listing's reads send (S§5.2 "Variant coupling"): its pinned variant
 * (migration 0008), else the options stored with it (`optionsOf`), else none (the URL alone selects,
 * and with several variants the reader may take the cheapest by default, which the check then pins).
 */
export function selectorOf(
  listing: Pick<ListingRow, 'variant' | 'variantPin' | 'urlCanonical'>,
): VariantSelector | null {
  const pin = pinOf(listing);
  if (pin !== null) return pin.selector;
  const options = optionsOf(listing);
  return Object.keys(options).length > 0 ? { options } : null;
}

/**
 * The failed checks a read may count towards giving up the person's currency (S§5.2 "Currency
 * steering"). None for a listing read without some of its stored options (`optionsOf`): its checks
 * failed for those options, which says nothing of the shop's currencies. It so never gives up while it
 * has no pin and no currency: a shop that refuses the steering itself, or its product endpoint,
 * leaves it unread, never in another currency. The back-off and the count shown go by
 * `consecutive_errors` itself.
 */
export function steeringFailuresOf(
  listing: Pick<ListingRow, 'variant' | 'variantPin' | 'urlCanonical' | 'consecutiveErrors'>,
): number {
  const left = Object.keys(optionsOf(listing)).length;
  const dropped = pinOf(listing) === null && left < Object.keys(listing.variant).length;
  return dropped ? 0 : listing.consecutiveErrors;
}

/** The pinned variant of a listing, or null when it has none (or an unreadable one). */
export function pinOf(listing: Pick<ListingRow, 'variantPin'>): VariantPin | null {
  const pin = VariantPin.safeParse(listing.variantPin);
  return pin.success ? pin.data : null;
}

/** The variants a listing's last read saw, or null when none was recorded (or it does not parse). */
export function variantsSeenOf(listing: Pick<ListingRow, 'variantsSeen'>): VariantsSeen | null {
  const seen = VariantsSeen.safeParse(listing.variantsSeen);
  return seen.success ? seen.data : null;
}

/** What a read saw of the product's variants, as `listing.variants_seen_json`; null for nothing. */
export function seenOf(read: ListingRead, observedAt: string): VariantsSeen | null {
  const v = read.variants;
  if (v === undefined || v.seen.length === 0) return null;
  const parsed = VariantsSeen.safeParse({
    observedAt,
    chosen: v.chosen?.key ?? null,
    seen: v.seen.map((s) => ({ key: s.key, label: s.label, selector: s.selector })),
  });
  return parsed.success ? parsed.data : null;
}

/**
 * What a read gave of its listing, for the observation about to be written (migration 0016): the
 * condition, `unknown` when it gave none, which says nothing of the page (it may state one this read
 * did not take), and the `listing_title` row of its title, written if it is new. The listing's own columns hold what it adopted, which may be older. Call it inside
 * the observation's transaction. It stays out of `buildObservationRecord`, whose refusal would lose
 * the observation: no title a page can state makes this one refuse.
 */
export function statedBy(
  db: Database,
  listingId: number,
  read: Pick<ListingRead, 'condition' | 'title'>,
): { readonly statedCondition: Condition; readonly statedTitleId: number | null } {
  const t = schema.listingTitle;
  const title = read.title?.trim().slice(0, 500);
  if (!title) return { statedCondition: read.condition, statedTitleId: null };
  // Compared by the database, which stores half a character (a lone surrogate) as U+FFFD.
  const known = db.orm
    .select({ id: t.id })
    .from(t)
    .where(and(eq(t.listingId, listingId), eq(t.title, title)))
    .get();
  const row = known ?? db.orm.insert(t).values({ listingId, title }).returning({ id: t.id }).get();
  return { statedCondition: read.condition, statedTitleId: row.id };
}

/**
 * The one predicate of the watch path over `price_observation` (S§5.6, S§5.8; migration 0012):
 * the sweep's observations only. An observation a search run made (`origin` = `search`) is never a
 * price that the sweep resumes, an alert rule decides or confirms on, a reference counts, or a
 * watch shows as its read. Every query that reads the table for a watch, the sweep or an alert
 * uses it; the one exception is the gone rule's proof that a store's product endpoint answers
 * (check.ts `endpointAnsweredSince`). `origin` is the column, or an aliased one in raw SQL.
 */
export function sweepObservation(origin: SQLWrapper = schema.priceObservation.origin): SQL {
  return sql`${origin} is null`;
}

/** A watch is active when neither archived nor paused (S§4.2: the status is derived). */
const active = (w: typeof schema.watch) => and(isNull(w.archivedAt), isNull(w.pausedAt));

/**
 * The instant currency steering's give-up window runs from (S§5.2 "Currency steering"), as epoch
 * ms: when the sweep began following the listing, the earliest `watch_listing.tracked_since`
 * (migration 0014) among its tracked links whose watch is active. A search may have written the
 * listing days before a watch followed it, so `first_seen_at` is only the fallback, for a listing
 * none of whose such links has a time that parses. Undefined when that does not parse either: the
 * reader is never handed NaN.
 */
export function listingSinceOf(
  db: Database,
  listing: Pick<ListingRow, 'id' | 'firstSeenAt'>,
): number | undefined {
  const link = schema.watchListing;
  const w = schema.watch;
  const links = db.orm
    .select({ at: link.trackedSince })
    .from(link)
    .innerJoin(w, eq(w.id, link.watchId))
    .where(and(eq(link.listingId, listing.id), eq(link.role, 'tracked'), active(w)))
    .all();
  let earliest: number | undefined;
  for (const { at } of links) {
    const ms = at === null ? Number.NaN : Date.parse(at);
    if (Number.isFinite(ms) && (earliest === undefined || ms < earliest)) earliest = ms;
  }
  if (earliest !== undefined) return earliest;
  const first = Date.parse(listing.firstSeenAt);
  return Number.isFinite(first) ? first : undefined;
}

export function listingById(db: Database, id: number): ListingRow | undefined {
  return db.orm.select().from(schema.listing).where(eq(schema.listing.id, id)).get();
}

export function storeById(db: Database, id: number): StoreRow | undefined {
  return db.orm.select().from(schema.store).where(eq(schema.store.id, id)).get();
}

export function checkOf(db: Database, listingId: number): CheckRow | undefined {
  return db.orm
    .select()
    .from(schema.listingCheck)
    .where(eq(schema.listingCheck.listingId, listingId))
    .get();
}

export function watchById(db: Database, id: number): WatchRow | undefined {
  return db.orm.select().from(schema.watch).where(eq(schema.watch.id, id)).get();
}

export function observationById(db: Database, id: number): ObservationRow | undefined {
  return db.orm
    .select()
    .from(schema.priceObservation)
    .where(and(eq(schema.priceObservation.id, id), sweepObservation()))
    .get();
}

/** The active watches that follow the listing with role `tracked`, by id. */
export function activeTrackingWatchIds(db: Database, listingId: number): number[] {
  const { watch, watchListing } = schema;
  return db.orm
    .select({ id: watch.id })
    .from(watchListing)
    .innerJoin(watch, eq(watch.id, watchListing.watchId))
    .where(
      and(eq(watchListing.listingId, listingId), eq(watchListing.role, 'tracked'), active(watch)),
    )
    .orderBy(asc(watch.id))
    .all()
    .map((r) => r.id);
}

/** SQL: the listing (by its id column) is followed by at least one active watch with role tracked. */
export function trackedSql(listingIdColumn: typeof schema.listingCheck.listingId) {
  const { watch, watchListing } = schema;
  return sql`exists (select 1 from ${watchListing} join ${watch} on ${watch.id} = ${watchListing.watchId}
    where ${watchListing.listingId} = ${listingIdColumn} and ${watchListing.role} = 'tracked'
    and ${watch.archivedAt} is null and ${watch.pausedAt} is null)`;
}

export interface Member {
  readonly link: WatchListingRow;
  readonly listing: ListingRow;
  readonly store: StoreRow;
  readonly check: CheckRow | undefined;
}

/** The listings a watch follows with role `tracked`, with their store and check rows. */
export function trackedMembers(db: Database, watchId: number): Member[] {
  const { watchListing, listing, store, listingCheck } = schema;
  return db.orm
    .select({ link: watchListing, listing, store, check: listingCheck })
    .from(watchListing)
    .innerJoin(listing, eq(listing.id, watchListing.listingId))
    .innerJoin(store, eq(store.id, listing.storeId))
    .leftJoin(listingCheck, eq(listingCheck.listingId, listing.id))
    .where(and(eq(watchListing.watchId, watchId), eq(watchListing.role, 'tracked')))
    .orderBy(asc(listing.id))
    .all()
    .map((r) => ({
      link: r.link,
      listing: r.listing,
      store: r.store,
      check: r.check ?? undefined,
    }));
}

/**
 * Only what was read of the listing's own product: nothing of the time a person took another product
 * for it, once that word has ended (migration 0019, other-product.ts `apart`). Every query that judges
 * the listing by its reads, or shows one as how it stands now, uses it; the history and the chart
 * show every read.
 */
export function itsOwn(db: Database, listingId: number): SQL | undefined {
  const l = schema.listing;
  const row = db.orm
    .select({ otherProduct: l.otherProduct })
    .from(l)
    .where(eq(l.id, listingId))
    .get();
  const apart = row && otherProductOf(row)?.apart;
  return (
    apart && sql`${schema.priceObservation.observedAt} not between ${apart.from} and ${apart.to}`
  );
}

/**
 * When the last word for another product ended by itself: the time of the read that ended it. Null
 * where there was none, one holds, or the person took the last one back. Nothing is stored for it, so
 * that a build which does not know it loses nothing: `apart` ends a millisecond before that read
 * (other-product.ts `wordEnded`), and no read is made a millisecond after a take-back
 * (watches/service.ts `setProductNumber`).
 */
export function wordEndedAt(
  db: Database,
  listing: Pick<ListingRow, 'id' | 'otherProduct'>,
): string | null {
  const record = otherProductOf(listing);
  if (record?.apart === undefined || record.taken !== undefined) return null;
  const at = new Date(Date.parse(record.apart.to) + 1).toISOString();
  const o = schema.priceObservation;
  const read = db.orm
    .select({ id: o.id })
    .from(o)
    .where(and(eq(o.listingId, listing.id), eq(o.observedAt, at), sweepObservation()))
    .get();
  return read === undefined ? null : at;
}

/** Up to and including the observation `upTo` (by time, then id); every one without it. */
function until(upTo: ReadPoint | null): SQL | undefined {
  const o = schema.priceObservation;
  if (upTo === null) return undefined;
  return or(
    sql`${o.observedAt} < ${upTo.observedAt}`,
    and(eq(o.observedAt, upTo.observedAt), lte(o.id, upTo.id)),
  );
}

/**
 * A listing's observations from `sinceIso` up to and including `upTo` (by time, then id), the
 * `limit` most recent, returned oldest first.
 */
export function historyOf(
  db: Database,
  listingId: number,
  options: {
    readonly sinceIso: string;
    readonly upTo: ObservationRow | null;
    readonly limit: number;
  },
): ObservationRow[] {
  const o = schema.priceObservation;
  return db.orm
    .select()
    .from(o)
    .where(
      and(
        eq(o.listingId, listingId),
        gte(o.observedAt, options.sinceIso),
        until(options.upTo),
        sweepObservation(),
        itsOwn(db, listingId),
      ),
    )
    .orderBy(desc(o.observedAt), desc(o.id))
    .limit(options.limit)
    .all()
    .reverse();
}

/** The last out and first following in before this priced in-stock observation. Those two
 * observations are enough to recover the transition irrespective of the size of the history. */
export function stockTransitionBefore(
  db: Database,
  listingId: number,
  latest: ReadPoint,
): ObservationRow[] {
  const o = schema.priceObservation;
  // Both ranges must seek within the selected availability, including when it occurs rarely.
  const indexed = sql`${o} indexed by price_observation_stock_time_idx`;
  const before = and(
    sql`(${o.observedAt}, ${o.id}) < (${latest.observedAt}, ${latest.id})`,
    sweepObservation(),
    itsOwn(db, listingId),
  );
  const out = db.orm
    .select()
    .from(o)
    .where(
      eq(
        o.id,
        sql`(
    select id from ${indexed} where listing_id = ${listingId} and availability = 'out' and ${before}
    order by observed_at desc, id desc limit 1
  )`,
      ),
    )
    .get();
  if (!out) return [];
  const after = sql`(${o.observedAt}, ${o.id}) > (${out.observedAt}, ${out.id})`;
  const firstIn = db.orm
    .select()
    .from(o)
    .where(
      eq(
        o.id,
        sql`(
    select id from ${indexed} where listing_id = ${listingId} and availability = 'in' and ${after} and ${before}
    order by observed_at, id limit 1
  )`,
      ),
    )
    .get();
  return firstIn ? [out, firstIn] : [out];
}

/** The listing's latest observation (by time, then id), or undefined. */
export function latestObservation(db: Database, listingId: number): ObservationRow | undefined {
  const o = schema.priceObservation;
  return db.orm
    .select()
    .from(o)
    .where(and(eq(o.listingId, listingId), sweepObservation()))
    .orderBy(desc(o.observedAt), desc(o.id))
    .limit(1)
    .get();
}

/** The newest condition a read of the listing up to `upTo` stated (migration 0016), or null. */
export function newestStatedCondition(
  db: Database,
  listingId: number,
  upTo: ReadPoint | null,
): Condition | null {
  const o = schema.priceObservation;
  const row = db.orm
    .select({ stated: o.statedCondition })
    .from(o)
    .where(
      and(
        eq(o.listingId, listingId),
        sql`${o.statedCondition} <> 'unknown'`,
        until(upTo),
        sweepObservation(),
        itsOwn(db, listingId),
      ),
    )
    .orderBy(desc(o.observedAt), desc(o.id))
    .limit(1)
    .get();
  return row?.stated ?? null;
}

/** How many of the newest reads that gave either `newestReadNaming` looks at first. */
const NEAR = 20;

/**
 * The newest read of the listing that stated a condition, or gave a title that `names` one. The last
 * few are looked at first, and only their titles are judged. Only where none of those is it are all
 * the listing's titles judged, each once, and all its reads looked through, once.
 */
export function newestReadNaming(
  db: Database,
  listingId: number,
  names: (title: string) => boolean,
): ObservationRow | undefined {
  const o = schema.priceObservation;
  const t = schema.listingTitle;
  const own = and(eq(o.listingId, listingId), sweepObservation(), itsOwn(db, listingId));
  const stated = sql<number>`${o.statedCondition} <> 'unknown'`;
  const near = db.orm
    .select({ id: o.id, stated, title: t.title })
    .from(o)
    .leftJoin(t, eq(t.id, o.statedTitleId))
    .where(and(own, sql`(${stated} or ${o.statedTitleId} is not null)`))
    .orderBy(desc(o.observedAt), desc(o.id))
    .limit(NEAR)
    .all();
  const found = near.find((r) => r.stated || (r.title !== null && names(r.title)));
  if (found) return db.orm.select().from(o).where(eq(o.id, found.id)).get();
  if (near.length < NEAR) return undefined;
  const titles = db.orm.select().from(t).where(eq(t.listingId, listingId)).all();
  // Numbers of our own table, written out: there can be more than a statement binds.
  const naming = sql.raw(titles.flatMap((r) => (names(r.title) ? [r.id] : [])).join());
  return db.orm
    .select()
    .from(o)
    .where(and(own, sql`(${stated} or ${o.statedTitleId} in (${naming}))`))
    .orderBy(desc(o.observedAt), desc(o.id))
    .limit(1)
    .get();
}

/** The newest title a read of the listing up to `upTo` gave (migration 0016), or null. */
export function newestStatedTitle(
  db: Database,
  listingId: number,
  upTo: ReadPoint | null,
): string | null {
  const o = schema.priceObservation;
  const t = schema.listingTitle;
  const row = db.orm
    .select({ title: t.title })
    .from(o)
    .innerJoin(t, eq(t.id, o.statedTitleId))
    .where(and(eq(o.listingId, listingId), until(upTo), sweepObservation(), itsOwn(db, listingId)))
    .orderBy(desc(o.observedAt), desc(o.id))
    .limit(1)
    .get();
  return row?.title ?? null;
}

/**
 * Every title the sweep's stored reads of the listing gave (migration 0016), for own.ts. Not a
 * search's: it does not judge whose product it read, so it can store another one's title. Nor those of
 * another product's time (`itsOwn`).
 */
export function titlesOf(db: Database, listing: Pick<ListingRow, 'id'>): string[] {
  const o = schema.priceObservation;
  const t = schema.listingTitle;
  const bySweep = db.orm
    .select({ id: o.id })
    .from(o)
    .where(and(eq(o.statedTitleId, t.id), sweepObservation(), itsOwn(db, listing.id)));
  return db.orm
    .select({ title: t.title })
    .from(t)
    .where(and(eq(t.listingId, listing.id), exists(bySweep)))
    .all()
    .map((r) => r.title);
}

/** The latest observation of the listing that has an effective price in `currency`. */
export function latestPricedIn(
  db: Database,
  listingId: number,
  currency: string,
): ObservationRow | undefined {
  const o = schema.priceObservation;
  return db.orm
    .select()
    .from(o)
    .where(
      and(
        eq(o.listingId, listingId),
        sql`${o.currency} = ${currency}`,
        sql`${o.effective} is not null`,
        sweepObservation(),
        itsOwn(db, listingId),
      ),
    )
    .orderBy(desc(o.observedAt), desc(o.id))
    .limit(1)
    .get();
}

/**
 * The newest event of the watch and kind (by id), or undefined.
 */
export function latestEventOf(
  db: Database,
  watchId: number,
  kind: 'price_drop' | 'restock',
): typeof schema.notificationEvent.$inferSelect | undefined {
  const e = schema.notificationEvent;
  return db.orm
    .select()
    .from(e)
    .where(and(eq(e.watchId, watchId), eq(e.kind, kind)))
    .orderBy(desc(e.id))
    .limit(1)
    .get();
}
