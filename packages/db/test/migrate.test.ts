import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type Database,
  MIGRATIONS,
  type Migration,
  MigrationError,
  migrate,
  migrationLevel,
  openDatabase,
} from '../src/index.ts';
import { refusal, tableNames } from './fixtures.ts';

const latest = MIGRATIONS.at(-1)?.version ?? 0;

const a: Migration = {
  version: 1,
  name: '0001_a',
  sql: 'CREATE TABLE a (id INTEGER PRIMARY KEY) STRICT;',
};
const b: Migration = {
  version: 2,
  name: '0002_b',
  sql: 'CREATE TABLE b (id INTEGER PRIMARY KEY, a_id INTEGER NOT NULL REFERENCES a (id)) STRICT;',
};
const c: Migration = {
  version: 3,
  name: '0003_c',
  sql: 'CREATE TABLE c (id INTEGER PRIMARY KEY) STRICT;',
};

function recorded(db: Database) {
  return db.orm.all<{ version: number; name: string }>(
    sql`select version, name from schema_migration order by version`,
  );
}

function schemaText(db: Database): string {
  return db.orm
    .all<{ sql: string | null }>(sql`select sql from sqlite_schema order by type, name`)
    .map((r) => r.sql)
    .join('\n');
}

function expectRefused(act: () => unknown, code: MigrationError['code']) {
  try {
    act();
  } catch (error) {
    expect(error).toBeInstanceOf(MigrationError);
    expect((error as MigrationError).code).toBe(code);
    return;
  }
  expect.fail(`expected a MigrationError with code ${code}`);
}

describe('migrate', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('migrates a fresh database and reports the level', () => {
    const db = openDatabase(':memory:');
    expect(migrationLevel(db)).toBe(0);
    expect(migrate(db)).toEqual({ level: latest, applied: MIGRATIONS.map((m) => m.version) });
    expect(migrationLevel(db)).toBe(latest);
    expect(tableNames(db)).toContain('price_observation');
    expect(recorded(db).map((r) => r.name)).toEqual(MIGRATIONS.map((m) => m.name));
  });

  it('does nothing on a second run', () => {
    const db = openDatabase(':memory:');
    migrate(db);
    const before = { schema: schemaText(db), recorded: recorded(db) };
    expect(migrate(db)).toEqual({ level: latest, applied: [] });
    expect({ schema: schemaText(db), recorded: recorded(db) }).toEqual(before);
  });

  it('applies only the pending migrations, in order', () => {
    const db = openDatabase(':memory:');
    expect(migrate(db, [a])).toEqual({ level: 1, applied: [1] });
    expect(migrate(db, [a, b, c])).toEqual({ level: 3, applied: [2, 3] });
    expect(recorded(db)).toEqual([
      { version: 1, name: '0001_a' },
      { version: 2, name: '0002_b' },
      { version: 3, name: '0003_c' },
    ]);
  });

  it('applies the pending migrations in one transaction', () => {
    const db = openDatabase(':memory:');
    const broken: Migration = { version: 3, name: '0003_broken', sql: 'CREATE TABLE oops (' };
    expect(() => migrate(db, [a, b, broken])).toThrow();
    expect(migrationLevel(db)).toBe(0);
    expect(tableNames(db)).not.toContain('a');
  });

  it('refuses a database that is ahead of the code', () => {
    const db = openDatabase(':memory:');
    migrate(db, [a, b]);
    const before = schemaText(db);
    expectRefused(() => migrate(db, [a]), 'ahead');
    expect(schemaText(db)).toBe(before);
    expect(migrationLevel(db)).toBe(2);
  });

  it('refuses a recorded migration whose SQL or name has changed', () => {
    const db = openDatabase(':memory:');
    migrate(db, [a]);
    expectRefused(() => migrate(db, [{ ...a, sql: `${a.sql}\n` }]), 'changed');
    expectRefused(() => migrate(db, [{ ...a, name: '0001_renamed' }]), 'changed');
  });

  it('refuses a pending migration older than the level', () => {
    const db = openDatabase(':memory:');
    migrate(db, [a, c]);
    expectRefused(() => migrate(db, [a, b, c]), 'out_of_order');
  });

  it('refuses a list that is not strictly increasing', () => {
    const db = openDatabase(':memory:');
    expectRefused(() => migrate(db, [b, a]), 'invalid_list');
    expectRefused(() => migrate(db, [a, { ...a, name: '0001_again' }]), 'invalid_list');
    expectRefused(() => migrate(db, [{ ...a, version: 0 }]), 'invalid_list');
  });

  it('checks foreign keys before committing and leaves enforcement on', () => {
    const db = openDatabase(':memory:');
    const orphan: Migration = {
      version: 3,
      name: '0003_orphan',
      sql: 'INSERT INTO b (a_id) VALUES (42);',
    };
    expectRefused(() => migrate(db, [a, b, orphan]), 'foreign_key');
    expect(migrationLevel(db)).toBe(0);
    migrate(db, [a, b]);
    expect(db.orm.get<{ foreign_keys: number }>(sql`pragma foreign_keys`)).toEqual({
      foreign_keys: 1,
    });
    expect(refusal(() => db.orm.run(sql`insert into b (a_id) values (42)`))).toMatch(
      /FOREIGN KEY constraint failed/,
    );
  });

  it('is safe at every start-up of a file database', () => {
    dir = mkdtempSync(join(tmpdir(), 'sa-db-'));
    const file = join(dir, 'agentic-dasher.db');
    const first = openDatabase(file);
    expect(migrate(first).applied).toEqual(MIGRATIONS.map((m) => m.version));
    first.close();
    const second = openDatabase(file);
    try {
      expect(migrate(second)).toEqual({ level: latest, applied: [] });
      expect(migrationLevel(second)).toBe(latest);
    } finally {
      second.close();
    }
  });
});

// Rows a level-1 database could hold, written with the SQL of 0001 (the Drizzle definitions
// describe level 2). One row of each table 0002 changes, and the rows they point at.
const LEVEL_1_ROWS = `
INSERT INTO profile (id) VALUES (1);
INSERT INTO store (id, host, market_prefix, platform, base_currency, is_shop, trust_tier,
  trust_reasons_json, source)
  VALUES (1, 'shop.example.ca', '', 'shopify', 'CAD', 'yes', 'known', '[]', 'read');
INSERT INTO listing (id, store_id, channel, url_canonical, seller_kind, condition, currency, title,
  variant_json, trackable, first_seen_at, last_seen_at, consecutive_errors)
  VALUES (1, 1, 'retail', 'https://shop.example.ca/products/a', 'first_party', 'new', 'CAD', 'A',
  '{}', 1, '2026-11-17T09:00:00.000Z', '2026-11-17T09:00:00.000Z', 0);
INSERT INTO price_observation (id, listing_id, observed_at, currency, sticker, shipping_status,
  missing_components_json, availability, read_path, rung, raw_candidates_json)
  VALUES (1, 1, '2026-11-17T09:00:00.000Z', 'CAD', 44999, 'unknown', '["shipping","tax"]', 'in',
  'json_ld', 'http', '[{"method":"json_ld","confidence":0.9,"value":"449.99"}]');
INSERT INTO watch (id, profile_id, kind, input, market, rules_json, cooldown_s, created_at)
  VALUES (1, 1, 'product', 'https://shop.example.ca/products/a', 'CA', '{}', 43200,
  '2026-11-17T08:59:00.000Z');
INSERT INTO watch_listing (id, profile_id, watch_id, listing_id, role, added_by)
  VALUES (1, 1, 1, 1, 'tracked', 'user');
INSERT INTO channel (id, profile_id, type, config_json) VALUES (1, 1, 'in_app', '{}');
INSERT INTO notification_event (id, profile_id, key, kind, created_at, watch_id, listing_id,
  observation_id)
  VALUES (1, 1, 'price_drop:1:1', 'price_drop', '2026-11-17T09:00:01.000Z', 1, 1, 1);
INSERT INTO delivery (id, profile_id, event_id, channel_id, state, attempts, outcome, accepted_at)
  VALUES (1, 1, 1, 1, 'accepted', 1, 'accepted', '2026-11-17T09:00:02.000Z');
INSERT INTO job (id, name, cron, next_run_at, deadline_ms, network_gate)
  VALUES (1, 'sweep', '*/30 * * * *', '2026-11-17T09:30:00.000Z', 600000, 1);
INSERT INTO job_run (id, job_id, status, started_at, ended_at)
  VALUES (1, 1, 'completed', '2026-11-17T09:00:00.000Z', '2026-11-17T09:00:40.000Z'),
  (2, 1, 'running', '2026-11-17T09:30:00.000Z', NULL);
`;

describe('migration 0002', () => {
  const level1 = () => {
    const db = openDatabase(':memory:');
    migrate(db, MIGRATIONS.slice(0, 1));
    expect(migrationLevel(db)).toBe(1);
    db.exec(LEVEL_1_ROWS);
    return db;
  };
  const snapshot = (db: Database, table: string, columns: string) =>
    db.orm.all(sql.raw(`SELECT ${columns} FROM ${table} ORDER BY 1`));

  it('takes a fresh database from level 0 to level 2', () => {
    const db = openDatabase(':memory:');
    expect(migrate(db, MIGRATIONS.slice(0, 2))).toEqual({ level: 2, applied: [1, 2] });
    expect(MIGRATIONS.slice(0, 2).map((m) => m.name)).toEqual([
      '0001_initial',
      '0002_phase1_state',
    ]);
  });

  it('upgrades a level-1 database with rows in it to level 2, keeping every row', () => {
    const db = level1();
    const tables = ['store', 'listing', 'watch', 'channel', 'delivery', 'job', 'job_run'];
    const before = tables.map((t) => snapshot(db, t, '*'));

    expect(migrate(db, MIGRATIONS.slice(0, 2))).toEqual({ level: 2, applied: [2] });

    // The rows of 0001 keep every value they had; the columns 0002 adds read as not recorded.
    for (const [i, table] of tables.entries()) {
      const width = Object.keys((before[i] as Record<string, unknown>[])[0] ?? {}).length;
      const after = snapshot(db, table, '*') as Record<string, unknown>[];
      expect(after.map((r) => Object.fromEntries(Object.entries(r).slice(0, width)))).toEqual(
        before[i],
      );
      for (const r of after) {
        for (const value of Object.values(r).slice(width)) expect(value, table).toBeNull();
      }
    }
    expect(tableNames(db)).toEqual(
      expect.arrayContaining([
        'domain_registration',
        'host_pacing',
        'listing_check',
        'owner_password',
        'session',
      ]),
    );
    expect(db.orm.all(sql`pragma foreign_key_check`)).toEqual([]);

    // The watch written before 0002 has no dedupe key, so it holds none; a new watch states its
    // key and lookup, and the rules of 0002 hold from here on.
    db.exec(`INSERT INTO watch (id, profile_id, kind, input, market, rules_json, cooldown_s,
      created_at, dedupe_key, lookup_state, lookup_queued_at, lookup_due_at, lookup_attempts)
      VALUES (2, 1, 'product', 'https://shop.example.ca/products/a', 'CA', '{}', 43200,
      '2026-11-18T08:00:00.000Z', 'url:https://shop.example.ca/products/a', 'queued',
      '2026-11-18T08:00:00.000Z', '2026-11-18T08:00:00.000Z', 0)`);
    expect(
      refusal(() =>
        db.exec(
          "INSERT INTO job_run (job_id, status, started_at) VALUES (1, 'running', '2026-11-17T10:00:00.000Z')",
        ),
      ),
    ).toMatch(/UNIQUE constraint failed: job_run.job_id/);
  });

  it('refuses a level-1 job run whose status and end disagree, and stays at level 1', () => {
    const db = level1();
    db.exec(
      "INSERT INTO job_run (id, job_id, status, started_at) VALUES (3, 1, 'completed', '2026-11-17T09:00:00.000Z')",
    );
    // ALTER TABLE tests the added CHECK against every row; SQLite names no constraint then.
    expect(() => migrate(db)).toThrow(/CHECK constraint failed/);
    expect(migrationLevel(db)).toBe(1);
    expect(tableNames(db)).not.toContain('session');
  });
});

describe('migration 0003', () => {
  it('bounds legacy restock decisions to existing observations at their cutoff', () => {
    const db = openDatabase(':memory:');
    try {
      migrate(db, MIGRATIONS.slice(0, 1));
      db.exec(LEVEL_1_ROWS);
      migrate(db, MIGRATIONS.slice(0, 2));
      db.exec(`INSERT INTO notification_event (profile_id, key, kind, created_at, watch_id, listing_id, observation_id)
        VALUES (1, 'old-restock', 'restock', '2026-11-17T09:01:00.000Z', 1, 1, 1)`);
      const append = (at: string) =>
        db.orm.run(sql`
        insert into price_observation (listing_id, observed_at, currency, sticker, shipping_status,
          missing_components_json, availability, read_path, rung, raw_candidates_json)
        select listing_id, ${at}, currency, sticker, shipping_status,
          missing_components_json, availability, read_path, rung, raw_candidates_json
        from price_observation where id = 1`);
      append('2026-11-17T09:00:30.000Z');
      append('2026-11-17T09:02:00.000Z');
      expect(migrate(db, MIGRATIONS.slice(0, 3))).toEqual({ level: 3, applied: [3] });
      append('2026-11-17T09:01:00.000Z');
      const covered = db.orm.all(
        sql`select event_id, listing_id, through_observation_id, source from restock_coverage`,
      );
      expect(covered).toEqual([
        { event_id: 2, listing_id: 1, through_observation_id: 2, source: 'legacy' },
      ]);
      expect(migrate(db, MIGRATIONS.slice(0, 3)).applied).toEqual([]);
      expect(() => db.exec('DELETE FROM restock_coverage')).toThrow(/immutable/);
      expect(() => db.exec("UPDATE restock_coverage SET source = 'decision'")).toThrow(/immutable/);
      expect(() =>
        db.exec('INSERT OR REPLACE INTO restock_coverage SELECT * FROM restock_coverage'),
      ).toThrow(/never replaced/);
    } finally {
      db.close();
    }
  });
});

describe('migration 0004', () => {
  it('preserves a level-three storefront and leaves its fingerprint uncached', () => {
    const db = openDatabase(':memory:');
    try {
      migrate(db, MIGRATIONS.slice(0, 1));
      db.exec(LEVEL_1_ROWS);
      migrate(db, MIGRATIONS.slice(0, 3));
      const stores = () => db.orm.all(sql`select id,host,is_shop,trust_tier,source from store`);
      const before = stores();
      expect(migrate(db, MIGRATIONS.slice(0, 4))).toEqual({ level: 4, applied: [4] });
      expect(stores()).toEqual(before);
      expect(db.orm.get(sql`select fingerprint_json from store`)).toEqual({
        fingerprint_json: null,
      });
      expect(() => db.exec("update store set fingerprint_json = '[]'")).toThrow();
    } finally {
      db.close();
    }
  });
});

describe('migration 0005', () => {
  it('seeks by listing, availability and time for both stock transition observations', () => {
    const db = openDatabase(':memory:');
    try {
      migrate(db, MIGRATIONS.slice(0, 1));
      db.exec(LEVEL_1_ROWS);
      migrate(db, MIGRATIONS.slice(0, 4));
      const count = db.orm.get(sql`select count(*) as n from price_observation`);
      migrate(db);
      for (const query of [
        sql`select * from price_observation indexed by price_observation_stock_time_idx where listing_id = 1 and availability = 'out'
          and (observed_at,id) < ('2026-12-01',2) order by observed_at desc,id desc limit 1`,
        sql`select * from price_observation indexed by price_observation_stock_time_idx where listing_id = 1 and availability = 'in'
          and (observed_at,id) > ('2026-11-01',1) and (observed_at,id) < ('2026-12-01',2)
          order by observed_at,id limit 1`,
      ]) {
        const plan = db.orm.all<{ detail: string }>(sql`explain query plan ${query}`);
        expect(plan.map((p) => p.detail).join(' ')).toMatch(
          /SEARCH .*listing_id=\? AND availability=\? AND observed_at/,
        );
      }
      expect(db.orm.get(sql`select count(*) as n from price_observation`)).toEqual(count);
    } finally {
      db.close();
    }
  });
});

describe('migration 0006', () => {
  it('keeps existing domain facts and allows exactly ten timing slots', () => {
    const db = openDatabase(':memory:');
    try {
      migrate(db, MIGRATIONS.slice(0, 5));
      db.exec(
        "insert into domain_registration values ('example.ca',NULL,'2026-11-01T00:00:00.000Z')",
      );
      expect(migrate(db, MIGRATIONS.slice(0, 6))).toEqual({ level: 6, applied: [6] });
      expect(db.orm.get(sql`select domain from domain_registration`)).toEqual({
        domain: 'example.ca',
      });
      for (let slot = 0; slot < 10; slot++)
        db.orm.run(sql`insert into rdap_request_start values (${slot},'2026-11-01T00:00:00.000Z')`);
      expect(() =>
        db.exec("insert into rdap_request_start values (10,'2026-11-01T00:00:00.000Z')"),
      ).toThrow();
    } finally {
      db.close();
    }
  });
});

describe('migration listing_variant_pin', () => {
  // Found by name, so the test still holds when the file is renumbered as it merges.
  const at = MIGRATIONS.findIndex((m) => m.name.endsWith('_listing_variant_pin'));
  it('keeps every listing as it was, with no pin and no variants seen, and takes only JSON objects', () => {
    expect(at).toBeGreaterThan(5);
    const db = openDatabase(':memory:');
    try {
      migrate(db, MIGRATIONS.slice(0, 1));
      db.exec(LEVEL_1_ROWS);
      migrate(db, MIGRATIONS.slice(0, at));
      const before = db.orm.all(sql`select id, url_canonical, variant_json from listing`);
      expect(before.length).toBeGreaterThan(0);
      const version = MIGRATIONS[at]?.version ?? 0;
      expect(migrate(db, MIGRATIONS.slice(0, at + 1))).toEqual({
        level: version,
        applied: [version],
      });
      expect(db.orm.all(sql`select id, url_canonical, variant_json from listing`)).toEqual(before);
      expect(
        db.orm.all(
          sql`select id from listing where variant_pin_json is not null or variants_seen_json is not null`,
        ),
      ).toEqual([]);
      const pin = '{"by":"default","key":"sku:A","selector":{"sku":"A"},"label":"A"}';
      db.orm.run(sql`update listing set variant_pin_json = ${pin}, variants_seen_json = '{}'`);
      for (const bad of ['[]', '"x"', '{x:1}']) {
        expect(() => db.orm.run(sql`update listing set variant_pin_json = ${bad}`)).toThrow();
        expect(() => db.orm.run(sql`update listing set variants_seen_json = ${bad}`)).toThrow();
      }
    } finally {
      db.close();
    }
  });
});

describe('migration gone_listings', () => {
  // Found by name, so the test still holds when the file is renumbered as it merges.
  const at = MIGRATIONS.findIndex((m) => m.name.endsWith('_gone_listings'));
  it('keeps every listing_check, listing and watch row as it was, and adds an empty per-watch block list', () => {
    expect(at).toBeGreaterThan(7);
    const db = openDatabase(':memory:');
    try {
      migrate(db, MIGRATIONS.slice(0, 1));
      db.exec(LEVEL_1_ROWS);
      migrate(db, MIGRATIONS.slice(0, at));
      db.exec(`INSERT INTO listing_check (listing_id, next_check_at, last_read_at, first_error_at,
        last_error) VALUES (1, '2026-11-29T10:00:00.000Z', '2026-11-29T09:30:00.000Z',
        '2026-11-29T09:30:00.000Z', 'no_price')`);
      const before = db.orm.all(sql`select * from listing_check`);
      const listings = db.orm.all(sql`select * from listing`);
      const watches = db.orm.all(sql`select * from watch`);
      const version = MIGRATIONS[at]?.version ?? 0;
      expect(migrate(db, MIGRATIONS.slice(0, at + 1))).toEqual({
        level: version,
        applied: [version],
      });
      expect(
        db.orm.all(
          sql`select listing_id, next_check_at, last_read_at, first_error_at, last_error from listing_check`,
        ),
      ).toEqual(before);
      expect(
        db.orm.get(sql`select gone_since, gone_reason, gone_reads, moved_to from listing_check`),
      ).toEqual({ gone_since: null, gone_reason: null, gone_reads: null, moved_to: null });
      const without = (rows: unknown[], column: string) =>
        rows.map((r) => {
          const { [column]: added, ...rest } = r as Record<string, unknown>;
          expect(added, column).toBeNull();
          return rest;
        });
      expect(without(db.orm.all(sql`select * from listing`), 'identifiers_json')).toEqual(listings);
      expect(without(db.orm.all(sql`select * from watch`), 'lookup_generation')).toEqual(watches);
      expect(db.orm.get(sql`select count(*) as n from watch_blocked_url`)).toEqual({ n: 0 });

      // A run of gone reads: its first time, latest reason and count together, never after the
      // last read.
      db.exec(`UPDATE listing_check SET gone_since = '2026-11-29T09:30:00.000Z',
        gone_reason = 'redirected_listing', gone_reads = 2,
        moved_to = 'https://shop.example.ca/products/b'`);
      for (const bad of [
        'gone_reason = NULL',
        'gone_since = NULL',
        'gone_reads = NULL',
        'gone_reads = 0',
        "gone_since = '2026-11-29T09:31:00.000Z'",
        "gone_since = '2026-11-29 09:30'",
        "gone_reason = ''",
        "moved_to = ''",
      ]) {
        expect(() => db.exec(`UPDATE listing_check SET ${bad}`), bad).toThrow();
      }
      db.exec('UPDATE listing_check SET gone_since = NULL, gone_reason = NULL, gone_reads = NULL');

      // The identifiers a read stated: a JSON object, or none.
      db.exec(`UPDATE listing SET identifiers_json = '{"brand":"Acme","mpn":"ZX100","gtin":null}'`);
      for (const bad of ["'[]'", "'Acme'", "''"]) {
        expect(() => db.exec(`UPDATE listing SET identifiers_json = ${bad}`), bad).toThrow();
      }
      // A lookup asked for again: null (never) or a positive count.
      db.exec('UPDATE watch SET lookup_generation = 2');
      for (const bad of ['0', '-1']) {
        expect(() => db.exec(`UPDATE watch SET lookup_generation = ${bad}`), bad).toThrow();
      }

      db.exec(`INSERT INTO watch_blocked_url (id, profile_id, watch_id, url_canonical, listing_id,
        reason, blocked_at) VALUES (1, 1, 1, 'https://shop.example.ca/products/a', 1, 'not_found',
        '2026-11-29T10:30:00.000Z')`);
      for (const row of [
        // The same listing twice for one watch (whatever URL it is given).
        "(2, 1, 1, 'https://shop.example.ca/products/a', 1, 'not_found', '2026-11-29T10:30:00.000Z')",
        "(2, 1, 1, 'https://shop.example.ca/products/c', 1, 'not_found', '2026-11-29T10:30:00.000Z')",
        "(2, 1, 1, '', 1, 'not_found', '2026-11-29T10:30:00.000Z')",
        "(2, 1, 1, 'https://shop.example.ca/products/c', 1, '', '2026-11-29T10:30:00.000Z')",
        "(2, 1, 1, 'https://shop.example.ca/products/c', 1, 'not_found', '2026-11-29')",
        // A watch or a listing that does not exist.
        "(2, 1, 9, 'https://shop.example.ca/products/c', 1, 'not_found', '2026-11-29T10:30:00.000Z')",
        "(2, 1, 1, 'https://shop.example.ca/products/c', 9, 'not_found', '2026-11-29T10:30:00.000Z')",
      ]) {
        expect(() => db.exec(`INSERT INTO watch_blocked_url VALUES ${row}`), row).toThrow();
      }
    } finally {
      db.close();
    }
  });
});

describe('migration phase2_state', () => {
  // Found by name, so the test still holds when the file is renumbered as it merges.
  const at = MIGRATIONS.findIndex((m) => m.name.endsWith('_phase2_state'));
  const version = MIGRATIONS[at]?.version ?? 0;

  // A level-9 database holding what Phase 1 writes, and the two tables 0010 changes written with
  // the columns they had before it (no build wrote either, but nothing in SQL stopped one).
  const level9 = () => {
    const db = openDatabase(':memory:');
    migrate(db, MIGRATIONS.slice(0, 1));
    db.exec(LEVEL_1_ROWS);
    migrate(db, MIGRATIONS.slice(0, at));
    db.exec(`INSERT INTO llm_endpoint (id, base_url, auth_enc, model_id, role, capabilities_json)
      VALUES (1, 'http://localhost:11434/v1', NULL, 'qwen3:8b', 'judge', '{"supportsTools":true}');
      INSERT INTO search_run (id, profile_id, intent_json, mode, budget_json, status, coverage_json,
        result_json, run_id)
      VALUES (1, 1, NULL, 'fast', '{}', 'completed', '{"sources":[]}', '{"exact":[]}', NULL),
        (2, 1, NULL, 'fast', '{}', 'queued', NULL, NULL, NULL);`);
    return db;
  };

  it('takes a fresh database from level 0 to level 10', () => {
    expect(at).toBe(9);
    const db = openDatabase(':memory:');
    try {
      expect(migrate(db, MIGRATIONS.slice(0, at + 1))).toEqual({
        level: 10,
        applied: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      });
      expect(tableNames(db)).toEqual(
        expect.arrayContaining(['search_event', 'search_query_cache', 'search_engine_bucket']),
      );
    } finally {
      db.close();
    }
  });

  it('upgrades a level-9 database with rows in it, keeping every value and adding nulls', () => {
    const db = level9();
    try {
      const tables = ['llm_endpoint', 'search_run', 'watch', 'listing', 'delivery', 'job_run'];
      const before = tables.map((t) => db.orm.all(sql.raw(`SELECT * FROM ${t} ORDER BY 1`)));
      expect(migrate(db, MIGRATIONS.slice(0, at + 1))).toEqual({
        level: version,
        applied: [version],
      });

      for (const [i, table] of tables.entries()) {
        const old = before[i] as Record<string, unknown>[];
        const width = Object.keys(old[0] ?? {}).length;
        expect(old.length, table).toBeGreaterThan(0);
        const after = db.orm.all(sql.raw(`SELECT * FROM ${table} ORDER BY 1`)) as Record<
          string,
          unknown
        >[];
        expect(after.map((r) => Object.fromEntries(Object.entries(r).slice(0, width)))).toEqual(
          old,
        );
        // Only llm_endpoint and search_run gain columns; on rows written before 0010 they read as
        // not recorded.
        for (const r of after) {
          for (const value of Object.values(r).slice(width)) expect(value, table).toBeNull();
        }
      }
      for (const table of ['search_event', 'search_query_cache', 'search_engine_bucket']) {
        expect(db.orm.get(sql.raw(`SELECT count(*) AS n FROM ${table}`)), table).toEqual({ n: 0 });
      }
      expect(db.orm.all(sql`pragma foreign_key_check`)).toEqual([]);

      // The rules of 0010 hold from here on. A legacy endpoint is in use for its role, so a second
      // judge is refused until it is switched off; a new endpoint states its wire and name.
      const judge = `INSERT INTO llm_endpoint (id, base_url, model_id, role, wire, name, created_at,
        updated_at, consecutive_failures) VALUES (2, 'https://api.anthropic.com', 'claude-haiku-5-5',
        'judge', 'anthropic_messages', 'Haiku', '2026-12-07T10:00:00.000Z',
        '2026-12-07T10:00:00.000Z', 0)`;
      expect(refusal(() => db.exec(judge))).toMatch(/UNIQUE constraint failed: llm_endpoint.role/);
      db.exec("UPDATE llm_endpoint SET disabled_at = '2026-12-07T09:59:00.000Z' WHERE id = 1");
      db.exec(judge);
      expect(
        refusal(() =>
          db.exec(
            `INSERT INTO llm_endpoint (id, base_url, model_id, role) VALUES (3, 'x', 'y', 'chat')`,
          ),
        ),
      ).toMatch(/states its wire/);

      // A legacy search run keeps its nulls and can still finish; a new one is saved with its
      // input, time and market, and its events are logged.
      db.exec("UPDATE search_run SET status = 'failed' WHERE id = 2");
      expect(
        refusal(() =>
          db.exec(`INSERT INTO search_run (id, profile_id, mode, budget_json, status)
            VALUES (3, 1, 'fast', '{}', 'queued')`),
        ),
      ).toMatch(/input, creation time and market/);
      db.exec(`INSERT INTO search_run (id, profile_id, mode, budget_json, status, input, country,
          currency, language, created_at)
        VALUES (3, 1, 'fast', '{}', 'queued', 'usb-c charger', 'CA', 'CAD', 'en-CA',
          '2026-12-07T10:00:00.000Z');
        INSERT INTO search_event (id, search_run_id, profile_id, seq, event, payload_json, created_at)
        VALUES (1, 3, 1, 1, 'end', '{"status":"failed","coverage":{"sources":[]}}',
          '2026-12-07T10:00:01.000Z');`);
      expect(db.orm.get(sql`select count(*) as n from search_event`)).toEqual({ n: 1 });
    } finally {
      db.close();
    }
  });
});

describe('migration tranco_list', () => {
  // Found by name, so the test still holds if the file is renumbered when it merges.
  const at = MIGRATIONS.findIndex((m) => m.name.endsWith('_tranco_list'));

  it('adds an empty one-list store beside the existing stores, refusing malformed rows', () => {
    expect(at).toBeGreaterThan(5);
    const db = openDatabase(':memory:');
    try {
      migrate(db, MIGRATIONS.slice(0, at));
      db.exec(
        "insert into domain_registration values ('example.ca',NULL,'2026-11-01T00:00:00.000Z')",
      );
      const version = MIGRATIONS[at]?.version ?? 0;
      expect(migrate(db, MIGRATIONS.slice(0, at + 1))).toEqual({
        level: version,
        applied: [version],
      });
      expect(db.orm.get(sql`select count(*) as n from domain_registration`)).toEqual({ n: 1 });
      expect(db.orm.get(sql`select count(*) as n from tranco_list`)).toEqual({ n: 0 });
      expect(db.orm.get(sql`select count(*) as n from tranco_rank`)).toEqual({ n: 0 });

      db.exec(
        "insert into tranco_list values (1,'PY22J','2026-11-26',1000000,'2026-11-29T00:00:00.000Z')",
      );
      for (const row of [
        // A second list row: the table holds one list.
        "(2,'PY22J','2026-11-26',1,'2026-11-29T00:00:00.000Z')",
        "(1,'py22j','2026-11-26',1,'2026-11-29T00:00:00.000Z')",
        "(1,'PY 2J','2026-11-26',1,'2026-11-29T00:00:00.000Z')",
        "(1,'','2026-11-26',1,'2026-11-29T00:00:00.000Z')",
        "(1,'PY22J','2026-11-31',1,'2026-11-29T00:00:00.000Z')",
        "(1,'PY22J','26 November 2026',1,'2026-11-29T00:00:00.000Z')",
        "(1,'PY22J','2026-11-26',0,'2026-11-29T00:00:00.000Z')",
        "(1,'PY22J','2026-11-26',1000001,'2026-11-29T00:00:00.000Z')",
        "(1,'PY22J','2026-11-26',1,'2026-11-29')",
      ])
        expect(() => db.exec(`insert or replace into tranco_list values ${row}`), row).toThrow();

      db.exec("insert into tranco_rank values ('google.com',1),('_wildcard_.ph',5035)");
      for (const row of [
        "('google.com',2)",
        "('Example.com',3)",
        "('example.com',0)",
        "('example.com',1000001)",
        "('example.com',3.5)",
        "('com',3)",
        "('',3)",
        `('${'a'.repeat(250)}.com',3)`,
      ])
        expect(() => db.exec(`insert into tranco_rank values ${row}`), row).toThrow();
      // Keyed by domain alone: one B-tree, no rowid.
      expect(db.orm.get(sql`select wr from pragma_table_list where name = 'tranco_rank'`)).toEqual({
        wr: 1,
      });
      const plan = db.orm.all<{ detail: string }>(
        sql`explain query plan select rank from tranco_rank where domain = 'google.com'`,
      );
      expect(plan.map((p) => p.detail).join(' ')).toMatch(/SEARCH tranco_rank USING PRIMARY KEY/);
    } finally {
      db.close();
    }
  });
});

describe('migration run_detail', () => {
  // Found by name, so the test still holds when the file is renumbered as it merges.
  const at = MIGRATIONS.findIndex((m) => m.name.endsWith('_run_detail'));
  const version = MIGRATIONS[at]?.version ?? 0;

  // A level-10 database holding harness runs as 0001 stores them: a finished run with a model call
  // and a tool call, and one left running.
  const level10 = () => {
    const db = openDatabase(':memory:');
    migrate(db, MIGRATIONS.slice(0, 1));
    db.exec(LEVEL_1_ROWS);
    migrate(db, MIGRATIONS.slice(0, at));
    db.exec(`INSERT INTO run (id, profile_id, type, status, started_at, ended_at, max_turns,
        deadline_ms, max_input_tokens, max_spend_nanos, spend_currency, budget_hits_json, turns,
        input_tokens, cache_read_input_tokens, cache_write_input_tokens, output_tokens,
        reasoning_output_tokens, cost_source, cost_nanos, cost_currency)
      VALUES (1, 1, 'chat', 'completed', '2026-12-07T10:00:00.000Z', '2026-12-07T10:00:05.000Z', 8,
        90000, 100000, 50000000, 'USD', '["turns"]', 1, 120, 0, 0, 30, 5, 'settings', 150000,
        'USD'),
        (2, 1, 'fast_search', 'running', '2026-12-07T10:01:00.000Z', NULL, 1, 20000, 8000,
        1000000, 'USD', '[]', 0, 0, 0, 0, 0, 0, 'none', NULL, NULL);
      INSERT INTO run_step (id, run_id, profile_id, step_index, operation_name, started_at,
        ended_at, payload_json, role, prompt_version, provider_name, request_model, response_model,
        response_id, finish_reasons_json, input_tokens, cache_read_input_tokens,
        cache_write_input_tokens, output_tokens, reasoning_output_tokens, cost_source, cost_nanos,
        cost_currency, tool_name, tool_call_id, refusal_json)
      VALUES (1, 1, 1, 0, 'chat', '2026-12-07T10:00:00.000Z', '2026-12-07T10:00:03.000Z',
        '{"request":{},"attempts":[]}', 'chat', 'chat-1', 'anthropic_messages', 'claude-haiku-5-5',
        'claude-haiku-5-5', 'msg_1', '["tool_use"]', 120, 0, 0, 30, 5, 'settings', 150000, 'USD',
        NULL, NULL, NULL),
        (2, 1, 1, 1, 'execute_tool', '2026-12-07T10:00:03.000Z', '2026-12-07T10:00:04.000Z', NULL,
        NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
        'search_products', 'call_1',
        '{"code":"unknown_tool","whatTheEngineSaw":"a call","hint":"Call a tool."}');`);
    return db;
  };

  it('takes a fresh database from level 0 to level 11', () => {
    expect(at).toBe(10);
    const db = openDatabase(':memory:');
    try {
      expect(migrate(db, MIGRATIONS.slice(0, at + 1))).toEqual({
        level: 11,
        applied: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
      });
    } finally {
      db.close();
    }
  });

  it('upgrades a level-10 database with runs in it, keeping every value and adding a null', () => {
    const db = level10();
    try {
      const before = ['run', 'run_step'].map((t) =>
        db.orm.all<Record<string, unknown>>(sql.raw(`SELECT * FROM ${t} ORDER BY 1`)),
      );
      expect(migrate(db, MIGRATIONS.slice(0, at + 1))).toEqual({
        level: version,
        applied: [version],
      });
      const [runs, steps] = before as [Record<string, unknown>[], Record<string, unknown>[]];
      expect(runs).toHaveLength(2);
      const after = db.orm.all<Record<string, unknown>>(sql`SELECT * FROM run ORDER BY 1`);
      expect(after.map(({ detail_json: _, ...rest }) => rest)).toEqual(runs);
      expect(after.map((r) => r.detail_json)).toEqual([null, null]);
      expect(db.orm.all(sql`SELECT * FROM run_step ORDER BY 1`)).toEqual(steps);
      expect(db.orm.all(sql`pragma foreign_key_check`)).toEqual([]);

      // The legacy running run can be closed with a reason; the detail holds a JSON object only.
      db.exec(`UPDATE run SET status = 'failed', ended_at = '2026-12-07T10:02:00.000Z',
        detail_json = '{"error":"interrupted"}' WHERE id = 2`);
      for (const bad of [`'[]'`, `'"interrupted"'`, `'{"error":'`]) {
        expect(
          refusal(() => db.exec(`UPDATE run SET detail_json = ${bad} WHERE id = 1`)),
          bad,
        ).toMatch(/CHECK constraint failed/);
      }
    } finally {
      db.close();
    }
  });
});

describe('migration observation_origin', () => {
  // Found by name, so the test still holds when the file is renumbered as it merges.
  const at = MIGRATIONS.findIndex((m) => m.name.endsWith('_observation_origin'));
  const version = MIGRATIONS[at]?.version ?? 0;
  const observation = (id: number, origin: string) =>
    `INSERT INTO price_observation (id, listing_id, observed_at, currency, sticker, shipping_status,
      missing_components_json, availability, read_path, rung, raw_candidates_json, origin)
      VALUES (${id}, 1, '2026-12-15T09:00:00.000Z', 'CAD', 42999, 'unknown', '["shipping","tax"]',
      'in', 'json_ld', 'http', '[{"method":"json_ld","confidence":0.9,"value":"429.99"}]',
      ${origin})`;

  it('takes a fresh database from level 0 to level 12', () => {
    expect(at).toBe(11);
    const db = openDatabase(':memory:');
    try {
      expect(migrate(db, MIGRATIONS.slice(0, at + 1))).toEqual({
        level: 12,
        applied: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
      });
    } finally {
      db.close();
    }
  });

  it('upgrades a level-11 database: every observation keeps its values and reads as the sweep’s', () => {
    const db = openDatabase(':memory:');
    try {
      migrate(db, MIGRATIONS.slice(0, 1));
      db.exec(LEVEL_1_ROWS);
      migrate(db, MIGRATIONS.slice(0, at));
      const tables = ['price_observation', 'listing', 'notification_event'];
      const before = tables.map((t) =>
        db.orm.all<Record<string, unknown>>(sql.raw(`SELECT * FROM ${t} ORDER BY 1`)),
      );
      expect(migrate(db, MIGRATIONS.slice(0, at + 1))).toEqual({
        level: version,
        applied: [version],
      });
      const [observations, ...rest] = before as Record<string, unknown>[][];
      expect(observations).toHaveLength(1);
      const after = db.orm.all<Record<string, unknown>>(
        sql`SELECT * FROM price_observation ORDER BY 1`,
      );
      expect(after.map(({ origin: _, ...row }) => row)).toEqual(observations);
      expect(after.map((r) => r.origin)).toEqual([null]);
      for (const [i, table] of tables.slice(1).entries()) {
        expect(db.orm.all(sql.raw(`SELECT * FROM ${table} ORDER BY 1`)), table).toEqual(rest[i]);
      }
      expect(db.orm.all(sql`pragma foreign_key_check`)).toEqual([]);

      // A search's observation says so; an empty origin is refused; the table stays append-only.
      db.exec(observation(2, `'search'`));
      db.exec(observation(3, 'NULL'));
      expect(refusal(() => db.exec(observation(4, `''`)))).toMatch(/CHECK constraint failed/);
      expect(
        refusal(() => db.exec(`UPDATE price_observation SET origin = 'search' WHERE id = 1`)),
      ).toMatch(/append-only/);
      expect(refusal(() => db.exec('DELETE FROM price_observation WHERE id = 2'))).toMatch(
        /kept forever|price_observation/,
      );
    } finally {
      db.close();
    }
  });
});

describe('migration endpoint_record_meta', () => {
  // Found by name, so the test still holds when the file is renumbered as it merges.
  const at = MIGRATIONS.findIndex((m) => m.name.endsWith('_endpoint_record_meta'));
  const version = MIGRATIONS[at]?.version ?? 0;
  const endpoint = `INSERT INTO llm_endpoint (id, base_url, auth_enc, model_id, role, capabilities_json,
      wire, name, created_at, updated_at, disabled_at, price_currency, input_price_nanos_per_mtok,
      capabilities_probed_at, consecutive_failures)
    VALUES (1, 'https://api.anthropic.com/v1', X'0102', 'claude-haiku-5-5', 'judge',
      '{"supportsTools":"yes"}', 'anthropic_messages', 'Haiku', '2026-12-07T10:00:00.000Z',
      '2026-12-07T10:00:00.000Z', NULL, 'USD', 100000000, '2026-12-07T10:00:00.000Z', 0)`;

  it('takes a fresh database from level 0 to level 13', () => {
    expect(at).toBe(12);
    const db = openDatabase(':memory:');
    try {
      expect(migrate(db, MIGRATIONS.slice(0, at + 1))).toEqual({
        level: 13,
        applied: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13],
      });
    } finally {
      db.close();
    }
  });

  it('upgrades a level-12 database: an endpoint keeps every value and knows nothing of its record', () => {
    const db = openDatabase(':memory:');
    try {
      migrate(db, MIGRATIONS.slice(0, at));
      db.exec(endpoint);
      const before = db.orm.all<Record<string, unknown>>(sql`SELECT * FROM llm_endpoint`);
      expect(migrate(db, MIGRATIONS.slice(0, at + 1))).toEqual({
        level: version,
        applied: [version],
      });
      const after = db.orm.all<Record<string, unknown>>(sql`SELECT * FROM llm_endpoint`);
      expect(after.map(({ record_meta_json: _, ...row }) => row)).toEqual(before);
      expect(after.map((r) => r.record_meta_json)).toEqual([null]);
      // A JSON object only.
      db.exec(`UPDATE llm_endpoint SET record_meta_json = '{"lastProbe":null}' WHERE id = 1`);
      for (const bad of [`'[]'`, `'"x"'`, `'{"a":'`, `'null'`]) {
        expect(
          refusal(() => db.exec(`UPDATE llm_endpoint SET record_meta_json = ${bad} WHERE id = 1`)),
          bad,
        ).toMatch(/CHECK constraint failed/);
      }
    } finally {
      db.close();
    }
  });
});

describe('migration watch_listing_tracked_since', () => {
  // Found by name, so the test still holds when the file is renumbered as it merges.
  const at = MIGRATIONS.findIndex((m) => m.name.endsWith('_watch_listing_tracked_since'));
  const version = MIGRATIONS[at]?.version ?? 0;
  // Beside LEVEL_1_ROWS (listing 1 first seen 11-17 09:00, watch 1 made 11-17 08:59, tracked): a
  // listing first seen before a watch made later (a search's listing), and rows of other roles.
  const MORE_ROWS = `
INSERT INTO listing (id, store_id, channel, url_canonical, seller_kind, condition, currency, title,
  variant_json, trackable, first_seen_at, last_seen_at, consecutive_errors)
  VALUES (2, 1, 'retail', 'https://shop.example.ca/products/b', 'first_party', 'new', 'CAD', 'B',
  '{}', 1, '2026-11-10T09:00:00.000Z', '2026-11-10T09:00:00.000Z', 0);
INSERT INTO watch (id, profile_id, kind, input, market, rules_json, cooldown_s, created_at)
  VALUES (2, 1, 'product', 'https://shop.example.ca/products/b', 'CA', '{}', 43200,
  '2026-11-18T10:00:00.000Z');
INSERT INTO watch_listing (id, profile_id, watch_id, listing_id, role, added_by)
  VALUES (2, 1, 2, 2, 'tracked', 'user'), (3, 1, 1, 2, 'candidate', 'discovery'),
  (4, 1, 2, 1, 'excluded', 'user');
`;
  const schemaRows = (db: Database) =>
    db.orm.all<{ type: string; name: string; sql: string | null }>(
      sql`select type, name, sql from sqlite_master
        where not (type = 'table' and name = 'watch_listing') order by type, name`,
    );

  it('takes a fresh database from level 0 to level 14', () => {
    expect(at).toBe(13);
    const db = openDatabase(':memory:');
    try {
      expect(migrate(db, MIGRATIONS.slice(0, at + 1))).toEqual({
        level: 14,
        applied: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14],
      });
    } finally {
      db.close();
    }
  });

  it('upgrades a level-13 database: a tracked link gets the later of first seen and its watch made, others null', () => {
    const db = openDatabase(':memory:');
    const fresh = openDatabase(':memory:');
    try {
      migrate(db, MIGRATIONS.slice(0, 1));
      db.exec(LEVEL_1_ROWS);
      db.exec(MORE_ROWS);
      migrate(db, MIGRATIONS.slice(0, at));
      const tables = ['watch_listing', 'listing', 'watch'];
      const before = tables.map((t) =>
        db.orm.all<Record<string, unknown>>(sql.raw(`SELECT * FROM ${t} ORDER BY 1`)),
      );
      const schemaBefore = schemaRows(db);
      expect(migrate(db, MIGRATIONS.slice(0, at + 1))).toEqual({
        level: version,
        applied: [version],
      });
      const [links, ...rest] = before as Record<string, unknown>[][];
      expect(links).toHaveLength(4);
      const after = db.orm.all<Record<string, unknown>>(
        sql`SELECT * FROM watch_listing ORDER BY 1`,
      );
      expect(after.map(({ tracked_since: _, ...row }) => row)).toEqual(links);
      expect(after.map((r) => r.tracked_since)).toEqual([
        // Listing first seen after its watch was made: first seen.
        '2026-11-17T09:00:00.000Z',
        // Listing first seen before its watch was made (a search's): the watch's creation.
        '2026-11-18T10:00:00.000Z',
        null,
        null,
      ]);
      for (const [i, table] of tables.slice(1).entries()) {
        expect(db.orm.all(sql.raw(`SELECT * FROM ${table} ORDER BY 1`)), table).toEqual(rest[i]);
      }
      // Every index, trigger and other table as it was; the table's own CREATE gains the column.
      expect(schemaRows(db)).toEqual(schemaBefore);
      expect(db.orm.all(sql`pragma foreign_key_check`)).toEqual([]);
      // Run again, nothing happens; a fresh database ends in the same schema.
      const all = MIGRATIONS.slice(0, at + 1);
      expect(migrate(db, all)).toEqual({ level: version, applied: [] });
      migrate(fresh, all);
      expect(schemaText(fresh)).toBe(schemaText(db));
      // Only a timestamp in 0001's form.
      db.exec(`UPDATE watch_listing SET tracked_since = '2026-12-16T09:00:00.000Z' WHERE id = 3`);
      for (const bad of [`''`, `'yesterday'`, `'2026-12-16 09:00:00'`]) {
        expect(
          refusal(() => db.exec(`UPDATE watch_listing SET tracked_since = ${bad} WHERE id = 3`)),
          bad,
        ).toMatch(/CHECK constraint failed/);
      }
    } finally {
      db.close();
      fresh.close();
    }
  });
});

describe('migration chat', () => {
  // Found by name, so the test still holds when the file is renumbered as it merges.
  const at = MIGRATIONS.findIndex((m) => m.name.endsWith('_chat'));
  const version = MIGRATIONS[at]?.version ?? 0;
  const NEW_TABLES = ['chat_conversation', 'chat_message', 'chat_proposal'];

  /** A level-14 database with thousands of searches and watches, as Phase 2 leaves one. */
  const level14 = () => {
    const db = openDatabase(':memory:');
    migrate(db, MIGRATIONS.slice(0, 1));
    db.exec(LEVEL_1_ROWS);
    migrate(db, MIGRATIONS.slice(0, at));
    db.exec(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000)
      INSERT INTO search_run (id, profile_id, mode, budget_json, status, input, country, currency,
        language, created_at, ended_at)
      SELECT i, 1, 'fast', '{}', CASE i % 2 WHEN 0 THEN 'completed' ELSE 'running' END,
        'search ' || i, 'CA', 'CAD', 'en-CA', '2026-12-07T10:00:00.000Z',
        CASE i % 2 WHEN 0 THEN '2026-12-07T10:00:30.000Z' END FROM n;
      INSERT INTO search_event (search_run_id, profile_id, seq, event, payload_json, created_at)
      SELECT id, 1, 1, 'end', '{}', created_at FROM search_run WHERE ended_at IS NOT NULL;
      WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i + 1 FROM n WHERE i < 3000)
      INSERT INTO watch (id, profile_id, kind, input, market, rules_json, cooldown_s, created_at,
        dedupe_key, lookup_state, lookup_queued_at, lookup_due_at, lookup_attempts)
      SELECT i, 1, 'query', 'watch ' || i, 'CA', '{}', 43200, '2026-12-07T10:00:00.000Z',
        'query:watch ' || i, 'done', '2026-12-07T10:00:00.000Z', NULL, 1 FROM n;`);
    return db;
  };
  const objects = (db: Database) =>
    db.orm.all<{ type: string; name: string; tbl_name: string; sql: string | null }>(
      sql`select type, name, tbl_name, sql from sqlite_master order by type, name`,
    );

  it('takes a fresh database from level 0 to level 15', () => {
    expect(at).toBe(14);
    const db = openDatabase(':memory:');
    try {
      expect(migrate(db, MIGRATIONS.slice(0, at + 1))).toEqual({
        level: 15,
        applied: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
      });
    } finally {
      db.close();
    }
  });

  it('upgrades a level-14 database with thousands of rows: every value kept, every search the person’s', () => {
    const db = level14();
    const fresh = openDatabase(':memory:');
    try {
      const tables = tableNames(db).filter((t) => t !== 'schema_migration');
      const rowsOf = (t: string) =>
        db.orm.all<Record<string, unknown>>(sql.raw(`SELECT * FROM ${t} ORDER BY 1`));
      const before = new Map(tables.map((t) => [t, rowsOf(t)]));
      expect(before.get('search_run')).toHaveLength(3000);
      expect(before.get('watch')).toHaveLength(3000);
      const was = objects(db);

      expect(migrate(db, MIGRATIONS.slice(0, at + 1))).toEqual({
        level: version,
        applied: [version],
      });

      for (const t of tables) {
        if (t === 'search_run') continue;
        expect(rowsOf(t), t).toEqual(before.get(t));
      }
      const searches = rowsOf('search_run');
      expect(searches.map(({ origin: _, ...row }) => row)).toEqual(before.get('search_run'));
      expect(new Set(searches.map((r) => r.origin))).toEqual(new Set(['user']));

      // Nothing that was there changed but search_run's CREATE, which gains the one column; all
      // that is new belongs to the new tables (sqlite_sequence is what AUTOINCREMENT keeps).
      const now = objects(db);
      const key = (o: { type: string; name: string }) => `${o.type} ${o.name}`;
      const old = new Map(was.map((o) => [key(o), o]));
      for (const o of was) {
        const after = now.find((n) => key(n) === key(o));
        if (key(o) !== 'table search_run') {
          expect(after, key(o)).toEqual(o);
          continue;
        }
        const added = `, origin TEXT NOT NULL DEFAULT 'user' CHECK (origin <> '')`;
        expect(after?.sql?.replace(added, '')).toBe(o.sql);
        expect(after?.sql).not.toBe(o.sql);
      }
      for (const o of now.filter((n) => !old.has(key(n)))) {
        expect([...NEW_TABLES, 'sqlite_sequence'], key(o)).toContain(o.tbl_name);
      }
      expect(db.orm.all(sql`pragma foreign_key_check`)).toEqual([]);

      // A second run is a no-op; a fresh database ends the same; the older build refuses it.
      const all = MIGRATIONS.slice(0, at + 1);
      expect(migrate(db, all)).toEqual({ level: version, applied: [] });
      migrate(fresh, all);
      expect(schemaText(fresh)).toBe(schemaText(db));
      expectRefused(() => migrate(db, MIGRATIONS.slice(0, at)), 'ahead');

      // Stated or not, a search has an origin. Which ones there are is code's to say (vocab.ts), as
      // for an observation's (0012), so a new one needs no rebuild of the table.
      const insert = (columns: string, values: string) =>
        db.exec(`INSERT INTO search_run (profile_id, mode, budget_json, status, input, country,
          currency, language, created_at${columns}) VALUES (1, 'fast', '{}', 'queued', 'x', 'CA',
          'CAD', 'en-CA', '2026-12-22T10:00:00.000Z'${values})`);
      insert('', '');
      insert(', origin', ", 'chat'");
      insert(', origin', ", 'feed'");
      expect(
        rowsOf('search_run')
          .slice(-3)
          .map((r) => r.origin),
      ).toEqual(['user', 'chat', 'feed']);
      for (const bad of ["''", 'NULL']) {
        expect(
          refusal(() => insert(', origin', `, ${bad}`)),
          bad,
        ).toMatch(/constraint failed/);
      }
    } finally {
      db.close();
      fresh.close();
    }
  });
});

describe('migration restock_held_through', () => {
  // Found by name, so the test still holds when the file is renumbered as it merges.
  const at = MIGRATIONS.findIndex((m) => m.name.endsWith('_restock_held_through'));
  const version = MIGRATIONS[at]?.version ?? 0;
  const T = '2026-12-23T09:00:00.000Z';
  const ROLES = ['tracked', 'candidate', 'excluded'];
  const BY = ['user', 'discovery'];

  /** A database as 0016 leaves one: a link of every role and origin on each of five watches (by name
   * and by address, active, paused, archived), with a restock told and covered. */
  const level16 = () => {
    const db = openDatabase(':memory:');
    migrate(db, MIGRATIONS.slice(0, 1));
    db.exec(LEVEL_1_ROWS);
    migrate(db, MIGRATIONS.slice(0, at));
    const states = ROLES.flatMap((role) => BY.map((by) => [role, by] as const));
    for (const [i] of states.entries())
      db.exec(`INSERT INTO listing (id, store_id, channel, url_canonical, seller_kind, condition,
        currency, title, variant_json, trackable, first_seen_at, last_seen_at, consecutive_errors)
        VALUES (${10 + i}, 1, 'retail', 'https://shop.example.ca/products/l${i}', 'first_party',
          '${i % 2 === 0 ? 'refurbished' : 'new'}', 'CAD', 'L${i} Refurbished', '{}', 1, '${T}', '${T}', 0);
        INSERT INTO price_observation (id, listing_id, observed_at, currency, sticker, effective,
          shipping_status, missing_components_json, availability, read_path, rung,
          raw_candidates_json, stated_condition)
        VALUES (${100 + i}, ${10 + i}, '${T}', 'CAD', 1000, 1000, 'unknown', '["shipping","tax"]',
          'in', 'json_ld', 'http', '[{"method":"json_ld","confidence":0.9,"value":"10.00"}]',
          'refurbished')`);
    for (const [n, [kind, paused, archived]] of [
      ['query', false, false],
      ['query', true, false],
      ['query', false, true],
      ['product', false, false],
      ['product', true, false],
    ].entries()) {
      const time = (on: unknown) => (on ? `'${T}'` : 'NULL');
      db.exec(`INSERT INTO watch (id, profile_id, kind, input, market, rules_json, cooldown_s,
        created_at, dedupe_key, lookup_state, lookup_queued_at, lookup_attempts, restock_enabled_at,
        paused_at, archived_at) VALUES (${10 + n}, 1, '${kind}', 'w${n}', 'CA', '{"restock":true}',
        43200, '${T}', 'k:${n}', 'done', '${T}', 1, '${T}', ${time(paused)}, ${time(archived)})`);
      for (const [i, [role, by]] of states.entries())
        db.exec(`INSERT INTO watch_listing (profile_id, watch_id, listing_id, role, added_by,
          tracked_since) VALUES (1, ${10 + n}, ${10 + i}, '${role}', '${by}',
          ${role === 'tracked' ? `'${T}'` : 'NULL'})`);
    }
    db.exec(`INSERT INTO notification_event (id, profile_id, key, kind, created_at, watch_id,
        listing_id, observation_id) VALUES (50, 1, 'restock:10:100', 'restock', '${T}', 10, 10, 100);
      INSERT INTO restock_coverage (profile_id, event_id, listing_id, through_observation_id, source)
        VALUES (1, 50, 10, 100, 'decision')`);
    return db;
  };
  const objects = (db: Database) =>
    db.orm.all<{ type: string; name: string; sql: string | null }>(
      sql`select type, name, sql from sqlite_master order by type, name`,
    );

  it('takes a fresh database from level 0 to level 17', () => {
    expect(at).toBe(16);
    const db = openDatabase(':memory:');
    try {
      expect(migrate(db, MIGRATIONS.slice(0, at + 1))).toEqual({
        level: 17,
        applied: Array.from({ length: 17 }, (_, i) => i + 1),
      });
    } finally {
      db.close();
    }
  });

  it('upgrades a level-16 database with links of every state: every value kept, nothing held', () => {
    const db = level16();
    const fresh = openDatabase(':memory:');
    try {
      const tables = tableNames(db).filter((t) => t !== 'schema_migration');
      const rowsOf = (t: string) =>
        db.orm.all<Record<string, unknown>>(sql.raw(`SELECT * FROM ${t} ORDER BY 1`));
      const before = new Map(tables.map((t) => [t, rowsOf(t)]));
      expect(before.get('watch_listing')).toHaveLength(1 + 5 * 6);
      const was = objects(db);

      expect(migrate(db, MIGRATIONS.slice(0, at + 1))).toEqual({
        level: version,
        applied: [version],
      });

      for (const t of tables)
        if (t !== 'watch_listing') expect(rowsOf(t), t).toEqual(before.get(t));
      const links = rowsOf('watch_listing');
      expect(links.map(({ restock_held_through: _, ...row }) => row)).toEqual(
        before.get('watch_listing'),
      );
      expect(new Set(links.map((r) => r.restock_held_through))).toEqual(new Set([null]));
      // Nothing that was there changed but the one table's CREATE, and nothing came.
      const now = objects(db);
      expect(now.map((o) => o.name)).toEqual(was.map((o) => o.name));
      expect(now.filter((o, i) => o.sql !== was[i]?.sql).map((o) => o.name)).toEqual([
        'watch_listing',
      ]);
      expect(db.orm.all(sql`pragma foreign_key_check`)).toEqual([]);

      // A second run is a no-op; a fresh database ends the same; the older build refuses it.
      const all = MIGRATIONS.slice(0, at + 1);
      expect(migrate(db, all)).toEqual({ level: version, applied: [] });
      migrate(fresh, all);
      expect(schemaText(fresh)).toBe(schemaText(db));
      expectRefused(() => migrate(db, MIGRATIONS.slice(0, at)), 'ahead');

      // An observation's id or nothing, whatever the link's state.
      db.exec('UPDATE watch_listing SET restock_held_through = 100');
      db.exec('UPDATE watch_listing SET restock_held_through = NULL');
      for (const bad of ['0', '-1', '9007199254740992', "'x'"]) {
        expect(
          refusal(() => db.exec(`UPDATE watch_listing SET restock_held_through = ${bad}`)),
          bad,
        ).toMatch(/CHECK constraint failed|cannot store TEXT/);
      }
    } finally {
      db.close();
      fresh.close();
    }
  });
});

describe('migration listing_platform_product_id', () => {
  // Found by name, so the test still holds when the file is renumbered as it merges.
  const at = MIGRATIONS.findIndex((m) => m.name.endsWith('_listing_platform_product_id'));
  const version = MIGRATIONS[at]?.version ?? 0;
  const T = '2026-12-24T09:00:00.000Z';

  /** A database as the migration before it leaves one, with a listing in every state a row can be
   * in: on each platform, live, confirmed gone and failing, with and without a variant's id, a SKU, a
   * pin, the variants last seen, a price, and a title a read gave. */
  const levelBefore = () => {
    const db = openDatabase(':memory:');
    migrate(db, MIGRATIONS.slice(0, 1));
    db.exec(LEVEL_1_ROWS);
    migrate(db, MIGRATIONS.slice(0, at));
    let id = 100;
    for (const [s, platform] of ['shopify', 'woo', 'magento', 'unknown'].entries()) {
      const store = 20 + s;
      db.exec(`INSERT INTO store (id, host, market_prefix, platform, is_shop, trust_tier,
        trust_reasons_json, source, consecutive_errors, base_currency)
        VALUES (${store}, 's${s}.example.ca', '', '${platform}', 'yes', 'known', '[]', 'pasted', 0, 'CAD')`);
      for (const state of ['live', 'gone', 'failing', 'never read']) {
        for (const ids of [true, false]) {
          id++;
          const url = `https://s${s}.example.ca/products/p${id}`;
          const selector = `{"by":"default","key":"id:${id}","selector":{"variantId":"${id}"},"label":"Red","named":true}`;
          const seen = `{"observedAt":"${T}","chosen":"id:${id}","seen":[{"key":"id:${id}","label":"Red","selector":{"variantId":"${id}"}}]}`;
          db.exec(`INSERT INTO listing (id, store_id, channel, url_canonical, external_id, sku,
              seller_kind, condition, currency, title, variant_json, variant_pin_json,
              variants_seen_json, trackable, first_seen_at, last_seen_at, gone_at, consecutive_errors)
            VALUES (${id}, ${store}, 'retail', '${url}', ${ids ? `'${id}'` : 'NULL'},
              ${ids ? `'S-${id}'` : 'NULL'}, 'first_party', 'new', 'CAD',
              '${state === 'never read' ? url : `P${id}`}', '{}', ${ids ? `'${selector}'` : 'NULL'},
              ${ids ? `'${seen}'` : 'NULL'}, 1, '${T}', '${T}',
              ${state === 'gone' ? `'${T}'` : 'NULL'}, ${state === 'failing' ? 4 : 0})`);
          if (state !== 'never read')
            db.exec(`INSERT INTO price_observation (listing_id, observed_at, currency, sticker,
                effective, shipping_status, missing_components_json, availability, read_path, rung,
                raw_candidates_json)
              VALUES (${id}, '${T}', 'CAD', 1000, 1000, 'unknown', '["shipping","tax"]', 'in',
                'platform_json', 'api', '[{"method":"platform_json","confidence":0.9,"value":"10.00"}]')`);
        }
      }
    }
    return db;
  };
  const objects = (db: Database) =>
    db.orm.all<{ type: string; name: string; sql: string | null }>(
      sql`select type, name, sql from sqlite_master order by type, name`,
    );

  it('upgrades a database with listings of every state: every value kept, the column empty', () => {
    expect(at).toBeGreaterThan(0);
    const db = levelBefore();
    const fresh = openDatabase(':memory:');
    try {
      const tables = tableNames(db).filter((t) => t !== 'schema_migration');
      const rowsOf = (t: string) =>
        db.orm.all<Record<string, unknown>>(sql.raw(`SELECT * FROM ${t} ORDER BY 1`));
      const before = new Map(tables.map((t) => [t, rowsOf(t)]));
      expect(before.get('listing')?.filter((r) => Number(r.id) > 100)).toHaveLength(4 * 4 * 2);
      const was = objects(db);

      const all = MIGRATIONS.slice(0, at + 1);
      expect(migrate(db, all)).toEqual({ level: version, applied: [version] });

      for (const t of tables) if (t !== 'listing') expect(rowsOf(t), t).toEqual(before.get(t));
      const listings = rowsOf('listing');
      expect(listings.map(({ platform_product_id: _, ...row }) => row)).toEqual(
        before.get('listing'),
      );
      expect(new Set(listings.map((r) => r.platform_product_id))).toEqual(new Set([null]));
      // Nothing that was there changed but the one table's CREATE, and nothing came.
      const now = objects(db);
      expect(now.map((o) => o.name)).toEqual(was.map((o) => o.name));
      expect(now.filter((o, i) => o.sql !== was[i]?.sql).map((o) => o.name)).toEqual(['listing']);
      expect(db.orm.all(sql`pragma foreign_key_check`)).toEqual([]);

      // A second run is a no-op; a fresh database ends the same; the older build refuses it.
      expect(migrate(db, all)).toEqual({ level: version, applied: [] });
      migrate(fresh, all);
      expect(schemaText(fresh)).toBe(schemaText(db));
      expectRefused(() => migrate(db, MIGRATIONS.slice(0, at)), 'ahead');

      // A platform's id as text, or nothing, whatever the listing's state.
      db.exec("UPDATE listing SET platform_product_id = 'MTA='");
      db.exec('UPDATE listing SET platform_product_id = 7012345678901');
      expect(
        db.orm.get(sql`SELECT DISTINCT typeof(platform_product_id) AS t FROM listing`),
      ).toEqual({ t: 'text' });
      db.exec('UPDATE listing SET platform_product_id = NULL');
      for (const bad of ["''", `'${'9'.repeat(65)}'`]) {
        expect(
          refusal(() => db.exec(`UPDATE listing SET platform_product_id = ${bad}`)),
          bad,
        ).toMatch(/CHECK constraint failed/);
      }
    } finally {
      db.close();
      fresh.close();
    }
  });
});

describe('migration listing_other_product', () => {
  // Found by name, so the test still holds when the file is renumbered as it merges.
  const at = MIGRATIONS.findIndex((m) => m.name.endsWith('_listing_other_product'));
  const version = MIGRATIONS[at]?.version ?? 0;
  const T = '2026-12-24T09:00:00.000Z';
  const insert = (id: number, state: 'live' | 'gone' | 'refused') =>
    `INSERT INTO listing (id, store_id, channel, url_canonical, external_id, sku, seller_kind,
        condition, currency, title, variant_json, trackable, first_seen_at, last_seen_at, gone_at,
        consecutive_errors, platform_product_id)
      VALUES (${id}, 20, 'retail', 'https://s.example.ca/products/p${id}', '${id}1', 'S-${id}',
        'first_party', 'new', 'CAD', 'P${id}', '{}', 1, '${T}', '${T}',
        ${state === 'gone' ? `'${T}'` : 'NULL'}, ${state === 'refused' ? 3 : 0}, '${id}');
     INSERT INTO listing_check (listing_id, next_check_at, last_read_at, first_error_at, last_error)
      VALUES (${id}, '${T}', '${T}', ${state === 'refused' ? `'${T}', 'other_id_here'` : 'NULL, NULL'});`;

  it('upgrades a database with listings of every state: every value kept, the column empty', () => {
    expect(at).toBeGreaterThan(0);
    const db = openDatabase(':memory:');
    const fresh = openDatabase(':memory:');
    try {
      migrate(db, MIGRATIONS.slice(0, 1));
      db.exec(LEVEL_1_ROWS);
      migrate(db, MIGRATIONS.slice(0, at));
      db.exec(`INSERT INTO store (id, host, market_prefix, platform, is_shop, trust_tier,
        trust_reasons_json, source, consecutive_errors, base_currency)
        VALUES (20, 's.example.ca', '', 'shopify', 'yes', 'known', '[]', 'pasted', 0, 'CAD')`);
      db.exec(insert(101, 'live') + insert(102, 'gone') + insert(103, 'refused'));
      const tables = tableNames(db).filter((t) => t !== 'schema_migration');
      const rowsOf = (t: string) =>
        db.orm.all<Record<string, unknown>>(sql.raw(`SELECT * FROM ${t} ORDER BY 1`));
      const before = new Map(tables.map((t) => [t, rowsOf(t)]));

      const all = MIGRATIONS.slice(0, at + 1);
      expect(migrate(db, all)).toEqual({ level: version, applied: [version] });
      for (const t of tables) if (t !== 'listing') expect(rowsOf(t), t).toEqual(before.get(t));
      const listings = rowsOf('listing');
      expect(listings.map(({ other_product_json: _, ...row }) => row)).toEqual(
        before.get('listing'),
      );
      expect(new Set(listings.map((r) => r.other_product_json))).toEqual(new Set([null]));
      expect(db.orm.all(sql`pragma foreign_key_check`)).toEqual([]);

      // A second run is a no-op; a fresh database ends the same; the older build does not start on
      // it, as after any migration, though its statements, which do not name the column, still run.
      expect(migrate(db, all)).toEqual({ level: version, applied: [] });
      migrate(fresh, all);
      expect(schemaText(fresh)).toBe(schemaText(db));
      expectRefused(() => migrate(db, MIGRATIONS.slice(0, at)), 'ahead');
      db.exec(insert(104, 'live'));
      db.exec("UPDATE listing SET title = 'Q', platform_product_id = '7' WHERE id = 104");

      // An object, or nothing.
      db.exec(`UPDATE listing SET other_product_json = '{"refused":{"id":"7","at":"${T}"}}'`);
      db.exec('UPDATE listing SET other_product_json = NULL');
      for (const bad of ["''", "'x'", "'[]'", "'7'", "'null'"]) {
        expect(
          refusal(() => db.exec(`UPDATE listing SET other_product_json = ${bad}`)),
          bad,
        ).toMatch(/CHECK constraint failed/);
      }
    } finally {
      db.close();
      fresh.close();
    }
  });
});

describe('migration watch_listing_asks', () => {
  // Found by name, so the test still holds when the file is renumbered as it merges.
  const at = MIGRATIONS.findIndex((m) => m.name.endsWith('_watch_listing_asks'));
  const version = MIGRATIONS[at]?.version ?? 0;
  const day = (n: number) => `2026-12-${10 + n}T09:00:00.000Z`;
  const PAGE = 'https://shop.example.ca/products/p';
  /** Another page, two of whose versions are confirmed gone. */
  const DEAD = 'https://shop.example.ca/products/dead';
  /** The listings of the cases below, by id. */
  const LISTINGS: Record<number, string> = {
    ...{ 20: PAGE, 21: `${PAGE}#variant=1`, 22: `${PAGE}#variant=2`, 23: `${PAGE}#variant=3` },
    // Two other pages, one whose address begins as the page's does.
    ...{ 24: 'https://shop.example.ca/products/q', 25: `${PAGE}-2` },
    ...{ 26: DEAD, 27: `${DEAD}#variant=1`, 28: `${DEAD}#variant=2` },
  };
  const GONE = [26, 27];
  type Link = [listing: number, role: string, by: string, since: string | null];
  interface Case {
    says: string;
    input?: string;
    kind?: string;
    archived?: true;
    paused?: true;
    links: Link[];
    /** The listings that get 1. */
    speaks: number[];
  }
  const CASES: Case[] = [
    { says: 'one followed', links: [[20, 'tracked', 'user', day(1)]], speaks: [20] },
    {
      says: 'two followed, begun a day apart: both speak today',
      links: [
        [21, 'tracked', 'user', day(1)],
        [22, 'tracked', 'user', day(2)],
      ],
      speaks: [21, 22],
    },
    {
      says: 'one followed, another begun later and left',
      links: [
        [21, 'tracked', 'user', day(1)],
        [22, 'excluded', 'user', day(2)],
      ],
      speaks: [21],
    },
    {
      says: 'none followed: the one begun last',
      links: [
        [21, 'excluded', 'user', day(2)],
        [22, 'excluded', 'user', day(3)],
        [23, 'excluded', 'user', day(1)],
      ],
      speaks: [22],
    },
    {
      says: 'none followed, two begun at one instant: both',
      links: [
        [21, 'excluded', 'user', day(1)],
        [22, 'excluded', 'user', day(3)],
        [23, 'excluded', 'user', day(3)],
      ],
      speaks: [22, 23],
    },
    {
      says: 'none followed, one with no time: the dated one',
      links: [
        [21, 'excluded', 'user', null],
        [22, 'excluded', 'user', day(1)],
      ],
      speaks: [22],
    },
    {
      says: 'none followed, none with a time: all',
      links: [
        [21, 'excluded', 'user', null],
        [22, 'excluded', 'user', null],
      ],
      speaks: [21, 22],
    },
    {
      says: 'a listing of the page the lookup added, and replacements followed, accepted and like-named',
      links: [
        [21, 'excluded', 'user', day(1)],
        [22, 'tracked', 'discovery', day(2)],
        [24, 'tracked', 'user', day(3)],
        [25, 'tracked', 'user', day(4)],
      ],
      speaks: [21],
    },
    {
      says: 'pasted with a variant in the address',
      input: `${PAGE}#variant=1`,
      links: [
        [20, 'excluded', 'user', day(2)],
        [21, 'excluded', 'user', day(1)],
        [24, 'excluded', 'user', day(3)],
      ],
      speaks: [20],
    },
    {
      says: 'archived, as any other',
      archived: true,
      links: [[21, 'excluded', 'user', day(1)]],
      speaks: [21],
    },
    {
      says: 'paused, as any other: the one begun last',
      paused: true,
      links: [
        [21, 'excluded', 'user', day(1)],
        [22, 'excluded', 'user', day(2)],
      ],
      speaks: [22],
    },
    {
      says: 'paused, one followed',
      paused: true,
      links: [[21, 'tracked', 'user', day(1)]],
      speaks: [21],
    },
    {
      says: 'the only one, its page confirmed gone, its card tidied before the upgrade',
      input: DEAD,
      links: [[26, 'excluded', 'user', day(1)]],
      speaks: [26],
    },
    {
      says: 'two confirmed gone and tidied: the one begun last alone',
      input: DEAD,
      links: [
        [26, 'excluded', 'user', day(2)],
        [27, 'excluded', 'user', day(1)],
      ],
      speaks: [26],
    },
    {
      says: 'one confirmed gone and tidied, another still followed: the followed one alone',
      input: DEAD,
      links: [
        [26, 'excluded', 'user', day(3)],
        [28, 'tracked', 'user', day(1)],
      ],
      speaks: [28],
    },
    {
      says: 'a watch by name has no page of its own, whatever its name',
      kind: 'query',
      links: [[20, 'tracked', 'user', day(1)]],
      speaks: [],
    },
  ];

  /** A database at a level from 17 on: a link of every role and origin on watches by name and by
   * address (none of the page they name), and a watch for each case above. From 18 to 20 on, with
   * what those migrations added: a product's number, a refused one and a word that was taken, and a
   * delivery that ended without an answer. */
  const levelOf = (level: number) => {
    const db = openDatabase(':memory:');
    migrate(db, MIGRATIONS.slice(0, 1));
    db.exec(LEVEL_1_ROWS);
    migrate(db, MIGRATIONS.slice(0, level));
    for (const [id, url] of Object.entries(LISTINGS))
      db.exec(`INSERT INTO listing (id, store_id, channel, url_canonical, seller_kind, condition,
        currency, title, variant_json, trackable, first_seen_at, last_seen_at, gone_at,
        consecutive_errors)
        VALUES (${id}, 1, 'retail', '${url}', 'first_party', 'refurbished', 'CAD', 'L${id}', '{}', 1,
          '${day(1)}', '${day(1)}', ${GONE.includes(Number(id)) ? `'${day(4)}'` : 'NULL'}, 0)`);
    if (level >= 18) db.exec("UPDATE listing SET platform_product_id = '7' || id WHERE id <> 23");
    if (level >= 19) {
      db.exec(`UPDATE listing SET other_product_json = '{"refused":{"id":"9","at":"${day(4)}"}}'
        WHERE id = 21`);
      db.exec(`UPDATE listing SET other_product_json =
        '{"apart":{"from":"${day(2)}","to":"${day(3)}"}}' WHERE id = 22`);
    }
    if (level >= 20) {
      db.exec(`INSERT INTO channel (id, profile_id, type, config_json, name, created_at)
        VALUES (50, 1, 'webhook', '{"url":"http://127.0.0.1:9/x"}', 'Hook', '${day(0)}')`);
      db.exec(`INSERT INTO notification_event (id, profile_id, key, kind, created_at, text)
        VALUES (500, 1, 'system:x', 'system', '${day(0)}', 'x')`);
      db.exec(`INSERT INTO delivery (id, profile_id, event_id, channel_id, state, attempts, outcome,
        next_attempt_at, accepted_at, unanswered, woken_at, end_reason)
        VALUES (500, 1, 500, 50, 'failed', 9, 'failed', NULL, NULL, 9, '${day(1)}', 'unanswered')`);
    }
    const watch = (id: number, kind: string, input: string, c: Partial<Case> = {}) =>
      db.exec(`INSERT INTO watch (id, profile_id, kind, input, market, rules_json, cooldown_s,
        created_at, dedupe_key, lookup_state, lookup_queued_at, lookup_attempts, archived_at,
        paused_at)
        VALUES (${id}, 1, '${kind}', '${input}', 'CA', '{}', 43200, '${day(0)}', 'k:${id}', 'done',
          '${day(0)}', 1, ${c.archived ? `'${day(5)}'` : 'NULL'}, ${c.paused ? `'${day(5)}'` : 'NULL'})`);
    const link = (watchId: number, [listing, role, by, since]: Link, held: number | null = null) =>
      db.exec(`INSERT INTO watch_listing (profile_id, watch_id, listing_id, role, added_by,
        tracked_since, restock_held_through) VALUES (1, ${watchId}, ${listing}, '${role}', '${by}',
          ${since === null ? 'NULL' : `'${since}'`}, ${held})`);
    const states = ['tracked', 'candidate', 'excluded'].flatMap((role) =>
      ['user', 'discovery'].map((by) => [role, by] as const),
    );
    for (const [n, kind] of ['query', 'product'].entries()) {
      watch(10 + n, kind, 'https://shop.example.ca/products/elsewhere');
      for (const [i, [role, by]] of states.entries())
        link(10 + n, [20 + i, role, by, role === 'tracked' ? day(1) : null], i + 1);
    }
    for (const [i, c] of CASES.entries()) {
      watch(100 + i, c.kind ?? 'product', c.input ?? PAGE, c);
      for (const l of c.links) link(100 + i, l);
    }
    return db;
  };
  const objects = (db: Database) =>
    db.orm.all<{ type: string; name: string; sql: string | null }>(
      sql`select type, name, sql from sqlite_master order by type, name`,
    );
  const speaking = (db: Database, watchId: number) =>
    db.orm
      .all<{ listing_id: number }>(
        sql`select listing_id from watch_listing where watch_id = ${watchId} and asks = 1
          order by listing_id`,
      )
      .map((r) => r.listing_id);

  it('takes a fresh database from level 0 to level 21', () => {
    expect(at).toBe(20);
    const db = openDatabase(':memory:');
    try {
      expect(migrate(db, MIGRATIONS.slice(0, at + 1))).toEqual({
        level: 21,
        applied: Array.from({ length: 21 }, (_, i) => i + 1),
      });
    } finally {
      db.close();
    }
  });

  it('upgrades a level-20 database with links of every state: every other value kept', () => {
    const db = levelOf(at);
    const fresh = openDatabase(':memory:');
    try {
      const tables = tableNames(db).filter((t) => t !== 'schema_migration');
      const rowsOf = (t: string) =>
        db.orm.all<Record<string, unknown>>(sql.raw(`SELECT * FROM ${t} ORDER BY 1`));
      const before = new Map(tables.map((t) => [t, rowsOf(t)]));
      const was = objects(db);

      expect(migrate(db, MIGRATIONS.slice(0, at + 1))).toEqual({
        level: version,
        applied: [version],
      });

      for (const t of tables)
        if (t !== 'watch_listing') expect(rowsOf(t), t).toEqual(before.get(t));
      const links = rowsOf('watch_listing');
      expect(links).toHaveLength(1 + 2 * 6 + CASES.flatMap((c) => c.links).length);
      expect(links.map(({ asks: _, ...row }) => row)).toEqual(before.get('watch_listing'));
      // Nothing that was there changed but the one table's CREATE, and nothing came.
      const now = objects(db);
      expect(now.map((o) => o.name)).toEqual(was.map((o) => o.name));
      expect(now.filter((o, i) => o.sql !== was[i]?.sql).map((o) => o.name)).toEqual([
        'watch_listing',
      ]);
      expect(db.orm.all(sql`pragma foreign_key_check`)).toEqual([]);

      // A second run is a no-op; a fresh database ends the same; the older build refuses it.
      const all = MIGRATIONS.slice(0, at + 1);
      expect(migrate(db, all)).toEqual({ level: version, applied: [] });
      migrate(fresh, all);
      expect(schemaText(fresh)).toBe(schemaText(db));
      expectRefused(() => migrate(db, MIGRATIONS.slice(0, at)), 'ahead');

      // 1 or nothing, whatever the link's state.
      db.exec('UPDATE watch_listing SET asks = 1');
      db.exec('UPDATE watch_listing SET asks = NULL');
      for (const bad of ['0', '2', '-1', "'x'"]) {
        expect(
          refusal(() => db.exec(`UPDATE watch_listing SET asks = ${bad}`)),
          bad,
        ).toMatch(/CHECK constraint failed|cannot store TEXT/);
      }
    } finally {
      db.close();
      fresh.close();
    }
  });

  it.each([17, 18, 19, 20])(
    'from level %i: 1 to the listings that speak today, to no other',
    (n) => {
      const db = levelOf(n);
      try {
        const applied = Array.from({ length: version - n }, (_, i) => n + 1 + i);
        expect(migrate(db, MIGRATIONS.slice(0, at + 1))).toEqual({ level: version, applied });
        for (const [i, c] of CASES.entries())
          expect(speaking(db, 100 + i), c.says).toEqual(c.speaks);
        // LEVEL_1_ROWS: a watch by address that follows its page, from before 0014.
        expect(speaking(db, 1)).toEqual([1]);
        // Links of every role and origin, none of the page the watch names.
        expect(speaking(db, 10)).toEqual([]);
        expect(speaking(db, 11)).toEqual([]);
      } finally {
        db.close();
      }
    },
  );
});

describe('MIGRATIONS', () => {
  // The SQL files are the versioned source (S§4); src/migrations.ts embeds them so the bundled
  // server needs no file beside it. Regenerate with `pnpm --filter @agentic-dasher/db migrations:embed`.
  it('embeds every file in migrations/ verbatim, numbered from 1', () => {
    const folder = join(import.meta.dirname, '..', 'migrations');
    const files = readdirSync(folder)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    expect(MIGRATIONS.map((m) => `${m.name}.sql`)).toEqual(files);
    MIGRATIONS.forEach((m, i) => {
      expect(m.version).toBe(i + 1);
      expect(m.name.startsWith(String(i + 1).padStart(4, '0'))).toBe(true);
      expect(m.sql).toBe(readFileSync(join(folder, `${m.name}.sql`), 'utf8'));
    });
  });
});

describe('migration llm_endpoint_health', () => {
  // Found by name, so the test still holds when the file is renumbered as it merges.
  const at = MIGRATIONS.findIndex((m) => m.name.endsWith('_llm_endpoint_health'));
  const version = MIGRATIONS[at]?.version ?? 0;
  const all = MIGRATIONS.slice(0, at + 1);
  const A = '2026-12-01T00:00:00.000Z';
  const B = '2026-12-02T00:00:00.000Z';
  const said = (n: number) => `2026-12-10T00:00:0${n}.000Z`;
  /** Endpoints: id, role, when it was made, when it was switched off. */
  const ENDPOINTS: [id: number, role: string, made: string, off: string | null][] = [
    [101, 'planner', A, null],
    [102, 'judge', A, null],
    [103, 'chat', B, null],
    [104, 'browse', A, null],
    [1011, 'judge', A, B],
  ];
  /** The old notices in the order they were given, by the endpoint each names. */
  const NOTICES = [
    `101:${A}:1:down`,
    `102:${A}:1:down`,
    // Of an endpoint deleted while it was down, whose id 103 has now.
    `103:${A}:1:down`,
    `101:${A}:2:up`,
    `102:${A}:2:up`,
    // Switched off while down; its id begins as 101's does.
    `1011:${A}:1:down`,
    `101:${A}:3:down`,
  ];
  const levelOf = (level: number) => {
    const db = openDatabase(':memory:');
    migrate(db, MIGRATIONS.slice(0, 1));
    db.exec(LEVEL_1_ROWS);
    migrate(db, MIGRATIONS.slice(0, level));
    db.exec('DELETE FROM llm_endpoint');
    for (const [id, role, made, off] of ENDPOINTS)
      db.exec(`INSERT INTO llm_endpoint (id, base_url, model_id, role, wire, name, created_at,
        updated_at, disabled_at, consecutive_failures) VALUES (${id}, 'http://127.0.0.1:8080/v1',
        'm', '${role}', 'chat_completions', 'E${id}', '${made}', '${made}',
        ${off === null ? 'NULL' : `'${off}'`}, 0)`);
    for (const [i, key] of NOTICES.entries())
      db.exec(`INSERT INTO notification_event (id, profile_id, key, kind, created_at, text)
        VALUES (${600 + i}, 1, 'llm-endpoint:${key}', 'system', '${said(i)}', 'x')`);
    return db;
  };
  const objects = (db: Database) =>
    db.orm.all<{ type: string; name: string; sql: string | null }>(
      sql`select type, name, sql from sqlite_master order by type, name`,
    );
  const open = (since: string) => ({ down: true, reason: null, since, told: true });

  // The two levels before it.
  it.each([1, 2])('from %i below: the outages open under the old keys go on, no other', (below) => {
    expect(at).toBeGreaterThan(1);
    const from = version - below;
    const db = levelOf(from);
    const fresh = openDatabase(':memory:');
    try {
      const tables = tableNames(db).filter((t) => t !== 'schema_migration');
      const rowsOf = (t: string) =>
        db.orm.all<Record<string, unknown>>(sql.raw(`SELECT * FROM ${t} ORDER BY 1`));
      migrate(db, MIGRATIONS.slice(0, at));
      const before = new Map(tables.map((t) => [t, rowsOf(t)]));
      const was = objects(db);
      db.close();

      const up = levelOf(from);
      try {
        const applied = Array.from({ length: below }, (_, i) => from + 1 + i);
        expect(migrate(up, all)).toEqual({ level: version, applied });
        const now = (t: string) =>
          up.orm.all<Record<string, unknown>>(sql.raw(`SELECT * FROM ${t} ORDER BY 1`));
        for (const t of tables) if (t !== 'llm_endpoint') expect(now(t), t).toEqual(before.get(t));
        const rows = now('llm_endpoint');
        expect(rows.map(({ worked_at: _, health_json: __, ...row }) => row)).toEqual(
          before.get('llm_endpoint'),
        );
        expect(rows.map((r) => r.worked_at)).toEqual(ENDPOINTS.map(() => null));
        const health = rows.map((r) => [r.id, JSON.parse(String(r.health_json))]);
        expect(Object.fromEntries(health)).toEqual({
          101: open(said(6)),
          102: null,
          103: null,
          104: null,
          1011: open(said(5)),
        });
        const after = objects(up);
        expect(after.map((o) => o.name)).toEqual(was.map((o) => o.name));
        expect(after.filter((o, i) => o.sql !== was[i]?.sql).map((o) => o.name)).toEqual([
          'llm_endpoint',
        ]);
        expect(up.orm.all(sql`pragma foreign_key_check`)).toEqual([]);

        // A second run is a no-op; a fresh database ends the same; the older build refuses it.
        expect(migrate(up, all)).toEqual({ level: version, applied: [] });
        migrate(fresh, all);
        expect(schemaText(fresh)).toBe(schemaText(up));
        expectRefused(() => migrate(up, MIGRATIONS.slice(0, at)), 'ahead');
      } finally {
        up.close();
      }
    } finally {
      fresh.close();
    }
  });

  it('takes a time and an object, or nothing', () => {
    const db = levelOf(at);
    try {
      migrate(db, all);
      const set = (values: string) =>
        refusal(() => db.exec(`UPDATE llm_endpoint SET ${values} WHERE id = 104`));
      db.exec(`UPDATE llm_endpoint SET worked_at = '${A}', health_json = '{}' WHERE id = 104`);
      db.exec('UPDATE llm_endpoint SET worked_at = NULL, health_json = NULL WHERE id = 104');
      const refused = /CHECK constraint failed/;
      for (const bad of ["worked_at = 'soon'", "health_json = 'x'", "health_json = '[]'"])
        expect(set(bad), bad).toMatch(refused);
    } finally {
      db.close();
    }
  });
});

describe('migration delivery_unanswered', () => {
  // Found by name, so the test still holds when the file is renumbered as it merges.
  const at = MIGRATIONS.findIndex((m) => m.name.endsWith('_delivery_unanswered'));
  const version = MIGRATIONS[at]?.version ?? 0;
  const T = '2026-12-24T09:00:00.000Z';

  /** A database as the migration before it leaves one, with a delivery in every state: never tried,
   * tried 5,000 times and still pending, parked, accepted, and refused. */
  const levelBefore = () => {
    const db = openDatabase(':memory:');
    migrate(db, MIGRATIONS.slice(0, 1));
    db.exec(LEVEL_1_ROWS);
    migrate(db, MIGRATIONS.slice(0, at));
    db.exec(`INSERT INTO channel (id, profile_id, type, config_json, name, created_at)
      VALUES (50, 1, 'webhook', '{"url":"http://127.0.0.1:9/x"}', 'Hook', '${T}')`);
    const states = [
      `'pending', 0, NULL, '${T}', NULL`,
      `'pending', 5000, 'retry', '${T}', NULL`,
      `'pending', 4, 'retry', '9999-12-31T23:59:59.999Z', NULL`,
      `'accepted', 3, 'accepted', NULL, '${T}'`,
      `'failed', 1, 'failed', NULL, NULL`,
    ];
    for (const [i, values] of states.entries()) {
      db.exec(`INSERT INTO notification_event (id, profile_id, key, kind, created_at, text)
        VALUES (${500 + i}, 1, 'system:${i}', 'system', '${T}', 'x')`);
      db.exec(`INSERT INTO delivery (id, profile_id, event_id, channel_id, state, attempts, outcome,
        next_attempt_at, accepted_at) VALUES (${500 + i}, 1, ${500 + i}, 50, ${values})`);
    }
    return db;
  };
  const objects = (db: Database) =>
    db.orm.all<{ type: string; name: string; sql: string | null }>(
      sql`select type, name, sql from sqlite_master order by type, name`,
    );

  it('upgrades a database with deliveries of every state: every value kept, the new columns empty', () => {
    expect(at).toBeGreaterThan(0);
    const db = levelBefore();
    const fresh = openDatabase(':memory:');
    try {
      const tables = tableNames(db).filter((t) => t !== 'schema_migration');
      const rowsOf = (t: string) =>
        db.orm.all<Record<string, unknown>>(sql.raw(`SELECT * FROM ${t} ORDER BY 1`));
      const before = new Map(tables.map((t) => [t, rowsOf(t)]));
      expect(before.get('delivery')?.filter((r) => Number(r.id) >= 500)).toHaveLength(5);
      const was = objects(db);

      const all = MIGRATIONS.slice(0, at + 1);
      expect(migrate(db, all)).toEqual({ level: version, applied: [version] });

      for (const t of tables) if (t !== 'delivery') expect(rowsOf(t), t).toEqual(before.get(t));
      const rows = rowsOf('delivery');
      expect(rows.map(({ unanswered: _, woken_at: __, end_reason: ___, ...row }) => row)).toEqual(
        before.get('delivery'),
      );
      const added = rows.flatMap((r) => [r.unanswered, r.woken_at, r.end_reason]);
      expect(new Set(added)).toEqual(new Set([null]));
      const now = objects(db);
      expect(now.map((o) => o.name)).toEqual(was.map((o) => o.name));
      expect(now.filter((o, i) => o.sql !== was[i]?.sql).map((o) => o.name)).toEqual(['delivery']);
      expect(db.orm.all(sql`pragma foreign_key_check`)).toEqual([]);

      // A second run is a no-op; a fresh database ends the same; the older build refuses it.
      expect(migrate(db, all)).toEqual({ level: version, applied: [] });
      migrate(fresh, all);
      expect(schemaText(fresh)).toBe(schemaText(db));
      expectRefused(() => migrate(db, MIGRATIONS.slice(0, at)), 'ahead');
    } finally {
      db.close();
      fresh.close();
    }
  });

  it('counts some of the attempts, and gives an end only to a failed one with a count', () => {
    const db = levelBefore();
    try {
      migrate(db, MIGRATIONS.slice(0, at + 1));
      const set = (id: number, values: string) =>
        refusal(() => db.exec(`UPDATE delivery SET ${values} WHERE id = ${id}`));
      const [pending, accepted, failed] = [501, 503, 504];
      db.exec(`UPDATE delivery SET unanswered = 5000 WHERE id = ${pending}`);
      db.exec(`UPDATE delivery SET unanswered = 1 WHERE id = ${failed}`);
      db.exec(`UPDATE delivery SET end_reason = 'unanswered' WHERE id = ${failed}`);
      const refused = /CHECK constraint failed|cannot store TEXT/;
      for (const bad of ['0', '-1', '5001', "'x'"]) {
        expect(set(pending, `unanswered = ${bad}`), bad).toMatch(refused);
      }
      expect(set(pending, "end_reason = 'unanswered'")).toMatch(refused);
      db.exec(`UPDATE delivery SET woken_at = '${T}' WHERE id = ${pending}`);
      expect(set(pending, "woken_at = 'soon'")).toMatch(refused);
      expect(set(accepted, `woken_at = '${T}'`)).toMatch(refused);
      expect(set(accepted, "unanswered = 1, end_reason = 'unanswered'")).toMatch(refused);
      expect(set(failed, "end_reason = 'refused'")).toMatch(refused);
      expect(set(failed, 'unanswered = NULL')).toMatch(refused);
    } finally {
      db.close();
    }
  });
});

describe('MIGRATIONS', () => {
  // The SQL files are the versioned source (S§4); src/migrations.ts embeds them so the bundled
  // server needs no file beside it. Regenerate with `pnpm --filter @agentic-dasher/db migrations:embed`.
  it('embeds every file in migrations/ verbatim, numbered from 1', () => {
    const folder = join(import.meta.dirname, '..', 'migrations');
    const files = readdirSync(folder)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    expect(MIGRATIONS.map((m) => `${m.name}.sql`)).toEqual(files);
    MIGRATIONS.forEach((m, i) => {
      expect(m.version).toBe(i + 1);
      expect(m.name.startsWith(String(i + 1).padStart(4, '0'))).toBe(true);
      expect(m.sql).toBe(readFileSync(join(folder, `${m.name}.sql`), 'utf8'));
    });
  });
});
