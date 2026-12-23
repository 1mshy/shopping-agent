// Migration 0016: what each read stated, kept with its observation, and the triggers it repairs. The
// upgrade of a populated level-15 database; the rules of the new rows; and each repair, shown broken
// at level 15 first (the last level without it) and closed at level 16.
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { type Database, MIGRATIONS, migrate, openDatabase } from '../src/index.ts';
import { refusal, tableNames } from './fixtures.ts';

// Found by name, so the tests still hold when the file is renumbered as it merges.
const at = MIGRATIONS.findIndex((m) => m.name.endsWith('_read_stated'));
const version = MIGRATIONS[at]?.version ?? 0;
const T = '2026-12-07T10:00:00.000Z';
/** The largest rowid there is. */
const BIG = '9223372036854775807';

const open: Database[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

const observation = (
  id: string | number | null,
  listing = 1,
  more: Record<string, string> = {},
) => {
  const row = {
    ...(id === null ? {} : { id: String(id) }),
    ...{ listing_id: String(listing), observed_at: `'${T}'`, currency: `'CAD'`, sticker: '1000' },
    ...{ shipping_status: `'unknown'`, effective: '1000', availability: `'in'` },
    ...{ missing_components_json: `'["shipping","tax"]'`, read_path: `'json_ld'`, rung: `'http'` },
    raw_candidates_json: `'[{"method":"json_ld","confidence":0.9,"value":"10.00"}]'`,
    ...more,
  };
  return `price_observation (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).join(', ')})`;
};
const conversation = (id: string) =>
  `chat_conversation (id, profile_id, created_at) VALUES (${id}, 1, '${T}')`;
const proposal = (id: string) => `chat_proposal (id, profile_id, conversation_id, proposal_json,
  state, created_at, expires_at)
  VALUES (${id}, 1, 1, '{}', 'pending', '${T}', '2026-12-08T10:00:00.000Z')`;

/** A database at level 15 with 3,000 observations and two accepted alerts, as v1 leaves one. */
function level15(): Database {
  const db = openDatabase(':memory:');
  open.push(db);
  // No rule here may depend on a per-connection setting (hardening.test.ts).
  db.exec('PRAGMA recursive_triggers = OFF');
  migrate(db, MIGRATIONS.slice(0, at));
  db.exec(`
    INSERT INTO profile (id) VALUES (1);
    INSERT INTO store (id, host, market_prefix, platform, base_currency, is_shop, trust_tier,
      trust_reasons_json, source)
      VALUES (1, 'shop.example.ca', '', 'shopify', 'CAD', 'yes', 'known', '[]', 'read');
    INSERT INTO listing (id, store_id, channel, url_canonical, seller_kind, condition, currency,
      title, variant_json, trackable, first_seen_at, last_seen_at, consecutive_errors)
      VALUES (1, 1, 'retail', 'https://shop.example.ca/products/a', 'first_party', 'new', 'CAD',
        'Widget Pro', '{}', 1, '${T}', '${T}', 0),
      (2, 1, 'retail', 'https://shop.example.ca/products/b', 'first_party', 'unknown', 'CAD',
        'https://shop.example.ca/products/b', '{}', 1, '${T}', '${T}', 0);
    INSERT INTO watch (id, profile_id, kind, input, market, rules_json, cooldown_s, created_at,
      dedupe_key, lookup_state, lookup_queued_at, lookup_attempts)
      VALUES (1, 1, 'product', 'x', 'CA', '{}', 43200, '${T}', 'query:x', 'done', '${T}', 1);
    INSERT INTO channel (id, profile_id, type, config_json) VALUES (1, 1, 'in_app', '{}'),
      (2, 1, 'in_app', '{}'), (3, 1, 'in_app', '{}'), (4, 1, 'in_app', '{}');
    INSERT INTO search_run (id, profile_id, mode, budget_json, status, input, country, currency,
      language, created_at) VALUES (1, 1, 'fast', '{}', 'running', 'x', 'CA', 'CAD', 'en', '${T}');
    INSERT INTO ${conversation('1')};
    INSERT INTO ${proposal('1')};
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000)
    INSERT INTO price_observation (id, listing_id, observed_at, currency, sticker, shipping_status,
      effective, missing_components_json, availability, read_path, rung, raw_candidates_json, origin)
    SELECT i, 1 + i % 2, strftime('%Y-%m-%dT%H:%M:%fZ', '2026-11-20', '+' || (30 * i) || ' minutes'),
      'CAD', 10000 + i % 7, 'unknown', 10000 + i % 7, '["shipping","tax"]', 'in', 'json_ld', 'http',
      '[{"method":"json_ld","confidence":0.9,"value":"100.00"}]', CASE i % 5 WHEN 0 THEN 'search' END
    FROM n;
    INSERT INTO notification_event (id, profile_id, key, kind, created_at, watch_id, listing_id,
      observation_id) VALUES (1, 1, 'k1', 'price_drop', '${T}', 1, 1, 2),
      (2, 1, 'k2', 'price_drop', '${T}', 1, 1, 4);
    INSERT INTO delivery (id, profile_id, event_id, channel_id, state, attempts, outcome, accepted_at)
      VALUES (1, 1, 1, 1, 'accepted', 1, 'accepted', '${T}'),
      (2, 1, 2, 1, 'accepted', 1, 'accepted', '${T}');`);
  return db;
}
function level16(): Database {
  const db = level15();
  migrate(db, MIGRATIONS.slice(0, at + 1));
  return db;
}
const all = (db: Database, query: string) => db.orm.all<Record<string, unknown>>(sql.raw(query));
const count = (db: Database, table: string) =>
  all(db, `SELECT count(*) AS n FROM ${table}`)[0]?.n as number;
const objects = (db: Database) =>
  db.orm.all<{ type: string; name: string; tbl_name: string; sql: string | null }>(
    sql`select type, name, tbl_name, sql from sqlite_master order by type, name`,
  );

describe('the upgrade', () => {
  it('takes a fresh database from level 0 to level 16', () => {
    expect(at).toBe(15);
    const db = openDatabase(':memory:');
    open.push(db);
    expect(migrate(db, MIGRATIONS.slice(0, at + 1))).toEqual({
      level: 16,
      applied: Array.from({ length: 16 }, (_, i) => i + 1),
    });
  });

  it('keeps every value of a populated level-15 database, and records nothing of the old reads', () => {
    const db = level15();
    const tables = tableNames(db).filter((t) => t !== 'schema_migration');
    const rowsOf = (t: string) => all(db, `SELECT * FROM ${t} ORDER BY 1`);
    const before = new Map(tables.map((t) => [t, rowsOf(t)]));
    expect(before.get('price_observation')).toHaveLength(3000);
    const was = objects(db);

    expect(migrate(db, MIGRATIONS.slice(0, at + 1))).toEqual({
      level: version,
      applied: [version],
    });

    for (const t of tables) {
      if (t !== 'price_observation') expect(rowsOf(t), t).toEqual(before.get(t));
    }
    const after = rowsOf('price_observation');
    expect(after.map(({ stated_condition: _c, stated_title_id: _t, ...row }) => row)).toEqual(
      before.get('price_observation'),
    );
    for (const r of after) expect([r.stated_condition, r.stated_title_id]).toEqual([null, null]);
    expect(count(db, 'listing_title')).toBe(0);
    expect(all(db, 'PRAGMA foreign_key_check')).toEqual([]);

    // What was there is as it was, but for the observation table's two columns and the one trigger.
    const now = new Map(objects(db).map((o) => [`${o.type} ${o.name}`, o]));
    const changed = was.filter((o) => now.get(`${o.type} ${o.name}`)?.sql !== o.sql);
    expect(changed.map((o) => `${o.type} ${o.name}`)).toEqual([
      'table price_observation',
      'trigger delivery_identity_fixed',
    ]);

    // A second run is a no-op, and a fresh database ends in the same schema.
    const upTo = MIGRATIONS.slice(0, at + 1);
    expect(migrate(db, upTo)).toEqual({ level: version, applied: [] });
    const fresh = openDatabase(':memory:');
    open.push(fresh);
    migrate(fresh, upTo);
    expect(objects(fresh)).toEqual(objects(db));
  });
});

describe('what a read stated', () => {
  const titled = (db: Database, id: number, listing: number, title: string, verb = 'INSERT') =>
    db.orm.run(
      sql`${sql.raw(verb)} into listing_title (id, listing_id, title) values (${id}, ${listing}, ${title})`,
    );
  const stated = (condition: string, title: string) => ({
    stated_condition: condition,
    stated_title_id: title,
  });

  it('takes a condition with a title of the listing or with none, and neither', () => {
    const db = level16();
    titled(db, 1, 1, 'Widget Pro for parts');
    db.exec(`INSERT INTO ${observation(null, 1, stated(`'for_parts'`, '1'))}`);
    db.exec(`INSERT INTO ${observation(null, 1, stated(`'unknown'`, 'NULL'))}`);
    db.exec(`INSERT INTO ${observation(null)}`);
    // Which conditions there are is code's to say (vocab.ts), so a new one needs no rebuild.
    db.exec(`INSERT INTO ${observation(null, 1, stated(`'mint'`, 'NULL'))}`);
    expect(
      all(db, 'SELECT stated_condition AS c, stated_title_id AS t FROM price_observation')
        .slice(-4)
        .map((r) => [r.c, r.t]),
    ).toEqual([
      ['for_parts', 1],
      ['unknown', null],
      [null, null],
      ['mint', null],
    ]);
  });

  it('refuses an empty condition, a title without one, and a title of another listing or of none', () => {
    const db = level16();
    titled(db, 1, 1, 'Widget Pro');
    for (const [listing, more, why] of [
      [1, stated(`''`, 'NULL'), /CHECK constraint failed/],
      [1, stated('NULL', '1'), /price_observation_stated/],
      [2, stated(`'new'`, '1'), /one of its own listing/],
      [1, stated(`'new'`, '99'), /one of its own listing/],
    ] as const) {
      expect(refusal(() => db.exec(`INSERT INTO ${observation(null, listing, more)}`))).toMatch(
        why,
      );
    }
    expect(count(db, 'price_observation')).toBe(3000);
  });

  it('keeps a title once per listing, and never changes, replaces or drops one', () => {
    const db = level16();
    titled(db, 1, 1, 'Widget Pro');
    titled(db, 2, 2, 'Widget Pro');
    const kept = all(db, 'SELECT * FROM listing_title');
    for (const [act, why] of [
      [() => titled(db, 3, 1, 'Widget Pro'), /never replaced/],
      [() => titled(db, 3, 1, 'Widget Pro', 'INSERT OR REPLACE'), /never replaced/],
      [() => titled(db, 1, 1, 'Another', 'INSERT OR REPLACE'), /never replaced/],
      [() => titled(db, 3, 1, ''), /CHECK constraint failed/],
      [() => titled(db, 3, 99, 'x'), /FOREIGN KEY/],
      [() => titled(db, -1, 1, 'x'), /CHECK constraint failed/],
      [() => titled(db, 0, 1, 'x'), /CHECK constraint failed/],
      [() => db.exec(`UPDATE listing_title SET title = 'x'`), /append-only/],
      [() => db.exec('UPDATE OR REPLACE listing_title SET rowid = 2 WHERE id = 1'), /append-only/],
      [() => db.exec('DELETE FROM listing_title WHERE id = 2'), /is kept/],
    ] as const) {
      expect(refusal(act)).toMatch(why);
    }
    expect(all(db, 'SELECT * FROM listing_title')).toEqual(kept);
    // Case and accents tell two titles apart.
    titled(db, 3, 1, 'WIDGET PRO');
  });

  it('the observation stays append-only, the new columns included', () => {
    const db = level16();
    for (const set of [`stated_condition = 'new'`, 'stated_title_id = NULL', 'rowid = 9999']) {
      expect(refusal(() => db.exec(`UPDATE price_observation SET ${set} WHERE id = 1`))).toMatch(
        /append-only/,
      );
    }
  });

  it('leaves room for the page’s own term: a later column and a new value need no rebuild', () => {
    const db = level16();
    const roots = () =>
      all(
        db,
        `SELECT name, rootpage FROM sqlite_schema
          WHERE tbl_name = 'price_observation' AND rootpage > 0 ORDER BY name`,
      );
    const [before, rows] = [roots(), all(db, 'SELECT * FROM price_observation')];
    const term = {
      version: version + 1,
      name: '0017_example',
      sql: `ALTER TABLE price_observation ADD COLUMN stated_term TEXT
        CHECK (stated_term IS NULL OR (stated_term <> '' AND length(stated_term) <= 100));`,
    };
    migrate(db, [...MIGRATIONS.slice(0, at + 1), term]);
    expect(roots()).toEqual(before);
    expect(all(db, 'SELECT * FROM price_observation')).toEqual(
      rows.map((r) => ({ ...r, stated_term: null })),
    );
    // `used`, which no reader gives today, beside the term it came from.
    const used = { ...stated(`'used'`, 'NULL'), stated_term: `'UsedCondition'` };
    db.exec(`INSERT INTO ${observation(null, 1, used)}`);
    expect(refusal(() => db.exec('UPDATE price_observation SET stated_term = NULL'))).toMatch(
      /append-only/,
    );
  });

  it('finds the observations of a title by the index', () => {
    const db = level16();
    const plan = all(
      db,
      'EXPLAIN QUERY PLAN SELECT id FROM price_observation WHERE stated_title_id = 1',
    );
    expect(plan.map((p) => p.detail).join()).toMatch(
      /^SEARCH .* price_observation_stated_title_idx \(stated_title_id=\?\)$/,
    );
  });
});

/** The largest id a statement may give (0016): as many are left for the rows after it. */
const GIVEN_MAX = 2 ** 52;
const SAFE_MAX = String(Number.MAX_SAFE_INTEGER);

describe('an id that would stop a table: broken at level 15, closed at level 16', () => {
  /** A valid row of each table; `n` tells two rows apart (and is a search event's place). */
  const ROW: Record<string, (id: string, n?: number) => string> = {
    price_observation: (id) => observation(id),
    notification_event: (id, n = 1) => `notification_event (id, profile_id, key, kind, created_at,
      watch_id, listing_id, observation_id)
      VALUES (${id}, 1, 'new ${n}', 'price_drop', '${T}', 1, 1, 2)`,
    delivery: (id, n = 1) => `delivery (id, profile_id, event_id, channel_id, state, attempts,
      next_attempt_at) VALUES (${id}, 1, 1, ${n + 1}, 'pending', 0, '${T}')`,
    event: (id) => `event (id, profile_id, kind, created_at) VALUES (${id}, 1, 'dismiss', '${T}')`,
    restock_coverage: (id, n = 1) => `restock_coverage (id, profile_id, event_id, listing_id,
      through_observation_id, source) VALUES (${id}, 1, ${n}, 1, 2, 'decision')`,
    search_event: (id, n = 1) => `search_event (id, search_run_id, profile_id, seq, event,
      payload_json, created_at) VALUES (${id}, 1, 1, ${n}, 'block', '{}', '${T}')`,
    listing_title: (id, n = 1) =>
      `listing_title (id, listing_id, title) VALUES (${id}, 1, 'Title ${n}')`,
    chat_conversation: (id) => conversation(id),
    chat_message: (id, n = 1) => `chat_message (id, profile_id, conversation_id, seq, author, text,
      created_at) VALUES (${id}, 1, 1, ${n}, 'user', 'x', '${T}')`,
    chat_proposal: (id) => proposal(id),
  };
  const row = (table: string, id: string, n = 1) => (ROW[table] as (typeof ROW)[string])(id, n);
  const VERBS = ['INSERT', 'INSERT OR IGNORE', 'INSERT OR REPLACE'];
  const largest = (db: Database, table: string) =>
    all(db, `SELECT max(id) AS id FROM ${table}`)[0]?.id;

  it.each([
    'price_observation',
    'notification_event',
    'delivery',
    'event',
    'restock_coverage',
    'search_event',
  ])('-1 no longer stops every later insert into %s', (table) => {
    const old = level15();
    old.exec(`INSERT INTO ${row(table, '-1')}`);
    expect(refusal(() => old.exec(`INSERT INTO ${row(table, 'NULL', 2)}`))).toMatch(/replaced/);

    const db = level16();
    const before = count(db, table);
    for (const verb of VERBS) {
      expect(
        refusal(() => db.exec(`${verb} INTO ${row(table, '-1')}`)),
        verb,
      ).toMatch(/never -1/);
    }
    expect(count(db, table)).toBe(before);
    db.exec(`INSERT INTO ${row(table, 'NULL')}`);
    expect(count(db, table)).toBe(before + 1);
  });

  const BOUNDED = [
    'price_observation',
    'notification_event',
    'delivery',
    'listing_title',
    'chat_conversation',
    'chat_message',
    'chat_proposal',
  ];
  it.each(BOUNDED)('%s takes a given id up to 2^52, and rows after it', (table) => {
    const db = level16();
    for (const id of [String(GIVEN_MAX + 1), SAFE_MAX, '9007199254740992', BIG]) {
      for (const verb of VERBS) {
        expect(
          refusal(() => db.exec(`${verb} INTO ${row(table, id)}`)),
          `${verb} ${id}`,
        ).toMatch(/at most 2\^52/);
      }
    }
    const next = Number(largest(db, table) ?? 0) + 1;
    db.exec(`INSERT INTO ${row(table, 'NULL', 1)}`);
    expect(largest(db, table)).toBe(next);
    db.exec(`INSERT INTO ${row(table, String(GIVEN_MAX), 2)}`);
    db.exec(`INSERT INTO ${row(table, 'NULL', 3)}`);
    expect(largest(db, table)).toBe(GIVEN_MAX + 1);
  });

  it.each(['price_observation', 'notification_event', 'delivery'])(
    '%s takes no given id below 1',
    (table) => {
      const db = level16();
      for (const id of ['0', '-2', `-${SAFE_MAX}`]) {
        expect(
          refusal(() => db.exec(`INSERT INTO ${row(table, id)}`)),
          id,
        ).toMatch(/from 1/);
      }
    },
  );

  it('keeps the gap 0016 states: below -1 three tables still take an id, and stop at -2', () => {
    for (const table of ['event', 'restock_coverage', 'search_event']) {
      const db = level16();
      db.exec(`INSERT INTO ${row(table, '-3')}`);
      db.exec(`INSERT INTO ${row(table, 'NULL', 2)}`);
      expect(largest(db, table)).toBe(-2);
      expect(
        refusal(() => db.exec(`INSERT INTO ${row(table, 'NULL', 3)}`)),
        table,
      ).toMatch(/never -1/);
    }
    // The alert tables refuse one, but a database that already ends at -2 stops at the upgrade.
    const old = level15();
    old.exec(`INSERT INTO ${row('notification_event', '-2', 9)}`);
    old.exec('DROP TRIGGER notification_event_kept; DROP TRIGGER delivery_kept');
    old.exec('DELETE FROM delivery; DELETE FROM notification_event WHERE id > 0');
    migrate(old, MIGRATIONS.slice(0, at + 1));
    expect(refusal(() => old.exec(`INSERT INTO ${row('notification_event', 'NULL')}`))).toMatch(
      /never -1/,
    );
  });

  // Large ids: a table that took rows after one at level 15 takes them at level 16.
  it.each(
    BOUNDED.filter((t) => t !== 'listing_title').flatMap((table) =>
      (table.startsWith('chat_')
        ? [String(GIVEN_MAX + 1), '9007199254740000']
        : [String(GIVEN_MAX + 1), SAFE_MAX, '9007199254740992', BIG]
      ).map((id) => [table, id] as const),
    ),
  )('%s goes on after the upgrade beside a row with the id %s', (table, id) => {
    const db = level15();
    db.exec(`INSERT INTO ${row(table, id)}`);
    db.exec(`INSERT INTO ${row(table, 'NULL', 2)}`);
    migrate(db, MIGRATIONS.slice(0, at + 1));
    const before = count(db, table);
    db.exec(`INSERT INTO ${row(table, 'NULL', 3)}`);
    expect(count(db, table)).toBe(before + 1);
  });

  it.each(['chat_conversation', 'chat_proposal'])(
    "an ignored insert no longer ends %s's ids, whatever refuses it",
    (table) => {
      const bad = (id: string) => row(table, id).replace(`'${T}'`, "'yesterday'");
      const next = `INSERT INTO ${row(table, 'NULL')}`;
      // The id refused by its CHECK, and the largest one it takes beside another bad column.
      for (const insert of [row(table, BIG), bad(SAFE_MAX)]) {
        const old = level15();
        old.exec(`INSERT OR IGNORE INTO ${insert}`);
        expect(count(old, table)).toBe(1);
        expect(refusal(() => old.exec(next))).toMatch(/full|CHECK/);

        const db = level16();
        expect(refusal(() => db.exec(`INSERT OR IGNORE INTO ${insert}`))).toMatch(/at most 2\^52/);
        db.exec(next);
        expect(all(db, `SELECT id FROM ${table} ORDER BY id`)).toEqual([{ id: 1 }, { id: 2 }]);
      }
      // At the bound the counter does move, and there is room after it.
      const db = level16();
      db.exec(`INSERT OR IGNORE INTO ${bad(String(GIVEN_MAX))}`);
      expect(count(db, table)).toBe(1);
      db.exec(next);
      expect(largest(db, table)).toBe(GIVEN_MAX + 1);
    },
  );
});

describe('the delivery that keeps its identity', () => {
  it('a delivery is not moved onto another by its rowid, which would drop the proof of an alert', () => {
    const move = 'UPDATE OR REPLACE delivery SET rowid = 2 WHERE id = 1';
    const old = level15();
    old.exec(move);
    expect(all(old, 'SELECT id, event_id FROM delivery')).toEqual([{ id: 2, event_id: 1 }]);
    // As this app connects (src/open.ts), the other delivery is safe, but the id still moves.
    const asOpened = level15();
    asOpened.exec('PRAGMA recursive_triggers = ON');
    expect(refusal(() => asOpened.exec(move))).toMatch(/never deleted/);
    asOpened.exec('UPDATE delivery SET rowid = 3 WHERE id = 1');
    expect(all(asOpened, 'SELECT id FROM delivery ORDER BY id')).toEqual([{ id: 2 }, { id: 3 }]);

    const db = level16();
    for (const statement of [
      move,
      'UPDATE delivery SET rowid = 3 WHERE id = 1',
      'UPDATE delivery SET _rowid_ = 3 WHERE id = 1',
      'UPDATE delivery SET id = 3 WHERE id = 1',
      'UPDATE OR REPLACE delivery SET event_id = 2 WHERE id = 1',
      'UPDATE delivery SET channel_id = 9 WHERE id = 1',
      'UPDATE delivery SET profile_id = 9 WHERE id = 1',
    ]) {
      expect(
        refusal(() => db.exec(statement)),
        statement,
      ).toMatch(/identity never changes/);
    }
    expect(count(db, 'delivery')).toBe(2);
    // Its state still moves, as the outbox moves it.
    db.exec(`UPDATE delivery SET state = 'pending', outcome = 'retry', accepted_at = NULL,
      next_attempt_at = '${T}' WHERE id = 1`);
  });
});
