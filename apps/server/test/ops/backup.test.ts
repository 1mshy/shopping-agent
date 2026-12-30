import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type Database,
  ensureDefaultProfile,
  migrate,
  migrationLevel,
  openDatabase,
} from '@agentic-dasher/db';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BACKUP_JOB_NAME, backupJob, runBackup } from '../../src/ops/backup.ts';
import type { JobContext } from '../../src/scheduler/index.ts';

const at = (iso: string) => () => Date.parse(iso);

describe('runBackup', () => {
  let dir: string;
  let db: Database;
  let backups: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sa-backup-'));
    backups = join(dir, 'backups');
    db = openDatabase(join(dir, 'live.db'));
    migrate(db);
    ensureDefaultProfile(db);
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('writes a complete copy named by the UTC second, and the copy opens at the same level', () => {
    const result = runBackup({ db, dir: backups, now: at('2026-11-25T03:15:00.123Z') });
    expect(result.file).toBe('agentic-dasher-20261125T031500Z.db');
    expect(result.written).toBe(true);
    expect(result.bytes).toBeGreaterThan(0);
    expect(result.removed).toEqual([]);
    expect(readdirSync(backups)).toEqual(['agentic-dasher-20261125T031500Z.db']);

    const copy = openDatabase(join(backups, result.file));
    try {
      expect(migrationLevel(copy)).toBe(migrationLevel(db));
      expect(copy.orm.all<{ id: number }>(sql`select id from profile`)).toEqual([{ id: 1 }]);
    } finally {
      copy.close();
    }
  });

  it('keeps the newest copies and removes only older backups it named', () => {
    writeFileSync(join(dir, 'unrelated.db'), 'x');
    mkdtempSync(join(dir, 'x-'));
    for (const day of ['21', '22', '23', '24']) {
      runBackup({ db, dir: backups, now: at(`2026-11-${day}T03:15:00.000Z`), keep: 10 });
    }
    writeFileSync(join(backups, 'notes.txt'), 'kept');
    writeFileSync(join(backups, 'agentic-dasher-old.db'), 'kept: not a name this module writes');

    const result = runBackup({ db, dir: backups, now: at('2026-11-25T03:15:00.000Z'), keep: 2 });
    expect(result.removed).toEqual([
      'agentic-dasher-20261121T031500Z.db',
      'agentic-dasher-20261122T031500Z.db',
      'agentic-dasher-20261123T031500Z.db',
    ]);
    expect(readdirSync(backups).sort()).toEqual([
      'agentic-dasher-20261124T031500Z.db',
      'agentic-dasher-20261125T031500Z.db',
      'agentic-dasher-old.db',
      'notes.txt',
    ]);
  });

  it('removes a partial file left by an interrupted backup and never leaves one behind', () => {
    runBackup({ db, dir: backups, now: at('2026-11-24T03:15:00.000Z') });
    writeFileSync(join(backups, 'agentic-dasher-20261124T040000Z.db.partial'), 'truncated');
    runBackup({ db, dir: backups, now: at('2026-11-25T03:15:00.000Z') });
    expect(readdirSync(backups).sort()).toEqual([
      'agentic-dasher-20261124T031500Z.db',
      'agentic-dasher-20261125T031500Z.db',
    ]);
  });

  it('leaves an existing backup of the same second as it is', () => {
    const now = at('2026-11-25T03:15:00.000Z');
    const first = runBackup({ db, dir: backups, now });
    const second = runBackup({ db, dir: backups, now });
    expect(second).toEqual({ ...first, written: false });
    expect(readdirSync(backups)).toHaveLength(1);
  });

  it('refuses a keep below 1', () => {
    expect(() =>
      runBackup({ db, dir: backups, now: at('2026-11-25T03:15:00.000Z'), keep: 0 }),
    ).toThrow(RangeError);
  });

  it('is a daily scheduler job without a network gate', async () => {
    const job = backupJob({ db, dir: backups, now: at('2026-11-25T03:15:00.000Z') });
    expect(job).toMatchObject({ name: BACKUP_JOB_NAME, cron: '15 3 * * *', networkGate: false });
    expect(readdirSync(dir)).not.toContain('backups');
  });

  describe('at a start', () => {
    const HOUR = 3_600_000;
    const DAY = 24 * HOUR;
    const T0 = Date.parse('2026-11-25T10:00:00.000Z');
    const run = (ms: number, reason: 'boot' | 'slot') =>
      backupJob({ db, dir: backups, now: () => ms }).handler({ reason } as JobContext);
    const aWeek = () => {
      for (let n = 7; n > 0; n--) {
        runBackup({
          db,
          dir: backups,
          now: () => Date.parse('2026-11-25T03:15:00Z') - (n - 1) * DAY,
        });
      }
      return readdirSync(backups).sort();
    };

    it('seven restarts in an hour leave every older copy in place and add none', async () => {
      const before = aWeek();
      expect(before).toHaveLength(7);
      for (let n = 0; n < 7; n++) {
        expect(await run(T0 + n * 500_000, 'boot')).toEqual({
          written: false,
          newest: 'agentic-dasher-20261125T031500Z.db',
        });
      }
      expect(readdirSync(backups).sort()).toEqual(before);
    });

    it('a copy is made when there is none yet, and when the newest is 20 hours old', async () => {
      await run(T0, 'boot');
      await run(T0 + 20 * HOUR - 1_000, 'boot');
      expect(readdirSync(backups)).toEqual(['agentic-dasher-20261125T100000Z.db']);
      await run(T0 + 20 * HOUR, 'boot');
      expect(readdirSync(backups)).toHaveLength(2);
    });

    it('a machine off at night and started a little earlier each day has a copy of every day', async () => {
      for (let n = 0; n < 7; n++) await run(T0 + n * (DAY - HOUR / 2), 'boot');
      expect(
        readdirSync(backups)
          .map((name) => name.slice(15, 23))
          .sort(),
      ).toEqual([25, 26, 27, 28, 29, 30].map((d) => `202611${d}`).concat('20261201'));
    });

    it('the daily slot writes its copy however new the last one is', async () => {
      await run(T0, 'boot');
      await run(T0 + 60_000, 'slot');
      expect(readdirSync(backups)).toHaveLength(2);
    });

    it('copies named ahead of a clock put right count as neither new nor newer', async () => {
      for (let n = 0; n < 7; n++) {
        runBackup({ db, dir: backups, now: () => T0 + (400 + n) * DAY });
      }
      for (let n = 0; n < 3; n++) await run(T0 + n * 60_000, 'boot');
      const names = readdirSync(backups).sort();
      expect(names).toHaveLength(7);
      expect(names[0]).toBe('agentic-dasher-20261125T100000Z.db');
    });
  });
});
