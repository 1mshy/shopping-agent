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
// A search's observation is marked as its own (`origin` = `search`, migration 0012): the watch path
// reads the sweep's observations only (sweep/rows.ts `sweepObservation`), so a search never alerts
// and never moves a baseline. On a listing a watch follows (any role, a watch not archived:
// `followedByWatch`, checked inside the write's own transaction) a search writes its observation
// (with the title it stated) and nothing else: the listing and store rows are the sweep's to adopt,
// pin and date.
import { RunStoreBusyError } from '@agentic-dasher/agent';
import { buildObservationRecord, type RankObservation } from '@agentic-dasher/core';
import { type Database, schema } from '@agentic-dasher/db';
import {
  type Condition,
  CoverageRecord,
  ListingCurrency,
  type SearchIntent,
  SearchOrigin,
  type SearchRunStatus,
  type TrustTier,
  VariantPin,
} from '@agentic-dasher/shared';
import type { ListingRead, Market, ReadRequest } from '@agentic-dasher/sources';
import { and, desc, eq, inArray, isNull, ne } from 'drizzle-orm';
import { marketPrefixOf } from '../directory/storefront.ts';
import { initialStoreTrust } from '../directory/trust.ts';
import { briefly, RUN_LOCK_WAIT_MS } from '../runs/tx.ts';
import {
  itsOwn,
  type ListingRow,
  type StoreRow,
  seenOf,
  selectorOf,
  statedBy,
} from '../sweep/rows.ts';
import { type EventLog, endAbandoned, loggedCoverage } from './events.ts';
import type { SearchRunView, StoredResult } from './types.ts';

const run = schema.searchRun;
export const iso = (ms: number) => new Date(Math.floor(ms)).toISOString();

/** The stored origin, or null when it is none this version knows (0015's CHECK holds no set). */
export const originOf = (stored: string): SearchOrigin | null =>
  SearchOrigin.safeParse(stored).data ?? null;

/** Saves a search before anything else (S§2.9). Throws RunStoreBusyError when locked. */
export function saveRun(
  db: Database,
  values: {
    readonly profileId: number;
    readonly input: string;
    readonly market: Market;
    readonly status: 'queued' | 'running';
    readonly deadlineMs: number;
    readonly at: string;
    /** The run this one refines (P2-6b): `search_run` has no column for it, so the budget says. */
    readonly refines?: number;
    readonly origin: SearchOrigin;
  },
): number {
  const origin = SearchOrigin.parse(values.origin);
  return briefly(
    db,
    () =>
      db.orm
        .insert(run)
        .values({
          profileId: values.profileId,
          intent: null,
          mode: 'fast',
          budget: {
            deadlineMs: values.deadlineMs,
            ...(values.refines === undefined ? {} : { refines: values.refines }),
          },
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
          origin,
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
 * When a running search that a person cancels was asked to stop, stored before its end is (P2-W4d),
 * so that it outlives the process. The first time stays. Best effort, and the one write here that
 * does not wait for the lock: where the database is busy or refuses it, the end writes it.
 */
export function storeCancel(db: Database, id: number, at: string): void {
  const write = () => {
    db.orm
      .update(run)
      .set({ cancelRequestedAt: at })
      .where(and(eq(run.id, id), isNull(run.endedAt), isNull(run.cancelRequestedAt)))
      .run();
  };
  try {
    briefly(db, write, 0);
  } catch {
    // The end writes it.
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
 * The record of a run with no cancel stored (P2-W4e): a shutdown, or the chat, stops a search as a
 * person's cancel does, and nothing stored tells which it was. What was under way is told as timed
 * out, as after any crash where no cancel is known of.
 */
const notStopped = (record: CoverageRecord): CoverageRecord => ({
  ...record,
  sources: record.sources.map(({ stopped, ...s }) => (stopped ? { ...s, timedOut: true } : s)),
});

/** The record an open run's row holds, or null where it has none or it cannot be read (damaged). */
function savedCoverage(db: Database, id: number): CoverageRecord | null {
  try {
    const row = db.orm.select({ coverage: run.coverage }).from(run).where(eq(run.id, id)).get();
    return CoverageRecord.safeParse(row?.coverage).data ?? null;
  } catch {
    return null;
  }
}

/**
 * At boot: every run still open was left by a process that died (one process runs searches). Each
 * ends `failed`, saying so, with an `end` after its events and the coverage its log holds, if it had
 * come that far. One whose cancel is stored keeps that time, and its record says what that stopped.
 *
 * Each in a transaction of its own, which reads no column it can do without (P2-W4f): a damaged row
 * is ended too, and one that cannot be ended is told to `notEnded`, stays open for the next try, and
 * keeps no other from its end. One that another process ended since it was listed keeps that end. A
 * locked database is waited for once: after that each of the rest is tried without a wait. Returns
 * how many were ended here.
 */
export function recoverRuns(
  db: Database,
  at: string,
  skip: ReadonlySet<number>,
  notEnded: (id: number, error: unknown) => void,
): number {
  const open = db.orm
    .select({
      id: run.id,
      profileId: run.profileId,
      createdAt: run.createdAt,
      cancelAt: run.cancelRequestedAt,
    })
    .from(run)
    .where(and(isNull(run.endedAt), inArray(run.status, ['queued', 'running'])))
    .all()
    .filter((r) => !skip.has(r.id));
  const result: StoredResult = {
    kind: 'failed',
    code: 'interrupted',
    detail: 'the process running this search ended before it did',
  };
  let ended = 0;
  let waitMs = RUN_LOCK_WAIT_MS;
  for (const { id, profileId, createdAt, cancelAt } of open) {
    try {
      const done = briefly(
        db,
        () => {
          const still = db.orm
            .select({ id: run.id })
            .from(run)
            .where(and(eq(run.id, id), isNull(run.endedAt)))
            .get();
          if (still === undefined) return false;
          const logged = loggedCoverage(db, id) ?? { sources: [] };
          const coverage =
            savedCoverage(db, id) ?? (cancelAt === null ? notStopped(logged) : logged);
          endAbandoned(db, id, profileId, coverage, at);
          db.orm
            .update(run)
            .set({
              status: 'failed',
              coverage,
              result,
              // Not before its start or its cancel, where the clock was set back since.
              endedAt: [createdAt ?? at, cancelAt ?? at].reduce((a, b) => (a < b ? b : a), at),
            })
            .where(eq(run.id, id))
            .run();
          return true;
        },
        waitMs,
      );
      if (done) ended += 1;
    } catch (error) {
      if (error instanceof RunStoreBusyError) waitMs = 0;
      notEnded(id, error);
    }
  }
  return ended;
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
    origin: originOf(r.origin),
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

/**
 * The condition of a listing whose read states none (S§5.6): the last one any of its reads stated, a
 * search's or the sweep's, the newest read first; where none stated one (or every read is older than
 * migration 0016, which left them NULL), the listing row's. The row's alone would not do: it is the
 * first condition adopted and keeps it, and on a followed listing a search adopts nothing. Reads only.
 */
function knownCondition(db: Database, l: ListingRow): Condition {
  const o = schema.priceObservation;
  const last = db.orm
    .select({ stated: o.statedCondition })
    .from(o)
    .where(and(eq(o.listingId, l.id), ne(o.statedCondition, 'unknown'), itsOwn(db, l.id)))
    .orderBy(desc(o.observedAt), desc(o.id))
    .limit(1)
    .get();
  return last?.stated ?? l.condition;
}

export interface SavedRead {
  readonly listingId: number;
  readonly storeId: number;
  readonly host: string;
  readonly trustTier: TrustTier;
  /** What this read stated; where it stated none, `knownCondition`. Not the listing row's. */
  readonly condition: Condition;
  readonly title: string;
  readonly observation: RankObservation & {
    readonly sticker: number | null;
    readonly taxIncluded: boolean | null;
    readonly readPath: ListingRead['method'];
    readonly rung: ListingRead['rung'];
  };
}

export type SaveOutcome =
  | { readonly kind: 'saved'; readonly saved: SavedRead }
  /** The read makes no observation (S§2.10: a failed read writes none); nothing was written. */
  | { readonly kind: 'refused'; readonly reason: 'variant_not_found' | 'not_a_record' };

/**
 * One read at a shop, written as the sweep writes one (S§5.8): the store if new (added after a
 * direct read, S§5.2), the listing if new, the observation (append-only), the fields a listing
 * adopts while unknown. A variant taken by default is pinned with a listing's first observation,
 * with a price or without, and refused on a listing that already has one, a search's or the
 * sweep's (S§5.2 "Pinned at the first read").
 *
 * It decides before it writes: what exists, whether a watch follows the listing, the default-
 * variant rule and the observation record; a read that makes no observation writes nothing. The
 * observation is written with origin `search` and what this read stated (`statedBy`, whose title may
 * be a new `listing_title` row). On a listing a watch follows, nothing else is written: no store or listing column is touched (no adoption, no pin, no `last_seen_at`, no
 * variants seen), and a read that took a variant by default while the listing has no pin is
 * refused (the sweep's own first read pins it).
 */
export function saveRead(db: Database, link: string, read: ListingRead, at: string): SaveOutcome {
  const { host, marketPrefix } = storefrontOf(link);
  return briefly(db, (): SaveOutcome => {
    // 1. Decide, reading only.
    const s0 = storeOf(db, link);
    const l0 = s0 === undefined ? undefined : listingOf(db, s0.id, link);
    const followed = l0 !== undefined && followedByWatch(db, l0.id);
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
      const base =
        c === null
          ? null
          : { by: 'default', key: c.key, selector: c.selector, label: c.label, named: c.named };
      // The read's options go with the pin when they fit the schema, as the sweep's own pin has
      // them (sweep/check.ts): a watch reads the condition of its goods from them (S§5.8).
      const withOptions =
        base === null || Object.keys(read.variant).length === 0
          ? null
          : VariantPin.safeParse({ ...base, options: read.variant });
      const parsed = withOptions?.success
        ? withOptions
        : base === null
          ? null
          : VariantPin.safeParse(base);
      if (followed || history || l0?.variantPin != null || !parsed?.success) {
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
        origin: 'search',
        ...statedBy(db, l.id, read),
      })
      .returning({ id: schema.priceObservation.id })
      .get().id;
    // A followed listing's row is the sweep's: nothing is adopted, pinned or dated here.
    const adopt: Partial<typeof schema.listing.$inferInsert> = {};
    if (!followed) {
      adopt.lastSeenAt = at;
      if (l.currency === 'unknown' && r.currency !== 'unknown') adopt.currency = r.currency;
      const open = l.condition === 'unknown' || l.condition === 'used';
      if (open && read.condition !== 'unknown') adopt.condition = read.condition;
      if (l.title === link && read.title?.trim()) adopt.title = title;
      if (pin !== null) adopt.variantPin = pin;
      const seen = seenOf(read, at);
      if (seen !== null) adopt.variantsSeen = seen;
      db.orm.update(schema.listing).set(adopt).where(eq(schema.listing.id, l.id)).run();
    }
    return {
      kind: 'saved',
      saved: {
        listingId: l.id,
        storeId: s.id,
        host: s.host,
        trustTier: s.trustTier,
        condition: read.condition === 'unknown' ? knownCondition(db, l) : read.condition,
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
