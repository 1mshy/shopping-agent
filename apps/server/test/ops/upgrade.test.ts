// The copy made before an upgrade's migrations (S§5.14), on real files: which level it holds, that a
// copy that fails stops the upgrade, and that a restart loop neither fills the disk nor pushes a good
// copy out.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type Database,
  ensureDefaultProfile,
  MIGRATIONS,
  type Migration,
  migrate,
  migrationLevel,
  openDatabase,
} from '@agentic-dasher/db';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runBackup } from '../../src/ops/backup.ts';
import { UpgradeCopyError, upgradeDatabase } from '../../src/ops/upgrade.ts';

const latest = MIGRATIONS.at(-1)?.version ?? 0;
const T0 = Date.parse('2026-11-25T10:00:00.000Z');
const SEC = 1_000;

let dir: string;
let file: string;
let backups: string;
let db: Database;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dasher-upgrade-'));
  file = join(dir, 'agentic-dasher.db');
  backups = join(dir, 'backups');
  db = openDatabase(file);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function at(level: number): void {
  migrate(db, MIGRATIONS.slice(0, level));
  ensureDefaultProfile(db);
}
const setSetting = (value: string) =>
  db.orm.run(
    sql`insert into setting (key, value_json) values ('market.country', ${JSON.stringify(value)})
        on conflict (key) do update set value_json = excluded.value_json`,
  );
const upgrade = (now = T0, migrations: readonly Migration[] = MIGRATIONS) =>
  upgradeDatabase({ db, file, backupsDir: backups, now: () => now, migrations });
/** Every row of every table, and the schema. */
const contents = (d: Database) =>
  d.orm
    .all<{ name: string; sql: string }>(sql`select name, sql from sqlite_schema order by name`)
    .map((t) => [
      t,
      t.sql?.startsWith('CREATE TABLE')
        ? d.orm.all(sql`select * from ${sql.identifier(t.name)}`)
        : [],
    ]);
function inCopy<T>(name: string, read: (copy: Database) => T): T {
  const copy = openDatabase(join(backups, name));
  try {
    return read(copy);
  } finally {
    copy.close();
  }
}

describe('an upgrade', () => {
  it.each([9, 17])('from level %i first leaves a readable copy of that level', (level) => {
    at(level);
    setSetting('CA');
    const before = contents(db);
    const report = upgrade();
    const name = `agentic-dasher-level-${level}-before-upgrade-20261125T100000Z.db`;
    expect(report).toMatchObject({ level: latest, copy: { file: name, level } });
    expect(readdirSync(backups)).toEqual([name]);
    expect(migrationLevel(db)).toBe(latest);
    inCopy(name, (copy) => {
      expect(migrationLevel(copy)).toBe(level);
      expect(contents(copy)).toEqual(before);
      expect(copy.orm.all(sql`pragma integrity_check`)).toEqual([{ integrity_check: 'ok' }]);
    });
  });

  it('makes none for a new database, nor for one that is up to date', () => {
    expect(upgrade().copy).toBeNull();
    expect(upgrade().copy).toBeNull();
    expect(existsSync(backups)).toBe(false);
  });

  it('keeps the last two such copies, and removes only what it named itself', () => {
    mkdirSync(backups);
    const others = [
      'agentic-dasher-level-3-before-upgrade.db',
      'agentic-dasher-level-3-before-upgrade-20261101T100000Z.db.old',
      'my agentic-dasher-level-3-before-upgrade-20261101T100000Z.db',
      'notes.txt',
    ];
    for (const name of others) writeFileSync(join(backups, name), 'kept');
    const steps = [9, 12, 17, latest];
    at(steps[0] as number);
    for (const [i, level] of steps.slice(1).entries()) {
      upgrade(T0 + i * SEC, MIGRATIONS.slice(0, level));
    }
    expect(readdirSync(backups).sort()).toEqual(
      [
        ...others,
        'agentic-dasher-level-12-before-upgrade-20261125T100001Z.db',
        'agentic-dasher-level-17-before-upgrade-20261125T100002Z.db',
      ].sort(),
    );
  });

  it('is not counted among the daily copies, nor removed by them', () => {
    at(17);
    const day = (n: number) => () => T0 + n * 24 * 3_600 * SEC;
    for (let n = -7; n < 0; n++) runBackup({ db, dir: backups, now: day(n) });
    const daily = readdirSync(backups);
    expect(daily).toHaveLength(7);
    const { copy } = upgrade();
    expect(readdirSync(backups).sort()).toEqual([...daily, copy?.file].sort());
    for (let n = 1; n < 10; n++) runBackup({ db, dir: backups, now: day(n) });
    expect(readdirSync(backups)).toHaveLength(8);
    expect(readdirSync(backups)).toContain(copy?.file);
  });
});

describe('a copy that cannot be made', () => {
  it('stops the upgrade with not a row changed, and says what to do', () => {
    at(17);
    setSetting('CA');
    const before = contents(db);
    // A file where the folder should be: no right to write there, for whoever runs the tests.
    writeFileSync(backups, '');
    let thrown: unknown;
    try {
      upgrade();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(UpgradeCopyError);
    const { message } = thrown as Error;
    expect(message).toContain('Nothing was changed');
    expect(message).toContain(backups);
    expect(message).toContain('free');
    expect(migrationLevel(db)).toBe(17);
    expect(contents(db)).toEqual(before);
  });

  it('leaves no partial file on a full disk, and the older copies in place', () => {
    at(17);
    mkdirSync(backups);
    const old = 'agentic-dasher-level-9-before-upgrade-20261101T100000Z.db';
    writeFileSync(join(backups, old), 'old');
    const full = Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
    const copyTo = (partial: string) => {
      writeFileSync(partial, 'half');
      throw full;
    };
    for (let n = 0; n < 5; n++) {
      expect(() =>
        upgradeDatabase({ db, file, backupsDir: backups, now: () => T0 + n * SEC, copyTo }),
      ).toThrow(/SQLITE_FULL/);
    }
    expect(readdirSync(backups)).toEqual([old]);
    expect(migrationLevel(db)).toBe(17);
  });
});

describe('a restart loop', () => {
  const broken: Migration = { version: latest + 1, name: 'broken', sql: 'SELECT * FROM nowhere;' };
  const loop = (from: number) => {
    for (let n = 0; n < 12; n++) {
      // Each start is a new process on the file.
      db.close();
      db = openDatabase(file);
      expect(() => upgrade(from + n * SEC, [...MIGRATIONS, broken])).toThrow(/nowhere/);
    }
  };

  it('on a migration that fails leaves one copy, and the copy of the upgrade before it', () => {
    at(9);
    upgrade(T0 - 1_000 * SEC, MIGRATIONS.slice(0, 17));
    setSetting('CA');
    for (let n = -7; n < 0; n++) {
      runBackup({ db, dir: backups, now: () => T0 + n * 24 * 3_600 * SEC });
    }
    const before = new Map(readdirSync(backups).map((n) => [n, readFileSync(join(backups, n))]));
    loop(T0);
    const after = readdirSync(backups);
    expect(after).toHaveLength(before.size + 1);
    expect(after).toContain('agentic-dasher-level-17-before-upgrade-20261125T100000Z.db');
    for (const [name, bytes] of before) expect(readFileSync(join(backups, name))).toEqual(bytes);
    expect(migrationLevel(db)).toBe(17);
  });

  it('is not mistaken for a later upgrade from the same level: what changed since is copied', () => {
    at(17);
    setSetting('CA');
    loop(T0);
    setSetting('GB');
    const { copy } = upgrade(T0 + 100 * SEC);
    expect(copy?.reused).toBe(false);
    expect(readdirSync(backups)).toHaveLength(2);
    const country = inCopy(copy?.file ?? '', (c) => c.orm.get(sql`select value_json from setting`));
    expect(country).toEqual({ value_json: '"GB"' });
  });

  it('never writes over a copy of the same second', () => {
    at(17);
    setSetting('CA');
    loop(T0);
    setSetting('GB');
    expect(upgrade(T0).copy?.file).toBe(
      'agentic-dasher-level-17-before-upgrade-20261125T100001Z.db',
    );
    expect(readdirSync(backups)).toHaveLength(2);
  });
});
