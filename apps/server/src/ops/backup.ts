// Online backup (S§5.14): `VACUUM INTO` on a schedule, with a bounded number of copies kept.
//
// The copy is written under a `.partial` name and renamed when SQLite has finished, so a file
// with the final name is always a complete database: a crash or a full disk mid-backup leaves a
// `.partial`, which the next run removes. Only files this app named are ever deleted.
//
// A start makes a copy only when the newest is 20 hours old: restarts would otherwise push the older
// copies out. Not 24: a machine that is off at the daily slot and started a little earlier than the
// day before would go a day without one. The copies made before an upgrade have names and a number
// of their own (upgrade.ts).
import { existsSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Database } from '@agentic-dasher/db';
import type { JobDefinition } from '../scheduler/index.ts';
import { ownerOnlyDir, ownerOnlyFile } from './files.ts';

/** `agentic-dasher-20261125T031500Z.db`: the UTC second the backup started. */
const BACKUP_NAME = /^agentic-dasher-\d{8}T\d{6}Z\.db$/;
const PARTIAL_NAME = /^agentic-dasher-(?:level-\d+-before-upgrade-)?\d{8}T\d{6}Z\.db\.partial$/;
/** A start makes no copy when the newest is younger than this. */
const START_COPY_AFTER_MS = 20 * 60 * 60_000;

/** Inside the data directory. */
export const BACKUPS_DIR = 'backups';

/** Backups kept by default: a week of daily copies. */
export const DEFAULT_BACKUPS_KEPT = 7;

export interface BackupOptions {
  readonly db: Database;
  /** The directory backups are written to; created when missing. */
  readonly dir: string;
  /** Epoch milliseconds. */
  readonly now: () => number;
  /** How many backups to keep, newest first. At least 1. */
  readonly keep?: number;
}

export interface BackupResult {
  /** The backup's file name inside `dir`. */
  readonly file: string;
  readonly bytes: number;
  /** False when a backup of this same second already existed and was left as it was. */
  readonly written: boolean;
  /** Older backups removed to stay within `keep`, oldest first. */
  readonly removed: readonly string[];
}

/** The UTC second as the names write it: `20261125T031500Z`. */
export function stampOf(ms: number): string {
  return new Date(ms)
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z')
    .replace(/[-:]/g, '');
}

const backupName = (ms: number): string => `agentic-dasher-${stampOf(ms)}.db`;

/** Removes what an interrupted copy left behind. */
export function removePartials(dir: string): void {
  for (const name of readdirSync(dir)) {
    if (PARTIAL_NAME.test(name)) rmSync(join(dir, name), { force: true });
  }
}

/** The newest backup young enough that a start makes none; a name ahead of the clock says nothing. */
function madeLately(dir: string, now: number): string | undefined {
  if (!existsSync(dir)) return undefined;
  const [after, upTo] = [backupName(now - START_COPY_AFTER_MS), backupName(now)];
  return readdirSync(dir)
    .filter((name) => BACKUP_NAME.test(name) && name > after && name <= upTo)
    .sort()
    .at(-1);
}

/** Writes one backup of the live database and prunes old ones. Safe while the app is running. */
export function runBackup(options: BackupOptions): BackupResult {
  const keep = options.keep ?? DEFAULT_BACKUPS_KEPT;
  if (!Number.isInteger(keep) || keep < 1) {
    throw new RangeError(`keep must be a positive integer, got ${keep}`);
  }
  ownerOnlyDir(options.dir);
  removePartials(options.dir);

  const file = backupName(options.now());
  const target = join(options.dir, file);
  let written = false;
  if (!existsSync(target)) {
    const partial = `${target}.partial`;
    options.db.backupTo(partial);
    // A copy of the database is as private as the database (ops/files.ts).
    ownerOnlyFile(partial);
    renameSync(partial, target);
    written = true;
  }

  // Names sort by time: the stamp is fixed-width UTC. The one just written stays even where others
  // are named ahead of it, by a clock that has since been put right.
  const others = readdirSync(options.dir)
    .filter((name) => BACKUP_NAME.test(name) && name !== file)
    .sort();
  const removed = others.slice(0, Math.max(0, others.length - (keep - 1)));
  for (const name of removed) rmSync(join(options.dir, name), { force: true });

  return { file, bytes: statSync(target).size, written, removed };
}

export const BACKUP_JOB_NAME = 'backup';

export interface BackupJobOptions extends BackupOptions {
  /** croner syntax, UTC. Daily at 03:15 by default. */
  readonly cron?: string;
  readonly deadlineMs?: number;
}

/**
 * The backup as a scheduler job. It needs no network, so it has no DNS gate. The daily slot always
 * writes; a start only when there is no copy of the last 20 hours.
 */
export function backupJob(options: BackupJobOptions): JobDefinition {
  const { cron = '15 3 * * *', deadlineMs = 10 * 60_000, ...backup } = options;
  return {
    name: BACKUP_JOB_NAME,
    cron,
    deadlineMs,
    networkGate: false,
    handler: async ({ reason }) => {
      if (reason === 'boot') {
        const newest = madeLately(backup.dir, backup.now());
        if (newest !== undefined) return { written: false, newest };
      }
      const result = runBackup(backup);
      return { ...result, removed: [...result.removed] };
    },
  };
}
