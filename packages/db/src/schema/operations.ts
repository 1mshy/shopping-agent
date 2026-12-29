// S§4.4 Operations: scheduling, harness runs, the outbox, channels, endpoints and settings.
import type {
  BudgetKind,
  ChannelType,
  CostSource,
  DeliveryOutcome,
  DeliveryState,
  JobRunReason,
  JobRunStatus,
  LlmEndpointRole,
  LlmWire,
  MinorUnitCurrency,
  NotificationKind,
  Refusal,
  RunStatus,
  RunType,
} from '@agentic-dasher/shared';
import { sql } from 'drizzle-orm';
import {
  blob,
  foreignKey,
  index,
  integer,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { listing, priceObservation } from './catalogue.ts';
import { watch } from './intent.ts';
import { feedCard } from './personalisation.ts';
import { id, profileId, timestamp } from './profile.ts';

export const job = sqliteTable(
  'job',
  {
    id: id(),
    name: text('name').notNull().unique(),
    cron: text('cron'),
    nextRunAt: timestamp('next_run_at'),
    deadlineMs: integer('deadline_ms').notNull(),
    /** Waits on the DNS gate before running (S§5.8). */
    networkGate: integer('network_gate', { mode: 'boolean' }).notNull(),
    /** The one pending one-off retry (DNS gate, failed run); never moves the cadence (0002). */
    retryAt: timestamp('retry_at'),
  },
  (t) => [index('job_next_run_idx').on(t.nextRunAt)],
);

/**
 * A job's run. Open (endedAt null) exactly while running; the open row is the job's overlap lock,
 * at most one per job (job_run_open_idx, migration 0002).
 */
export const jobRun = sqliteTable(
  'job_run',
  {
    id: id(),
    jobId: integer('job_id')
      .notNull()
      .references(() => job.id, { onDelete: 'cascade' }),
    status: text('status').$type<JobRunStatus>().notNull(),
    startedAt: timestamp('started_at').notNull(),
    endedAt: timestamp('ended_at'),
    // Migration 0002: null only on a run written before it.
    reason: text('reason').$type<JobRunReason>(),
    /** How many slots of the cadence this run stands for (S§5.8 catch-up). */
    coalescedSlots: integer('coalesced_slots'),
    /** What Diagnostics shows: an error, counts, what the partial results hold. */
    detail: text('detail_json', { mode: 'json' }).$type<Record<string, unknown>>(),
  },
  (t) => [
    index('job_run_job_started_idx').on(t.jobId, t.startedAt),
    uniqueIndex('job_run_open_idx').on(t.jobId).where(sql`${t.endedAt} is null`),
  ],
);

/** Token usage columns; null is "not reported", never zero (S§4.4). */
const usage = () => ({
  inputTokens: integer('input_tokens'),
  cacheReadInputTokens: integer('cache_read_input_tokens'),
  cacheWriteInputTokens: integer('cache_write_input_tokens'),
  outputTokens: integer('output_tokens'),
  reasoningOutputTokens: integer('reasoning_output_tokens'),
});

/** RunRecord with its budget flattened: the spend cap is an INTEGER beside its currency. */
export const run = sqliteTable(
  'run',
  {
    id: id(),
    profileId: profileId(),
    type: text('type').$type<RunType>().notNull(),
    status: text('status').$type<RunStatus>().notNull(),
    startedAt: timestamp('started_at').notNull(),
    endedAt: timestamp('ended_at'),
    maxTurns: integer('max_turns').notNull(),
    deadlineMs: integer('deadline_ms').notNull(),
    maxInputTokens: integer('max_input_tokens').notNull(),
    maxSpendNanos: integer('max_spend_nanos').notNull(),
    spendCurrency: text('spend_currency').$type<MinorUnitCurrency>().notNull(),
    budgetHits: text('budget_hits_json', { mode: 'json' }).$type<BudgetKind[]>().notNull(),
    turns: integer('turns').notNull(),
    ...usage(),
    costSource: text('cost_source').$type<CostSource>().notNull(),
    /** Integer nano-units; null exactly when the source is `none`. */
    costNanos: integer('cost_nanos'),
    costCurrency: text('cost_currency').$type<MinorUnitCurrency>(),
    /**
     * Migration 0011: the recording process's instance and heartbeat while running; why the run
     * was closed when a dead process left it running. Null on a run the harness ended.
     */
    detail: text('detail_json', { mode: 'json' }).$type<Record<string, unknown>>(),
  },
  (t) => [unique().on(t.id, t.profileId)],
);

/** RunStep: model-call columns are set exactly for `chat`, tool columns for `execute_tool`. */
export const runStep = sqliteTable(
  'run_step',
  {
    id: id(),
    runId: integer('run_id').notNull(),
    profileId: profileId(),
    index: integer('step_index').notNull(),
    operationName: text('operation_name').$type<'chat' | 'execute_tool'>().notNull(),
    startedAt: timestamp('started_at').notNull(),
    endedAt: timestamp('ended_at').notNull(),
    /** Trimmed to null after 14 days (S§5.14). */
    payload: text('payload_json', { mode: 'json' }),
    role: text('role').$type<LlmEndpointRole>(),
    promptVersion: text('prompt_version'),
    providerName: text('provider_name'),
    requestModel: text('request_model'),
    responseModel: text('response_model'),
    responseId: text('response_id'),
    finishReasons: text('finish_reasons_json', { mode: 'json' }).$type<string[]>(),
    ...usage(),
    costSource: text('cost_source').$type<CostSource>(),
    costNanos: integer('cost_nanos'),
    costCurrency: text('cost_currency').$type<MinorUnitCurrency>(),
    toolName: text('tool_name'),
    toolCallId: text('tool_call_id'),
    refusal: text('refusal_json', { mode: 'json' }).$type<Refusal>(),
  },
  (t) => [
    unique().on(t.runId, t.index),
    foreignKey({
      columns: [t.runId, t.profileId],
      foreignColumns: [run.id, run.profileId],
    }).onDelete('cascade'),
    index('run_step_payload_retention_idx').on(t.startedAt).where(sql`${t.payload} is not null`),
  ],
);

/** The outbox and audit trail (S§2.11): the migration's triggers refuse UPDATE, DELETE, REPLACE. */
export const notificationEvent = sqliteTable(
  'notification_event',
  {
    id: id(),
    profileId: profileId(),
    /** The stable event key (S§5.11). */
    key: text('key').notNull(),
    kind: text('kind').$type<NotificationKind>().notNull(),
    createdAt: timestamp('created_at').notNull(),
    watchId: integer('watch_id'),
    listingId: integer('listing_id').references(() => listing.id, { onDelete: 'restrict' }),
    observationId: integer('observation_id'),
    feedCardId: integer('feed_card_id'),
    runId: integer('run_id'),
    text: text('text'),
  },
  (t) => [
    unique().on(t.profileId, t.key),
    unique().on(t.id, t.profileId),
    foreignKey({
      columns: [t.watchId, t.profileId],
      foreignColumns: [watch.id, watch.profileId],
    }).onDelete('restrict'),
    /** An alert's observation is an observation of the alert's listing. */
    foreignKey({
      columns: [t.observationId, t.listingId],
      foreignColumns: [priceObservation.id, priceObservation.listingId],
    }).onDelete('restrict'),
    foreignKey({
      columns: [t.feedCardId, t.profileId],
      foreignColumns: [feedCard.id, feedCard.profileId],
    }).onDelete('restrict'),
    foreignKey({
      columns: [t.runId, t.profileId],
      foreignColumns: [run.id, run.profileId],
    }).onDelete('restrict'),
    // A watch's alerts of one kind, newest first: the last accepted alert is read from here and
    // the deliveries (S§2.11). Replaced 0001's index on watch_id alone (migration 0002).
    index('notification_event_watch_kind_idx').on(t.watchId, t.kind, t.createdAt),
    index('notification_event_listing_idx').on(t.listingId),
    index('notification_event_observation_idx').on(t.observationId),
    index('notification_event_feed_card_idx').on(t.feedCardId),
    index('notification_event_run_idx').on(t.runId),
  ],
);

/** Per-listing evidence recorded with a restock decision. */
export const restockCoverage = sqliteTable(
  'restock_coverage',
  {
    id: id(),
    profileId: profileId(),
    eventId: integer('event_id').notNull(),
    listingId: integer('listing_id').notNull(),
    throughObservationId: integer('through_observation_id').notNull(),
    source: text('source').$type<'decision' | 'legacy'>().notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.eventId, t.profileId],
      foreignColumns: [notificationEvent.id, notificationEvent.profileId],
    }).onDelete('restrict'),
    foreignKey({
      columns: [t.throughObservationId, t.listingId],
      foreignColumns: [priceObservation.id, priceObservation.listingId],
    }).onDelete('restrict'),
    unique().on(t.eventId, t.listingId),
    index('restock_coverage_observation_idx').on(t.throughObservationId),
  ],
);

/** Configuration as JSON; secrets (channel tokens) encrypted at rest (S§5.13). */
export const channel = sqliteTable(
  'channel',
  {
    id: id(),
    profileId: profileId(),
    type: text('type').$type<ChannelType>().notNull(),
    config: text('config_json', { mode: 'json' }).notNull(),
    secretEnc: blob('secret_enc', { mode: 'buffer' }),
    // Migration 0002. name and createdAt are null only on a channel written before it. A channel
    // with deliveries is never deleted: it is removed (removedAt), and switched off by disabledAt.
    name: text('name'),
    createdAt: timestamp('created_at'),
    disabledAt: timestamp('disabled_at'),
    removedAt: timestamp('removed_at'),
  },
  (t) => [unique().on(t.id, t.profileId)],
);

/**
 * One event through one channel; only `accepted` carries `acceptedAt` (S§2.11). Its state changes
 * by UPDATE; the migration's triggers refuse DELETE, REPLACE and a change of its identity.
 */
export const delivery = sqliteTable(
  'delivery',
  {
    id: id(),
    profileId: profileId(),
    eventId: integer('event_id').notNull(),
    channelId: integer('channel_id').notNull(),
    state: text('state').$type<DeliveryState>().notNull(),
    attempts: integer('attempts').notNull(),
    outcome: text('outcome').$type<DeliveryOutcome>(),
    nextAttemptAt: timestamp('next_attempt_at'),
    acceptedAt: timestamp('accepted_at'),
    // Migration 0020.
    /** Tries that connected and got no answer, so the message may have been taken; null: none. */
    unanswered: integer('unanswered'),
    /** When it was last made due at once, its channel having accepted another one; null: never. */
    wokenAt: timestamp('woken_at'),
    /** Why a `failed` delivery ended, where that is not the channel's refusal. */
    endReason: text('end_reason').$type<'unanswered'>(),
  },
  (t) => [
    unique().on(t.eventId, t.channelId),
    foreignKey({
      columns: [t.eventId, t.profileId],
      foreignColumns: [notificationEvent.id, notificationEvent.profileId],
    }).onDelete('restrict'),
    foreignKey({
      columns: [t.channelId, t.profileId],
      foreignColumns: [channel.id, channel.profileId],
    }).onDelete('restrict'),
    index('delivery_pending_idx').on(t.nextAttemptAt).where(sql`${t.state} = 'pending'`),
    index('delivery_channel_idx').on(t.channelId),
  ],
);

/**
 * A model endpoint, assigned to one role (S§4.4, S§5.7). Migration 0010 adds the wire, name and
 * times, the settings prices, the probe time and the circuit breaker: nullable columns, null only
 * on a row written before it (the trigger llm_endpoint_complete refuses a new endpoint without its
 * wire, name, times and failure count). At most one endpoint per role is in use (not disabled).
 */
export const llmEndpoint = sqliteTable(
  'llm_endpoint',
  {
    id: id(),
    baseUrl: text('base_url').notNull(),
    /** Encrypted at rest (S§5.13). */
    authEnc: blob('auth_enc', { mode: 'buffer' }),
    modelId: text('model_id').notNull(),
    role: text('role').$type<LlmEndpointRole>().notNull(),
    capabilities: text('capabilities_json', { mode: 'json' }),
    // Migration 0010.
    /** Which wire adapter speaks to it (S§5.7). */
    wire: text('wire').$type<LlmWire>(),
    name: text('name'),
    createdAt: timestamp('created_at'),
    updatedAt: timestamp('updated_at'),
    /** Switched off while set; its role is then free for another endpoint. */
    disabledAt: timestamp('disabled_at'),
    /**
     * Settings prices (S§5.7 Cost): integer nano-units of `priceCurrency` per million tokens (USD
     * 0.10 per million is 100,000,000). Null is unknown, never zero. A price needs the
     * currency; the currency may stand alone, as the billing currency a provider-reported cost is
     * read in.
     */
    priceCurrency: text('price_currency').$type<MinorUnitCurrency>(),
    inputPriceNanosPerMtok: integer('input_price_nanos_per_mtok'),
    outputPriceNanosPerMtok: integer('output_price_nanos_per_mtok'),
    cacheReadPriceNanosPerMtok: integer('cache_read_price_nanos_per_mtok'),
    cacheWritePriceNanosPerMtok: integer('cache_write_price_nanos_per_mtok'),
    /**
     * The second rate card, whole or absent, beside a whole first card: a prompt longer than
     * `tier2ThresholdTokens` (normalised input, cached tokens included) is priced by it.
     */
    tier2ThresholdTokens: integer('tier2_threshold_tokens'),
    tier2InputPriceNanosPerMtok: integer('tier2_input_price_nanos_per_mtok'),
    tier2OutputPriceNanosPerMtok: integer('tier2_output_price_nanos_per_mtok'),
    tier2CacheReadPriceNanosPerMtok: integer('tier2_cache_read_price_nanos_per_mtok'),
    tier2CacheWritePriceNanosPerMtok: integer('tier2_cache_write_price_nanos_per_mtok'),
    /** When the capability probe last filled `capabilities`. */
    capabilitiesProbedAt: timestamp('capabilities_probed_at'),
    /** Circuit breaker (S§5.7): failures since the last success, the latest, and when it closes. */
    consecutiveFailures: integer('consecutive_failures'),
    lastFailureAt: timestamp('last_failure_at'),
    breakerOpenUntil: timestamp('breaker_open_until'),
    // Migration 0013.
    /**
     * What the record cannot say in its columns (S§5.7 "Endpoint service"): where each figure came
     * from, incomplete prices, hand edits and the last probe's outcome. Validated at the boundary
     * (EndpointRecordMeta, packages/shared); null on a row written before 0013.
     */
    recordMeta: text('record_meta_json', { mode: 'json' }),
    // Migration 0021.
    /** When a model call to it last worked, until a call fails or the health job finds it down. */
    workedAt: timestamp('worked_at'),
    /**
     * What the health job found it to be and whether that was told (apps/server llm/health-notice.ts,
     * validated there); null while it is up and nothing is owed.
     */
    health: text('health_json', { mode: 'json' }),
  },
  (t) => [uniqueIndex('llm_endpoint_role_idx').on(t.role).where(sql`${t.disabledAt} is null`)],
);

/**
 * Per-host pacing (S§5.1, migration 0002): the earliest instant the next request to the host may
 * start, shared by every rung and kept across restarts.
 */
export const hostPacing = sqliteTable('host_pacing', {
  host: text('host').primaryKey(),
  nextStartAt: timestamp('next_start_at').notNull(),
});

/** A DB-held value: JSON, or encrypted when it is a secret; exactly one of the two. */
export const setting = sqliteTable('setting', {
  key: text('key').primaryKey(),
  value: text('value_json', { mode: 'json' }),
  valueEnc: blob('value_enc', { mode: 'buffer' }),
});

/** A shared sliding window for RDAP wire starts, including retries and robots exchanges. */
export const rdapRequestStart = sqliteTable('rdap_request_start', {
  slot: integer('slot').primaryKey(),
  startedAt: timestamp('started_at').notNull(),
});

/**
 * The 24-hour web-search cache (S§5.3, migration 0010): one entry per provider, normalised query
 * and market, with the results as the provider returned them and the engines that answered. No
 * Shopify Catalog payload is ever written here or anywhere (S§5.3 terms).
 */
export const searchQueryCache = sqliteTable(
  'search_query_cache',
  {
    id: id(),
    provider: text('provider').notNull(),
    /**
     * The normalised query; for a provider with a list of engines, then a line break and a digest of
     * that list (cacheQueryKey in packages/sources).
     */
    queryKey: text('query_key').notNull(),
    country: text('country').notNull(),
    language: text('language').notNull(),
    results: text('results_json', { mode: 'json' }).$type<unknown[]>().notNull(),
    engines: text('engines_json', { mode: 'json' }).$type<string[]>().notNull(),
    fetchedAt: timestamp('fetched_at').notNull(),
  },
  (t) => [
    unique().on(t.provider, t.queryKey, t.country, t.language),
    index('search_query_cache_fetched_idx').on(t.fetchedAt),
  ],
);

/**
 * One search engine's token bucket (S§5.3, migration 0010), by provider-qualified name: its level
 * in whole queries, when that level was last brought up to date, and the TooManyRequests back-off.
 */
export const searchEngineBucket = sqliteTable('search_engine_bucket', {
  engine: text('engine').primaryKey(),
  tokens: integer('tokens').notNull(),
  refilledAt: timestamp('refilled_at').notNull(),
  backoffUntil: timestamp('backoff_until'),
});
