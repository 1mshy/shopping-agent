// The Drizzle definitions and the SQL migration must describe the same database, and the rules
// S§4 states for every table (profile_id, money, timestamps, no defaults) hold by introspection.
import { getTableName, is, SQL, sql } from 'drizzle-orm';
import { getTableConfig, SQLiteColumn } from 'drizzle-orm/sqlite-core';
import { beforeAll, describe, expect, it } from 'vitest';
import { type Database, TABLES } from '../src/index.ts';
import {
  columnsOf,
  type ForeignKeyInfo,
  foreignKeysOf,
  type IndexInfo,
  indexesOf,
  migratedDb,
  tableNames,
} from './fixtures.ts';

/**
 * Every table, classified. A table missing here fails the first test, so a new table cannot land
 * without a decision on whether it is user-owned.
 */
const OWNERSHIP: Record<string, 'user' | 'catalogue' | 'operational' | 'root' | 'runner'> = {
  // User-owned (S§4): the user's requests, behaviour, feed, runs, messages and channels.
  watch: 'user',
  watch_listing: 'user',
  search_run: 'user',
  event: 'user',
  candidate: 'user',
  feed_card: 'user',
  run: 'user',
  run_step: 'user',
  notification_event: 'user',
  restock_coverage: 'user',
  delivery: 'user',
  channel: 'user',
  // The owner's password and login sessions (S§5.13, migration 0002).
  owner_password: 'user',
  session: 'user',
  // Migration 0009: the page URLs a watch's lookups never add back (S§5.8 gone listings).
  watch_blocked_url: 'user',
  // Migration 0010: the durable log of a search's progress stream (S§5.6 reconnect route).
  search_event: 'user',
  // Migration 0015: a chat's conversations, what was said in them, and the watch proposals the
  // person confirms (S§5.7 "Chat tools").
  chat_conversation: 'user',
  chat_message: 'user',
  chat_proposal: 'user',
  // Catalogue: what the engine read about stores, products and prices, shared by every profile.
  store: 'catalogue',
  host_access: 'catalogue',
  product: 'catalogue',
  listing: 'catalogue',
  price_observation: 'catalogue',
  // Migration 0016: the titles its reads stated, once per listing.
  listing_title: 'catalogue',
  match_verdict: 'catalogue',
  fx_rate: 'catalogue',
  deal_feed_item: 'catalogue',
  // Migration 0002: when each listing is read next and how its reads went (S§5.8), and RDAP
  // registration dates by domain (S§5.5).
  listing_check: 'catalogue',
  domain_registration: 'catalogue',
  // Migration 0007: the operator's offline Tranco list, ranks by domain (S§5.5).
  tranco_list: 'catalogue',
  tranco_rank: 'catalogue',
  // Operational: install-wide scheduling and configuration (S§5.8, S§5.13).
  job: 'operational',
  job_run: 'operational',
  llm_endpoint: 'operational',
  setting: 'operational',
  // Per-host pacing, persisted across restarts (S§5.1, migration 0002).
  host_pacing: 'operational',
  rdap_request_start: 'operational',
  // Migration 0010: the web-search query cache and per-engine token buckets (S§5.3), install-wide
  // like the pacing they sit beside. No Shopify Catalog payload is ever written to either.
  search_query_cache: 'operational',
  search_engine_bucket: 'operational',
  // The profile itself, and the migration runner's own bookkeeping.
  profile: 'root',
  schema_migration: 'runner',
};

/**
 * Every amount column and the currency column on the same row (S§2.2). Run cost and spend are
 * nano-units (S§4.4); everything else is minor units.
 */
const AMOUNTS: Record<string, { currency: string; columns: string[] }[]> = {
  price_observation: [
    {
      currency: 'currency',
      columns: [
        'sticker',
        'reference_claimed',
        'coupon',
        'member_price',
        'shipping',
        'tax',
        'duty_estimate',
        'unit_price',
        'effective',
        'landed',
      ],
    },
  ],
  watch: [{ currency: 'currency', columns: ['reference_price'] }],
  run: [
    { currency: 'spend_currency', columns: ['max_spend_nanos'] },
    { currency: 'cost_currency', columns: ['cost_nanos'] },
  ],
  run_step: [{ currency: 'cost_currency', columns: ['cost_nanos'] }],
  // Migration 0010: nano-units of price_currency per million tokens (S§5.7 Cost), both rate cards.
  llm_endpoint: [
    {
      currency: 'price_currency',
      columns: [
        'input_price_nanos_per_mtok',
        'output_price_nanos_per_mtok',
        'cache_read_price_nanos_per_mtok',
        'cache_write_price_nanos_per_mtok',
        'tier2_input_price_nanos_per_mtok',
        'tier2_output_price_nanos_per_mtok',
        'tier2_cache_read_price_nanos_per_mtok',
        'tier2_cache_write_price_nanos_per_mtok',
      ],
    },
  ],
};

/** Columns whose names look like money but are not amounts, each with the reason. */
const NOT_AMOUNTS: Record<string, string> = {
  'price_observation.shipping_status': 'a status (S§2.10)',
  'price_observation.tax_included': 'a tri-state boolean',
  'run.cost_source': 'where the cost came from',
  'run_step.cost_source': 'where the cost came from',
  'run.budget_hits_json': 'budget kinds hit, no amount',
  // Its spend cap and money cap are JSON contents, validated at the boundary (schema: Phase 2).
  'search_run.budget_json': 'JSON; amounts inside carry their currency',
  // A lead: the figure stays as the feed wrote it until a live read confirms a price (S§5.3).
  'deal_feed_item.price_text': 'text as read, never an amount',
};

/**
 * The columns with a default, each with the reason: a NOT NULL column added without a rebuild needs
 * one, and this one's default is true of every row it was added to.
 */
const DEFAULTS: Record<string, string> = {
  // 0015: every search before the chat was started by the person.
  'search_run.origin': "'user'",
};

const MONEY_NAME =
  /price|amount|cost|spend|nanos|sticker|coupon|shipping|tax|duty|effective|landed|budget/;

describe('table classification', () => {
  let db: Database;
  beforeAll(() => {
    db = migratedDb();
  });

  it('classifies every table in the migrated database', () => {
    expect(tableNames(db)).toEqual(Object.keys(OWNERSHIP).sort());
  });

  it('gives every user-owned table a NOT NULL profile_id referencing profile, and no other table one', () => {
    for (const [table, kind] of Object.entries(OWNERSHIP)) {
      const profileId = columnsOf(db, table).find((c) => c.name === 'profile_id');
      if (kind !== 'user') {
        expect(profileId, table).toBeUndefined();
        continue;
      }
      expect(profileId, table).toMatchObject({ type: 'INTEGER', notnull: 1 });
      expect(foreignKeysOf(db, table), table).toContainEqual({
        table: 'profile',
        from: ['profile_id'],
        to: ['id'],
        onDelete: 'RESTRICT',
      });
    }
  });

  it('makes every table STRICT and gives no column a default but the ones listed', () => {
    const strict = db.orm.all<{ name: string; strict: number }>(
      sql`select name, strict from pragma_table_list where schema = 'main'`,
    );
    for (const table of Object.keys(OWNERSHIP)) {
      expect(strict.find((t) => t.name === table)?.strict, table).toBe(1);
      for (const column of columnsOf(db, table)) {
        const key = `${table}.${column.name}`;
        expect(column.dflt_value, key).toBe(DEFAULTS[key] ?? null);
      }
    }
  });
});

describe('money columns (S§2.2)', () => {
  let db: Database;
  beforeAll(() => {
    db = migratedDb();
  });

  it('stores every amount as INTEGER beside a currency column on the same row', () => {
    for (const [table, groups] of Object.entries(AMOUNTS)) {
      const columns = columnsOf(db, table);
      for (const { currency, columns: amounts } of groups) {
        expect(
          columns.find((c) => c.name === currency),
          `${table}.${currency}`,
        ).toMatchObject({
          type: 'TEXT',
          dflt_value: null,
        });
        for (const amount of amounts) {
          expect(
            columns.find((c) => c.name === amount),
            `${table}.${amount}`,
          ).toMatchObject({
            type: 'INTEGER',
          });
        }
      }
    }
  });

  it('knows every column whose name looks like money', () => {
    const listed = new Set(
      Object.entries(AMOUNTS).flatMap(([table, groups]) =>
        groups.flatMap((g) => [...g.columns, g.currency].map((c) => `${table}.${c}`)),
      ),
    );
    for (const table of tableNames(db)) {
      for (const { name } of columnsOf(db, table)) {
        const key = `${table}.${name}`;
        if (MONEY_NAME.test(name)) expect(listed.has(key) || key in NOT_AMOUNTS, key).toBe(true);
      }
    }
  });

  it('bounds every amount and token count to what JavaScript reads back exactly (2^53 - 1)', () => {
    // Every column counting LLM tokens ends in `_tokens` (the usage record, the input cap and, from
    // 0010, the second rate card's prompt-length threshold).
    for (const table of tableNames(db)) {
      const ddl = tableSql(db, table);
      const amounts = (AMOUNTS[table] ?? []).flatMap((g) => g.columns);
      const counted = columnsOf(db, table)
        .map((c) => c.name)
        .filter((c) => c.endsWith('_tokens'));
      for (const column of [...amounts, ...counted]) {
        expect(ddl, `${table}.${column}`).toMatch(
          new RegExp(`\\b${column} BETWEEN [01] AND 9007199254740991\\b`),
        );
      }
    }
  });

  it('has no REAL column except the FX rate, which is a ratio', () => {
    const real = tableNames(db).flatMap((table) =>
      columnsOf(db, table)
        .filter((c) => c.type === 'REAL')
        .map((c) => `${table}.${c.name}`),
    );
    expect(real).toEqual(['fx_rate.rate']);
  });
});

// Schema drift: Drizzle's metadata against PRAGMA introspection of the migrated database. CHECK
// constraints and triggers are not declared in Drizzle (it needs neither to type queries); they
// are tested by behaviour in contracts.test.ts.
describe('schema drift', () => {
  let db: Database;
  beforeAll(() => {
    db = migratedDb();
  });

  it('declares exactly the migrated tables', () => {
    expect(TABLES.map((t) => getTableName(t)).sort()).toEqual(
      tableNames(db).filter((t) => t !== 'schema_migration'),
    );
  });

  for (const table of TABLES) {
    const config = getTableConfig(table);

    it(`${config.name}: same columns, types, nullability and primary key`, () => {
      const fromSql = columnsOf(db, config.name).map((c) => ({
        name: c.name,
        type: c.type,
        // An INTEGER PRIMARY KEY is the rowid: never null, though PRAGMA reports notnull 0.
        notNull: c.notnull === 1 || (c.pk > 0 && c.type === 'INTEGER'),
        primaryKey: c.pk > 0,
      }));
      const fromDrizzle = config.columns.map((c) => ({
        name: c.name,
        type: c.getSQLType().toUpperCase(),
        notNull: c.notNull,
        primaryKey: c.primary,
      }));
      expect(fromDrizzle).toEqual(fromSql);
      // Drizzle marks the rowid as defaulted (SQLite assigns it).
      for (const c of config.columns) {
        const rowid = c.primary && c.getSQLType() === 'integer';
        const key = `${config.name}.${c.name}`;
        expect(c.hasDefault, key).toBe(rowid || key in DEFAULTS);
      }
    });

    it(`${config.name}: same foreign keys and ON DELETE actions`, () => {
      const fromDrizzle: ForeignKeyInfo[] = config.foreignKeys.map((fk) => {
        const ref = fk.reference();
        return {
          table: getTableName(ref.foreignTable),
          from: ref.columns.map((c) => c.name),
          to: ref.foreignColumns.map((c) => c.name),
          onDelete: (fk.onDelete ?? 'no action').toUpperCase(),
        };
      });
      expect(sortByKey(fromDrizzle)).toEqual(sortByKey(foreignKeysOf(db, config.name)));
    });

    it(`${config.name}: same indexes and unique constraints`, () => {
      const fromSql = indexesOf(db, config.name);
      const created: Omit<IndexInfo, 'origin'>[] = config.indexes.map((i) => ({
        name: i.config.name,
        unique: i.config.unique,
        partial: i.config.where !== undefined,
        columns: i.config.columns.map((c) =>
          is(c, SQLiteColumn) ? c.name : is(c, SQL) ? '<expr>' : '?',
        ),
      }));
      expect(sortByKey(created)).toEqual(
        sortByKey(fromSql.filter((i) => i.origin === 'c').map(({ origin: _, ...rest }) => rest)),
      );
      const uniques = [
        ...config.uniqueConstraints.map((u) => u.columns.map((c) => c.name)),
        ...config.columns.filter((c) => c.isUnique).map((c) => [c.name]),
      ];
      expect(sortByKey(uniques)).toEqual(
        sortByKey(fromSql.filter((i) => i.origin === 'u').map((i) => i.columns)),
      );
    });
  }
});

function sortByKey<T>(items: T[]): T[] {
  return [...items].sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)));
}

function tableSql(db: Database, table: string): string {
  return (
    db.orm.get<{ sql: string }>(
      sql`select sql from sqlite_schema where type = 'table' and name = ${table}`,
    )?.sql ?? ''
  );
}

// What the drift test cannot see: CHECKs, triggers and STRICT live only in the hand-written SQL.
// A migration regenerated from the Drizzle definitions would drop them and fail here.
const NAMED_CHECKS = [
  'chat_message_author',
  'chat_message_text',
  'chat_proposal_state',
  'chat_proposal_times',
  'delivery_accepted_at',
  'delivery_next_attempt',
  'delivery_outcome',
  'domain_registration_domain_lower',
  'domain_registration_order',
  'fx_rate_pair',
  'host_access_host_lower',
  'host_pacing_host_lower',
  'job_run_ended_when_finished',
  'job_run_order',
  'job_run_reason',
  'job_schedule',
  'listing_check_errors',
  'listing_check_gone',
  'listing_identifiers',
  'llm_endpoint_breaker',
  'llm_endpoint_price_currency',
  'llm_endpoint_probe',
  'llm_endpoint_second_card',
  'llm_endpoint_times',
  'match_verdict_model_fields',
  'notification_event_rests_on',
  'owner_password_phc',
  'price_observation_effective',
  'price_observation_landed',
  'price_observation_not_a_failed_read',
  'price_observation_shipping_amount',
  'price_observation_stated',
  'price_observation_sticker_has_candidates',
  'price_observation_unit_pair',
  'price_observation_unknown_currency_has_no_amount',
  'run_cost_in_spend_currency',
  'run_cost_known',
  'run_ended_when_finished',
  'run_input_includes_cached',
  'run_output_includes_reasoning',
  'run_step_cost_known',
  'run_step_input_includes_cached',
  'run_step_model_call',
  'run_step_order',
  'run_step_output_includes_reasoning',
  'run_step_tool_call',
  'run_turns_within_cap',
  'search_run_market',
  'search_run_times',
  'session_order',
  'session_token_hash',
  'setting_one_value',
  'store_health',
  'store_host_lower',
  'watch_lookup',
  'watch_reference_currency',
  'watch_reference_pair',
];

const TRIGGERS = [
  'chat_conversation_fixed',
  'chat_conversation_id_in_range',
  'chat_conversation_kept',
  'chat_conversation_no_replace',
  'chat_message_append_only',
  'chat_message_id_in_range',
  'chat_message_in_sequence',
  'chat_message_kept',
  'chat_message_no_replace',
  'chat_proposal_fixed',
  'chat_proposal_id_in_range',
  'chat_proposal_kept',
  'chat_proposal_no_replace',
  'chat_proposal_starts_pending',
  'chat_proposal_transition',
  'delivery_id_in_range',
  'delivery_id_not_minus_one',
  'delivery_identity_fixed',
  'delivery_kept',
  'delivery_no_replace',
  'event_append_only',
  'event_id_not_minus_one',
  'event_no_replace',
  'listing_title_append_only',
  'listing_title_id_in_range',
  'listing_title_kept',
  'listing_title_no_replace',
  'llm_endpoint_complete',
  'notification_event_append_only',
  'notification_event_id_in_range',
  'notification_event_id_not_minus_one',
  'notification_event_kept',
  'notification_event_no_replace',
  'price_observation_append_only',
  'price_observation_id_in_range',
  'price_observation_id_not_minus_one',
  'price_observation_kept_forever',
  'price_observation_no_replace',
  'price_observation_title_of_listing',
  'restock_coverage_append_only',
  'restock_coverage_id_not_minus_one',
  'restock_coverage_kept',
  'restock_coverage_no_replace',
  'search_event_append_only',
  'search_event_id_not_minus_one',
  'search_event_in_sequence',
  'search_event_kept',
  'search_event_no_replace',
  'search_run_intake_complete',
  'watch_intake_complete',
];

/**
 * Every CHECK in the migrated schema, column and table level (the ledger's included): 138 from
 * 0001, 37 from 0002 (11 named, 26 unnamed). A column added by ALTER TABLE carries its CHECKs into
 * its table's CREATE statement, so they are counted with it.
 */
// 0006 adds the RDAP slot range and start timestamp; 0007 the Tranco seven; 0008 the two
// listing JSON columns; 0009 four on listing_check's gone columns, one on listing.identifiers_json,
// one on watch.lookup_generation and three on watch_blocked_url. 0010 adds 48 (7 named): 24 on
// llm_endpoint (5 named), 9 on search_run (2 named), 4 on search_event, 7 on search_query_cache
// and 4 on search_engine_bucket. 0011 adds one, on run.detail_json; 0012 one, on
// price_observation.origin; 0013 one, on llm_endpoint.record_meta_json; 0014 one, on
// watch_listing.tracked_since. 0015 adds 21 (4 named): 2 on chat_conversation, 8 on chat_message,
// 10 on chat_proposal and one on search_run.origin. 0016 adds 4 (one named): 2 on listing_title, 2 on
// price_observation's new columns. 0017 adds one, on watch_listing.restock_held_through;
// 0018 one, on listing.platform_product_id; 0019 one, on listing.other_product_json; 0020 three,
// on delivery's new columns; 0021 one, on watch_listing.asks; 0022 two, on llm_endpoint's.
const CHECK_COUNT = 283;

describe('what only the SQL holds', () => {
  let db: Database;
  beforeAll(() => {
    db = migratedDb();
  });
  const all = () =>
    db.orm
      .all<{ sql: string }>(sql`select sql from sqlite_schema where type = 'table'`)
      .map((r) => r.sql)
      .join('\n');

  it('has every named CHECK, every trigger and the expected number of CHECKs', () => {
    const ddl = all();
    expect([...ddl.matchAll(/CONSTRAINT (\w+) CHECK/g)].map((m) => m[1]).sort()).toEqual(
      NAMED_CHECKS,
    );
    expect(
      db.orm
        .all<{ name: string }>(
          sql`select name from sqlite_schema where type = 'trigger' order by name`,
        )
        .map((r) => r.name),
    ).toEqual(TRIGGERS);
    expect(ddl.match(/\bCHECK \(/g)?.length).toBe(CHECK_COUNT);
  });

  it('checks every timestamp with IS, so text strftime cannot parse is refused, not passed', () => {
    for (const table of tableNames(db)) {
      const ddl = tableSql(db, table);
      for (const { name } of columnsOf(db, table)) {
        if (!/(_at|_until)$|^as_of$/.test(name)) continue;
        expect(ddl, `${table}.${name}`).toContain(
          `strftime('%Y-%m-%dT%H:%M:%fZ', ${name}) IS ${name}`,
        );
      }
    }
    expect(all()).not.toMatch(/strftime\([^)]*\)\s*=/);
  });

  it('checks every JSON column with json_valid, which refuses JSON5', () => {
    for (const table of tableNames(db)) {
      const ddl = tableSql(db, table);
      for (const { name } of columnsOf(db, table)) {
        if (!/_json$|^identifiers_offered$/.test(name)) continue;
        expect(ddl, `${table}.${name}`).toContain(`json_valid(${name})`);
      }
    }
  });

  it('indexes the child column of every foreign key except profile_id', () => {
    for (const table of tableNames(db)) {
      const leading = new Set(indexesOf(db, table).map((i) => i.columns[0]));
      // An INTEGER PRIMARY KEY is the rowid, the key of the table's own B-tree: lookups by it need
      // no separate index, and PRAGMA index_list does not list one (listing_check.listing_id).
      for (const c of columnsOf(db, table)) {
        if (c.pk === 1 && c.type === 'INTEGER') leading.add(c.name);
      }
      for (const fk of foreignKeysOf(db, table)) {
        const first = fk.from[0];
        if (first === 'profile_id') continue;
        expect(leading.has(first), `${table}.${first} -> ${fk.table}`).toBe(true);
      }
    }
  });

  it('adds only nullable or defaulted columns to the tables of 0001, so additions need no rebuild', () => {
    // Columns that 0002 and 0004 add with ALTER TABLE … ADD COLUMN: a NOT NULL column there needs a
    // default, and no column has one (migrations/README.md).
    const added: Record<string, string[]> = {
      store: [
        'consecutive_errors',
        'last_ok_at',
        'last_error_at',
        'last_error',
        'fingerprint_json',
      ],
      watch: [
        'paused_at',
        'archived_at',
        'dedupe_key',
        'restock_enabled_at',
        'lookup_state',
        'lookup_queued_at',
        'lookup_due_at',
        'lookup_attempts',
        'lookup_error',
        // 0009: the lookup asked for again while it runs (S§5.8).
        'lookup_generation',
      ],
      // 0014: when the watch began tracking the listing (S§5.2 "Currency steering").
      // 0017: what the restock rule passed over while the listing was held (S§5.8).
      // 0021: which of its own page's listings speaks for a link watch (S§5.8).
      watch_listing: ['tracked_since', 'restock_held_through', 'asks'],
      job: ['retry_at'],
      job_run: ['reason', 'coalesced_slots', 'detail_json'],
      channel: ['name', 'created_at', 'disabled_at', 'removed_at'],
      // 0008: the pinned variant and the variants the last read saw (S§5.2); 0009 the
      // identifiers the reads stated (S§5.8); 0018 the platform's id of its product (S§5.8); 0019
      // another product id the shop answered with, and a person's word on it (S§5.8).
      listing: [
        'variant_pin_json',
        'variants_seen_json',
        'identifiers_json',
        'platform_product_id',
        'other_product_json',
      ],
      // 0009: the gone reads since the page last answered, and a moved URL (S§5.8).
      listing_check: ['gone_since', 'gone_reason', 'gone_reads', 'moved_to'],
      // 0020: the tries that got no answer, when their wait was last cut short, and why a failed one
      // ended (S§5.11).
      delivery: ['unanswered', 'woken_at', 'end_reason'],
      // 0010: the endpoint's wire, name, times, prices, probe time and circuit breaker (S§4.4,
      // S§5.7).
      llm_endpoint: [
        'wire',
        'name',
        'created_at',
        'updated_at',
        'disabled_at',
        'price_currency',
        'input_price_nanos_per_mtok',
        'output_price_nanos_per_mtok',
        'cache_read_price_nanos_per_mtok',
        'cache_write_price_nanos_per_mtok',
        'tier2_threshold_tokens',
        'tier2_input_price_nanos_per_mtok',
        'tier2_output_price_nanos_per_mtok',
        'tier2_cache_read_price_nanos_per_mtok',
        'tier2_cache_write_price_nanos_per_mtok',
        'capabilities_probed_at',
        'consecutive_failures',
        'last_failure_at',
        'breaker_open_until',
        // 0013: what the record cannot say in its columns (S§5.7 "Endpoint service").
        'record_meta_json',
        // 0022: when a call last worked, and what the health job holds it to be (S§5.7).
        'worked_at',
        'health_json',
      ],
      // 0010: what the user typed, the market, and the search's times (S§4.2, S§6).
      search_run: [
        'input',
        'country',
        'currency',
        'language',
        'created_at',
        'ended_at',
        'cancel_requested_at',
        // 0015: who started it (NOT NULL with a default: `DEFAULTS`).
        'origin',
      ],
      // 0011: who is recording a harness run, and why one a dead process left was closed.
      run: ['detail_json'],
      // 0012: who made an observation (null: the sweep; `search`: a search run, S§5.6).
      // 0016: what the read stated.
      price_observation: ['origin', 'stated_condition', 'stated_title_id'],
    };
    for (const [table, columns] of Object.entries(added)) {
      const all = columnsOf(db, table);
      expect(
        all.slice(-columns.length).map((c) => c.name),
        table,
      ).toEqual(columns);
      for (const c of all.slice(-columns.length)) {
        const key = `${table}.${c.name}`;
        expect(c.notnull, key).toBe(key in DEFAULTS ? 1 : 0);
      }
    }
  });
});
