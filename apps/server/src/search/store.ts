// The search path's own writes: the `search_run` row (saved first, S§2.9; ended exactly once) and
// what a read at a shop leaves (store, listing, observation). Every write is one synchronous
// BEGIN IMMEDIATE transaction that waits at most 250 ms for the lock (`briefly`, runs/tx.ts) and
// throws RunStoreBusyError when it did not get it: none is ever held across an await.
//
// Catalog-derived data cannot reach these tables through here: a row is written only for a read
// the shop answered with an observation (`saveRead`), from that read's own fields, and the result
// stored is the ranked rows of those observations.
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
import { seenOf, selectorOf } from '../sweep/rows.ts';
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

/** Ends a run: its row and its progress log's `end`, in one transaction. Throws when locked. */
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
  briefly(db, () => {
    events.endInside(end.status, end.coverage);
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
  const { host, marketPrefix } = storefrontOf(link);
  const s = db.orm
    .select()
    .from(schema.store)
    .where(and(eq(schema.store.host, host), eq(schema.store.marketPrefix, marketPrefix)))
    .get();
  if (s === undefined) return { store: null, variant: null, storeId: null };
  const base = ListingCurrency.safeParse(s.baseCurrency);
  const store = {
    platform: s.platform,
    marketPrefix: s.marketPrefix,
    country: s.country,
    baseCurrency: base.success ? base.data : ('unknown' as const),
    locale: null,
  };
  const l = db.orm
    .select()
    .from(schema.listing)
    .where(and(eq(schema.listing.storeId, s.id), eq(schema.listing.urlCanonical, link)))
    .get();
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
 * adopts while unknown. A variant taken by default is pinned at a listing's first priced read and
 * refused on a listing that already has prices (S§5.2 "Pinned at the first read").
 */
export function saveRead(db: Database, link: string, read: ListingRead, at: string): SaveOutcome {
  const { host, marketPrefix } = storefrontOf(link);
  return briefly(db, (): SaveOutcome => {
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
    const s = db.orm
      .select()
      .from(schema.store)
      .where(and(eq(schema.store.host, host), eq(schema.store.marketPrefix, marketPrefix)))
      .get();
    if (s === undefined) throw new Error(`store ${host} was not written`);
    const title = read.title?.trim().slice(0, 500) || link;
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
    const l = db.orm
      .select()
      .from(schema.listing)
      .where(and(eq(schema.listing.storeId, s.id), eq(schema.listing.urlCanonical, link)))
      .get();
    if (l === undefined) throw new Error(`listing ${link} was not written`);
    const history =
      db.orm
        .select({ id: schema.priceObservation.id })
        .from(schema.priceObservation)
        .where(eq(schema.priceObservation.listingId, l.id))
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
      if (history || l.variantPin != null || !parsed?.success) {
        return { kind: 'refused', reason: 'variant_not_found' };
      }
      pin = parsed.data;
    }
    const record = buildObservationRecord({ ...read, observedAt: at });
    if (!record.ok) return { kind: 'refused', reason: 'not_a_record' };
    const r = record.value;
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
