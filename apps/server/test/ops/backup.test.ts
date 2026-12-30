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
    const run = (ms: number, reason: 'boot' | 'slot', cron?: string) =>
      backupJob({ db, dir: backups, now: () => ms, ...(cron && { cron }) }).handler({
        reason,
      } as JobContext);
    const utc = (iso: string) => Date.parse(`${iso}:00.000Z`);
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

    it('a copy is made when there is none yet, and when a daily slot has passed since the newest', async () => {
      await run(T0, 'boot');
      await run(utc('2026-11-26T03:14'), 'boot');
      expect(readdirSync(backups)).toEqual(['agentic-dasher-20261125T100000Z.db']);
      await run(utc('2026-11-26T03:15'), 'boot');
      await run(utc('2026-11-26T03:16'), 'boot');
      expect(readdirSync(backups).sort()).toEqual([
        'agentic-dasher-20261125T100000Z.db',
        'agentic-dasher-20261126T031500Z.db',
      ]);
    });

    // Fourteen days of a machine switched on at an hour (UTC) and left on for some hours. The daily
    // slot runs where the machine is on at 03:15. One copy a day, and one for the very first start.
    it.each<[string, (day: number) => number | null, number, number]>([
      ['always on, started once', (day) => (day === 0 ? 0 : null), 24 * 14, 15],
      ['always on, restarted at 00:00', () => 0, 24, 15],
      ['09:30 to 17:30', () => 9.5, 8, 14],
      ['eight hours, half an hour earlier each day', (day) => 12 - day / 2, 8, 14],
      ['23:30 to 05:00 (an evening in New York)', () => 23.5, 5.5, 15],
      ['23:00 to 05:00 (an evening in Chicago)', () => 23, 6, 15],
      ['00:00 to 06:00 (a later one in Chicago)', () => 24, 6, 15],
      ['01:00 to 06:00 (an evening in Los Angeles)', () => 25, 5, 15],
      ['always on, restarted at 23:30', () => 23.5, 24, 15],
      ['always on, restarted at 15:00', () => 15, 24, 15],
    ])('one copy a day, so seven reach back six days: %s', async (_, onAt, hours, copies) => {
      const first = utc('2026-11-02T00:00');
      const events: [number, 'boot' | 'slot'][] = [];
      for (let day = 0; day < 14; day++) {
        const hour = onAt(day);
        if (hour === null) continue;
        const on = first + day * DAY + hour * HOUR;
        events.push([on, 'boot']);
        for (let slot = first + 3.25 * HOUR; slot < on + hours * HOUR; slot += DAY) {
          if (slot > on) events.push([slot, 'slot']);
        }
      }
      events.sort(([a], [b]) => a - b);
      let written = 0;
      for (const [ms, reason] of events) {
        if (((await run(ms, reason)) as { written: boolean }).written) written += 1;
      }
      expect(written).toBe(copies);
      const days = readdirSync(backups).map((name) => name.slice(15, 23));
      expect(new Set(days).size).toBe(7);
      const [oldest, newest] = [days.sort()[0], days.at(-1)].map(Number) as [number, number];
      expect(newest - oldest).toBe(6);
    });

    it('a clock set back: one copy where none is of its time since the slot, then no more', async () => {
      const before = aWeek();
      // To a day that has its copy, before and after that day's slot.
      for (const back of ['2026-11-23T10:00', '2026-11-23T02:00']) {
        expect(await run(utc(back), 'boot')).toMatchObject({ written: false });
      }
      expect(readdirSync(backups).sort()).toEqual(before);
      // To before every copy: they are all ahead of it.
      for (let n = 0; n < 3; n++) await run(utc('2026-11-10T10:00') + n * 60_000, 'boot');
      expect(readdirSync(backups).sort()).toEqual([
        'agentic-dasher-20261110T100000Z.db',
        ...before.slice(1),
      ]);
      // Put right again: the newest copy is once more of today.
      expect(await run(T0, 'boot')).toEqual({ written: false, newest: before.at(-1) });
    });

    it('the slot is the one of the cron the job has now', async () => {
      const made = () => readdirSync(backups).map((name) => name.slice(15, 28));
      await run(utc('2026-11-25T03:15'), 'slot');
      // Moved to 15:00: nothing is owed until then.
      await run(utc('2026-11-25T14:59'), 'boot', '0 15 * * *');
      expect(made()).toEqual(['20261125T0315']);
      await run(utc('2026-11-25T16:00'), 'boot', '0 15 * * *');
      await run(utc('2026-11-26T14:00'), 'boot', '0 15 * * *');
      expect(made().sort()).toEqual(['20261125T0315', '20261125T1600']);
      // Then to Mondays: the 30th is the next.
      await run(utc('2026-11-29T23:00'), 'boot', '15 3 * * 1');
      expect(made()).toHaveLength(2);
      await run(utc('2026-11-30T09:00'), 'boot', '15 3 * * 1');
      expect(made().sort().at(-1)).toBe('20261130T0900');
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
