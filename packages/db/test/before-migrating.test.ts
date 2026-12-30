// migrate()'s `beforeApplying`: the server's copy of the database is made there (ops/upgrade.ts).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  type Database,
  ensureDefaultProfile,
  MIGRATIONS,
  MigrationError,
  migrate,
  migrationLevel,
  openDatabase,
} from '../src/index.ts';

let dir: string;
let db: Database;
const seen: { level: number; pending: readonly number[] }[] = [];
const beforeApplying = (plan: { level: number; pending: readonly number[] }) => {
  seen.push(plan);
};
const latest = MIGRATIONS.length;
const schemaOf = (d: Database) => d.orm.all(sql`select type, name, sql from sqlite_schema`);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dasher-before-'));
  db = openDatabase(join(dir, 'live.db'));
  seen.length = 0;
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

it('is told the old level and what is pending, once', () => {
  migrate(db, MIGRATIONS.slice(0, 17));
  migrate(db, MIGRATIONS, { beforeApplying });
  expect(seen).toEqual([{ level: 17, pending: MIGRATIONS.slice(17).map((m) => m.version) }]);
  expect(migrationLevel(db)).toBe(latest);
});

it('is not called for a new database, nor for one that is up to date', () => {
  migrate(db, MIGRATIONS, { beforeApplying });
  migrate(db, MIGRATIONS, { beforeApplying });
  expect(seen).toEqual([]);
});

it('is not called for a database this build refuses', () => {
  migrate(db);
  expect(() => migrate(db, MIGRATIONS.slice(0, 9), { beforeApplying })).toThrow(MigrationError);
  expect(seen).toEqual([]);
});

it('still sees the old database from another connection, and nobody writes meanwhile', () => {
  migrate(db, MIGRATIONS.slice(0, 9));
  ensureDefaultProfile(db);
  const other = openDatabase(join(dir, 'live.db'));
  other.exec('PRAGMA busy_timeout = 0');
  try {
    migrate(db, MIGRATIONS, {
      beforeApplying: () => {
        expect(migrationLevel(other)).toBe(9);
        expect(() => other.exec('delete from profile')).toThrow(/locked/);
      },
    });
  } finally {
    other.close();
  }
  expect(migrationLevel(db)).toBe(latest);
});

it('a throw leaves the database as it was, and goes to the caller as it is', () => {
  migrate(db, MIGRATIONS.slice(0, 9));
  const before = schemaOf(db);
  const failure = new Error('no copy');
  expect(() =>
    migrate(db, MIGRATIONS, {
      beforeApplying: () => {
        throw failure;
      },
    }),
  ).toThrow(failure);
  expect(migrationLevel(db)).toBe(9);
  expect(schemaOf(db)).toEqual(before);
  expect(db.orm.get(sql`pragma foreign_keys`)).toEqual({ foreign_keys: 1 });
});
