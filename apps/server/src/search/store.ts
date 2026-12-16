// This module's own writes: the `search_run` row (saved first, S§2.9; ended exactly once) and
// what a read at a shop leaves (store, listing, observation). Each of them is one synchronous
// BEGIN IMMEDIATE transaction that waits at most 250 ms for the lock (`briefly`, runs/tx.ts) and
// throws RunStoreBusyError when it did not get it: none is ever held across an await. (Not every
// write of the search path: the directory's fingerprint and the fetcher's pacing write on their
// own terms, in Phase 1 code.)
//
// Catalog-derived data cannot reach these tables through here: a row is written only for a read
// the shop answered with an observation (`saveRead`), from that read's own fields, and the result
// stored is the ranked rows of those observations.
//
// A listing a watch follows (any role, a watch not archived: S§5.8) is the sweep's alone: a search
// neither reads nor writes it (`followedListing`), and `saveRead` checks it again inside its own
// transaction, since a watch may start following the listing while the read is in flight.
import { RunStoreBusyError } from '@agentic-dasher/agent';
import { buildObservationRecord, type RankObservation } from '@agentic-dasher/core';
import { type Database, schema } from '@agentic-dasher/db';
import {
  type Condition,
  type CoverageRecord,
  ListingCurrency,
  type SearchIntent,
  type SearchRunStatus,
  type TrustTier,
  VariantPin,
} from '@agentic-dasher/shared';
import type { ListingRead, Market, ReadRequest } from '@agentic-dasher/sources';
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { marketPrefixOf } from '../directory/storefront.ts';
import { initialStoreTrust } from '../directory/trust.ts';
import { briefly } from '../runs/tx.ts';
import {
  type ListingRow,
  latestObservation,
  type ObservationRow,
  type StoreRow,
  seenOf,
  selectorOf,
} from '../sweep/rows.ts';
import { type EventLog, endAbandoned } from './events.ts';
import type { SearchRunView, StoredResult } from './types.ts';

const run = schema.searchRun;
export const iso = (ms: number) => new Date(Math.floor(ms)).toISOString();

/** Saves a person's search before anything else (S§2.9). Throws RunStoreBusyError when locked. */
export function saveRun(
  db: Database,
  values: {
    readonly profileId: number;
    readonly input: string;
    readonly market: Market;
    readonly status: 'queued' | 'running';
    readonly deadlineMs: number;
    readonly at: string;
  },
): number {
  return briefly(
    db,
    () =>
      db.orm
        .insert(run)
        .values({
          profileId: values.profileId,
          intent: null,
          mode: 'fast',
          budget: { deadlineMs: values.deadlineMs },
          status: values.status,
          coverage: null,
          result: null,
          runId: null,
          input: values.input,
          country: values.market.country,
          currency: values.market.currency,
          language: values.market.language,
          createdAt: values.at,
          endedAt: null,
          cancelRequestedAt: null,
        })
        .returning({ id: run.id })
        .get().id,
  );
}

/** A queued run starts, or its intent is known. Best effort: the end writes both again. */
export function updateOpenRun(
  db: Database,
  id: number,
  patch: { readonly status?: 'running'; readonly intent?: SearchIntent },
): boolean {
  try {
    briefly(db, () => {
      db.orm
        .update(run)
        .set(patch)
        .where(and(eq(run.id, id), isNull(run.endedAt)))
        .run();
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Ends a run: its row and its progress log's `end`, in one transaction. First with the events
 * still pending; when those cannot be written for a reason other than a locked database, the
 * `end` alone, numbered after the last event the database holds (as `endAbandoned` does), with
 * the run's real status and coverage. Throws RunStoreBusyError when locked, or whatever error the
 * second write met: the caller tries again.
 */
export function finishRun(
  db: Database,
  events: EventLog,
  end: {
    readonly id: number;
    readonly status: 'completed' | 'cancelled' | 'failed';
    readonly intent: SearchIntent | null;
    readonly coverage: CoverageRecord;
    readonly result: StoredResult;
    readonly cancelRequestedAt: string | null;
    readonly at: string;
  },
): void {
  const write = (alone: boolean) =>
    briefly(db, () => {
      events.endInside(end.status, end.coverage, { alone });
      db.orm
        .update(run)
        .set({
          status: end.status,
          ...(end.intent !== null ? { intent: end.intent } : {}),
          coverage: end.coverage,
          result: end.result,
          endedAt: end.at,
          ...(end.cancelRequestedAt !== null ? { cancelRequestedAt: end.cancelRequestedAt } : {}),
        })
        .where(and(eq(run.id, end.id), isNull(run.endedAt)))
        .run();
    });
  try {
    write(false);
    events.ended();
  } catch (error) {
    if (error instanceof RunStoreBusyError) throw error;
    write(true);
    events.ended({ alone: true });
  }
}

/**
 * At boot: every run still open was left by a process that died (one process runs searches). Each
 * ends `failed`, saying so, keeping the coverage it saved, with an `end` after its events.
 */
export function recoverRuns(db: Database, at: string, skip: ReadonlySet<number>): number {
  return briefly(db, () => {
    const open = db.orm
      .select()
      .from(run)
      .where(and(isNull(run.endedAt), inArray(run.status, ['queued', 'running'])))
      .all()
      .filter((r) => !skip.has(r.id));
    for (const r of open) {
      const coverage = (r.coverage as CoverageRecord | null) ?? { sources: [] };
      const result: StoredResult = {
        kind: 'failed',
        code: 'interrupted',
        detail: 'the process running this search ended before it did',
      };
      endAbandoned(db, r.id, r.profileId, coverage, at);
      db.orm
        .update(run)
        .set({
          status: 'failed',
          coverage,
          result,
          endedAt: at < (r.createdAt ?? at) ? r.createdAt : at,
        })
        .where(eq(run.id, r.id))
        .run();
    }
    return open.length;
  });
}

export function readRun(db: Database, id: number): SearchRunView | null {
  const r = db.orm.select().from(run).where(eq(run.id, id)).get();
  if (r === undefined) return null;
  return {
    id: r.id,
    status: r.status as SearchRunStatus,
    input: r.input,
    market:
      r.country !== null && r.currency !== null && r.language !== null
        ? { country: r.country, currency: r.currency, language: r.language }
        : null,
    intent: r.intent ?? null,
    coverage: (r.coverage as CoverageRecord | null) ?? null,
    result: (r.result as StoredResult | null) ?? null,
    createdAt: r.createdAt,
    endedAt: r.endedAt,
    cancelRequestedAt: r.cancelRequestedAt,
  };
}

/** The storefront part of a link: lower-case host, and its Shopify market prefix. */
export function storefrontOf(link: string): { host: string; marketPrefix: string } {
  const url = new URL(link);
  return { host: url.hostname.toLowerCase(), marketPrefix: marketPrefixOf(url.pathname) };
}

function storeOf(db: Database, link: string): StoreRow | undefined {
  const { host, marketPrefix } = storefrontOf(link);
  return db.orm
    .select()
    .from(schema.store)
    .where(and(eq(schema.store.host, host), eq(schema.store.marketPrefix, marketPrefix)))
    .get();
}

function listingOf(db: Database, storeId: number, link: string): ListingRow | undefined {
  return db.orm
    .select()
    .from(schema.listing)
    .where(and(eq(schema.listing.storeId, storeId), eq(schema.listing.urlCanonical, link)))
    .get();
}

/**
 * Whether a watch that is not archived links the listing, in any role (S§4.2: a watch's status
 * is derived; active and paused alike). The same join the sweep makes for "every watch that
 * follows the listing" when it confirms a page gone (sweep/check.ts).
 */
export function followedByWatch(db: Database, listingId: number): boolean {
  const { watch, watchListing } = schema;
  return (
    db.orm
      .select({ watchId: watchListing.watchId })
      .from(watchListing)
      .innerJoin(watch, eq(watch.id, watchListing.watchId))
      .where(and(eq(watchListing.listingId, listingId), isNull(watch.archivedAt)))
      .limit(1)
      .get() !== undefined
  );
}

/** A listing a watch follows, as its rows hold it, with the sweep's latest observation of it. */
export interface FollowedListing {
  readonly listing: ListingRow;
  readonly store: StoreRow;
  /** The listing's latest observation (sweep/rows.ts `latestObservation`); null: never read. */
  readonly latest: ObservationRow | null;
}

function followedOf(db: Database, store: StoreRow, listing: ListingRow): FollowedListing | null {
  if (!followedByWatch(db, listing.id)) return null;
  return { listing, store, latest: latestObservation(db, listing.id) ?? null };
}

/** The listing at this link when a watch follows it; null otherwise. Reads only. */
export function followedListing(db: Database, link: string): FollowedListing | null {
  const s = storeOf(db, link);
  if (s === undefined) return null;
  const l = listingOf(db, s.id, link);
  return l === undefined ? null : followedOf(db, s, l);
}

/**
 * What the read of a link sends besides its URL, from the rows a past read or watch left: the
 * store's hints, the listing's pinned variant (a listing's history is one variant's, S§5.2) and its
 * adopted currency (S§2.2). Reads only.
 */
export function readHints(
  db: Database,
  link: string,
): Pick<ReadRequest, 'store' | 'variant' | 'listingCurrency' | 'failedChecks' | 'listingSince'> & {
  readonly storeId: number | null;
} {
  const s = storeOf(db, link);
  if (s === undefined) return { store: null, variant: null, storeId: null };
  const base = ListingCurrency.safeParse(s.baseCurrency);
  const store = {
    platform: s.platform,
    marketPrefix: s.marketPrefix,
    country: s.country,
    baseCurrency: base.success ? base.data : ('unknown' as const),
    locale: null,
  };
  const l = listingOf(db, s.id, link);
  if (l === undefined) return { store, variant: null, storeId: s.id };
  return {
    store,
    storeId: s.id,
    variant: selectorOf(l),
    listingCurrency: l.currency,
    failedChecks: l.consecutiveErrors,
    listingSince: Date.parse(l.firstSeenAt),
  };
}

export interface SavedRead {
  readonly listingId: number;
  readonly storeId: number;
  readonly host: string;
  readonly trustTier: TrustTier;
  readonly condition: Condition;
  readonly title: string;
  readonly observation: RankObservation & {
    readonly sticker: number | null;
    readonly taxIncluded: boolean | null;
    readonly readPath: ObservationRow['readPath'];
    /** A read's rung; a followed listing's observation may come from any rung the sweep used. */
    readonly rung: ObservationRow['rung'];
  };
}

export type SaveOutcome =
  | { readonly kind: 'saved'; readonly saved: SavedRead }
  /** The read makes no observation (S§2.10: a failed read writes none); nothing was written. */
  | { readonly kind: 'refused'; readonly reason: 'variant_not_found' | 'not_a_record' }
  /** A watch follows the listing now: the read is dropped and nothing was written. */
  | { readonly kind: 'followed'; readonly followed: FollowedListing };

/**
 * One read at a shop, written as the sweep writes one (S§5.8): the store if new (added after a
 * direct read, S§5.2), the listing if new, the observation (append-only), the fields a listing
 * adopts while unknown. A variant taken by default is pinned at a listing's first priced read and
 * refused on a listing that already has prices (S§5.2 "Pinned at the first read").
 *
 * It decides before it writes: what exists, whether a watch follows the listing, the default-
 * variant rule and the observation record; a read that makes no observation writes nothing.
 */
export function saveRead(db: Database, link: string, read: ListingRead, at: string): SaveOutcome {
  const { host, marketPrefix } = storefrontOf(link);
  return briefly(db, (): SaveOutcome => {
    // 1. Decide, reading only.
    const s0 = storeOf(db, link);
    const l0 = s0 === undefined ? undefined : listingOf(db, s0.id, link);
    if (s0 !== undefined && l0 !== undefined) {
      const followed = followedOf(db, s0, l0);
      if (followed !== null) return { kind: 'followed', followed };
    }
    const history =
      l0 !== undefined &&
      db.orm
        .select({ id: schema.priceObservation.id })
        .from(schema.priceObservation)
        .where(eq(schema.priceObservation.listingId, l0.id))
        .orderBy(desc(schema.priceObservation.id))
        .limit(1)
        .get() !== undefined;
    let pin: VariantPin | null = null;
    if (read.variants?.byDefault === true) {
      const c = read.variants.chosen;
      const parsed =
        c === null
          ? null
          : VariantPin.safeParse({
              by: 'default',
              key: c.key,
              selector: c.selector,
              label: c.label,
              named: c.named,
            });
      if (history || l0?.variantPin != null || !parsed?.success) {
        return { kind: 'refused', reason: 'variant_not_found' };
      }
      pin = parsed.data;
    }
    const record = buildObservationRecord({ ...read, observedAt: at });
    if (!record.ok) return { kind: 'refused', reason: 'not_a_record' };
    const r = record.value;
    const title = read.title?.trim().slice(0, 500) || link;

    // 2. Write: the store and the listing if new, the observation, what the listing adopts.
    let s = s0;
    if (s === undefined) {
      const trust = initialStoreTrust(db, host);
      db.orm
        .insert(schema.store)
        .values({
          host,
          marketPrefix,
          platform: 'unknown',
          platformEvidence: null,
          country: null,
          baseCurrency: 'unknown',
          markets: null,
          shipsTo: null,
          searchRoute: null,
          readRoute: null,
          identifiersOffered: null,
          isShop: 'unknown',
          trustTier: trust.tier,
          trustReasons: trust.reasons,
          source: 'read',
          fingerprintedAt: null,
          consecutiveErrors: 0,
          lastOkAt: null,
          lastErrorAt: null,
          lastError: null,
        })
        .onConflictDoNothing()
        .run();
      s = storeOf(db, link);
      if (s === undefined) throw new Error('the store was not written');
    }
    let l = l0;
    if (l === undefined) {
      db.orm
        .insert(schema.listing)
        .values({
          productId: null,
          storeId: s.id,
          channel: 'retail',
          urlCanonical: link,
          externalId: read.identifiers.externalId,
          sku: read.identifiers.sku,
          sellerId: null,
          sellerKind: 'first_party',
          condition: read.condition,
          currency: 'unknown',
          title,
          variant: {},
          trackable: true,
          firstSeenAt: at,
          lastSeenAt: at,
          goneAt: null,
          consecutiveErrors: 0,
        })
        .onConflictDoNothing()
        .run();
      l = listingOf(db, s.id, link);
      if (l === undefined) throw new Error('the listing was not written');
    }
    const observationId = db.orm
      .insert(schema.priceObservation)
      .values({
        listingId: l.id,
        observedAt: r.observedAt,
        currency: r.currency,
        sticker: r.sticker,
        referenceClaimed: r.referenceClaimed,
        coupon: r.coupon,
        memberPrice: r.memberPrice,
        shipping: r.shipping,
        shippingStatus: r.shippingStatus,
        tax: r.tax,
        taxIncluded: r.taxIncluded,
        dutyEstimate: r.dutyEstimate,
        unitPrice: r.unitPrice,
        unit: r.unit,
        effective: r.effective,
        landed: r.landed,
        missingComponents: r.missingComponents,
        availability: r.availability,
        readPath: r.readPath,
        rung: r.rung,
        rawCandidates: r.rawCandidates,
      })
      .returning({ id: schema.priceObservation.id })
      .get().id;
    const adopt: Partial<typeof schema.listing.$inferInsert> = { lastSeenAt: at };
    if (l.currency === 'unknown' && r.currency !== 'unknown') adopt.currency = r.currency;
    if (l.condition === 'unknown' && read.condition !== 'unknown') adopt.condition = read.condition;
    if (l.title === link && read.title?.trim()) adopt.title = title;
    if (pin !== null) adopt.variantPin = pin;
    const seen = seenOf(read, at);
    if (seen !== null) adopt.variantsSeen = seen;
    db.orm.update(schema.listing).set(adopt).where(eq(schema.listing.id, l.id)).run();
    return {
      kind: 'saved',
      saved: {
        listingId: l.id,
        storeId: s.id,
        host: s.host,
        trustTier: s.trustTier,
        condition: adopt.condition ?? l.condition,
        title: adopt.title ?? l.title,
        observation: {
          id: observationId,
          observedAt: r.observedAt,
          currency: r.currency,
          effective: r.effective,
          landed: r.landed,
          availability: r.availability,
          sticker: r.sticker,
          taxIncluded: r.taxIncluded,
          readPath: read.method,
          rung: read.rung,
        },
      },
    };
  });
}
