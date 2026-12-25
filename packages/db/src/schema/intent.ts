// S§4.2 User intent. Save first (S§2.9): nothing here needs a price, a product or a store.
import type {
  CountryCode,
  GoneReason,
  LanguageTag,
  MinorUnitCurrency,
  ReferenceKind,
  SearchIntent,
  SearchMode,
  SearchOrigin,
  SearchRunStatus,
  StreamEvent,
  WatchKind,
  WatchListingAddedBy,
  WatchListingRole,
  WatchLookupState,
} from '@agentic-dasher/shared';
import { sql } from 'drizzle-orm';
import {
  foreignKey,
  index,
  integer,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { listing } from './catalogue.ts';
import { run } from './operations.ts';
import { id, profileId, timestamp } from './profile.ts';

export const watch = sqliteTable(
  'watch',
  {
    id: id(),
    profileId: profileId(),
    kind: text('kind').$type<WatchKind>().notNull(),
    input: text('input').notNull(),
    /** Null until the request is interpreted. */
    spec: text('spec_json', { mode: 'json' }).$type<SearchIntent>(),
    market: text('market').notNull(),
    /** Adopted from the first real read (S§5.8). */
    currency: text('currency').$type<MinorUnitCurrency>(),
    rules: text('rules_json', { mode: 'json' }).notNull(),
    referencePrice: integer('reference_price'),
    referenceKind: text('reference_kind').$type<ReferenceKind>(),
    cooldownS: integer('cooldown_s').notNull(),
    createdAt: timestamp('created_at').notNull(),
    // Migration 0002. Status is derived: archived when archivedAt is set, else paused when
    // pausedAt is set, else active.
    pausedAt: timestamp('paused_at'),
    archivedAt: timestamp('archived_at'),
    /** `url:` + normalised link, or `query:` + case-folded name; unique among unarchived watches. */
    dedupeKey: text('dedupe_key'),
    /** When the restock rule was last switched on; null while it is off. */
    restockEnabledAt: timestamp('restock_enabled_at'),
    /** Save first (S§2.9): the durable lookup, and the watch's daily re-discovery. */
    lookupState: text('lookup_state').$type<WatchLookupState>(),
    lookupQueuedAt: timestamp('lookup_queued_at'),
    lookupDueAt: timestamp('lookup_due_at'),
    lookupAttempts: integer('lookup_attempts'),
    lookupError: text('lookup_error'),
    /**
     * Migration 0009: bumped each time the lookup is asked for again (a listing confirmed gone,
     * S§5.8; null counts as 0). A run that ends with another value than it started with is queued
     * again, not done.
     */
    lookupGeneration: integer('lookup_generation'),
  },
  (t) => [
    unique().on(t.id, t.profileId),
    uniqueIndex('watch_dedupe_key_idx')
      .on(t.profileId, t.dedupeKey)
      .where(sql`${t.archivedAt} is null`),
    index('watch_lookup_due_idx').on(t.lookupDueAt).where(sql`${t.lookupDueAt} is not null`),
  ],
);

export const watchListing = sqliteTable(
  'watch_listing',
  {
    id: id(),
    profileId: profileId(),
    watchId: integer('watch_id').notNull(),
    listingId: integer('listing_id')
      .notNull()
      .references(() => listing.id, { onDelete: 'restrict' }),
    role: text('role').$type<WatchListingRole>().notNull(),
    addedBy: text('added_by').$type<WatchListingAddedBy>().notNull(),
    /**
     * Migration 0014: the instant the row last took the role `tracked` (S§5.2 "Currency
     * steering"); a write that keeps it tracked leaves it, and null on a row never tracked.
     */
    trackedSince: text('tracked_since'),
    /**
     * Migration 0017: the newest observation the restock rule passed over while the listing was
     * held for its condition (S§5.8 "Goods that are not new"); a return up to it is not told. Null
     * where nothing was held. It only rises.
     */
    restockHeldThrough: integer('restock_held_through'),
    /**
     * Migration 0018: 1 on a listing of a link watch's own page, added by the person, that says
     * what the watch asks for once they follow none of that page's listings (S§5.8 "Goods that are
     * not new"). Null on every other row. Written by the person's own acts only.
     */
    asks: integer('asks').$type<1>(),
  },
  (t) => [
    unique().on(t.watchId, t.listingId),
    foreignKey({
      columns: [t.watchId, t.profileId],
      foreignColumns: [watch.id, watch.profileId],
    }).onDelete('cascade'),
    index('watch_listing_listing_idx').on(t.listingId),
  ],
);

/**
 * The page URLs a watch's lookups never add back (S§5.8 "Gone listings", migration 0009): one row
 * per watch that followed a listing when its page was confirmed gone, per listing, with the
 * listing's page URL (`url_canonical` without a `#variant=` key). The listing coming back, or the
 * person's unblock, removes every row of that listing.
 */
export const watchBlockedUrl = sqliteTable(
  'watch_blocked_url',
  {
    id: id(),
    profileId: profileId(),
    watchId: integer('watch_id').notNull(),
    urlCanonical: text('url_canonical').notNull(),
    listingId: integer('listing_id')
      .notNull()
      .references(() => listing.id, { onDelete: 'restrict' }),
    /** The listing's gone reason when its page was blocked; `unrecorded` when it had none. */
    reason: text('reason').$type<GoneReason | 'unrecorded'>().notNull(),
    blockedAt: timestamp('blocked_at').notNull(),
  },
  (t) => [
    unique().on(t.watchId, t.listingId),
    foreignKey({
      columns: [t.watchId, t.profileId],
      foreignColumns: [watch.id, watch.profileId],
    }).onDelete('cascade'),
    index('watch_blocked_url_listing_idx').on(t.listingId),
  ],
);

export const searchRun = sqliteTable(
  'search_run',
  {
    id: id(),
    profileId: profileId(),
    /** Null until interpreted: a search is saved before any call (S§2.9). */
    intent: text('intent_json', { mode: 'json' }).$type<SearchIntent>(),
    mode: text('mode').$type<SearchMode>().notNull(),
    budget: text('budget_json', { mode: 'json' }).notNull(),
    status: text('status').$type<SearchRunStatus>().notNull(),
    coverage: text('coverage_json', { mode: 'json' }),
    result: text('result_json', { mode: 'json' }),
    runId: integer('run_id'),
    // Migration 0010: null only on a search written before it (the trigger
    // search_run_intake_complete refuses a new search without its input, time and market).
    /** What the user typed: a name, a description or a link, as typed. */
    input: text('input'),
    /** The market the request ran under (S§2.3): all three or none. */
    country: text('country').$type<CountryCode>(),
    currency: text('currency').$type<MinorUnitCurrency>(),
    language: text('language').$type<LanguageTag>(),
    /** Saved (S§2.9); ended exactly when completed, cancelled or failed. */
    createdAt: timestamp('created_at'),
    endedAt: timestamp('ended_at'),
    /** When the cancel door asked the search to stop (S§6). */
    cancelRequestedAt: timestamp('cancel_requested_at'),
    /**
     * Migration 0015: whose words `input` is, the person's or a chat's assistant's; the one column
     * with a default. The SQL does not hold the set, so a read parses it.
     */
    origin: text('origin').$type<SearchOrigin>().notNull().default('user'),
  },
  (t) => [
    foreignKey({
      columns: [t.runId, t.profileId],
      foreignColumns: [run.id, run.profileId],
    }).onDelete('restrict'),
    index('search_run_run_idx').on(t.runId),
    /** The parent key of a search event's (search_run_id, profile_id) (migration 0010). */
    uniqueIndex('search_run_id_profile_idx').on(t.id, t.profileId),
  ],
);

/**
 * The durable log of a search's progress stream (S§5.6, migration 0010): one row per SSE event,
 * which the reconnect route replays after the client's last id. `seq` starts at 1 and rises by 1
 * per run, and `end` is last; `payload` is the StreamEvent without `event` and `seq`. The
 * migration's triggers refuse UPDATE, REPLACE, a gap, anything after `end`, and a DELETE while the
 * run exists; deleting the run deletes its log.
 */
export const searchEvent = sqliteTable(
  'search_event',
  {
    id: id(),
    searchRunId: integer('search_run_id').notNull(),
    profileId: profileId(),
    seq: integer('seq').notNull(),
    event: text('event').$type<StreamEvent['event']>().notNull(),
    payload: text('payload_json', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp('created_at').notNull(),
  },
  (t) => [
    unique().on(t.searchRunId, t.seq),
    foreignKey({
      columns: [t.searchRunId, t.profileId],
      foreignColumns: [searchRun.id, searchRun.profileId],
    }).onDelete('cascade'),
  ],
);
