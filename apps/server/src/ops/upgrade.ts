// The copy of the database made before an upgrade's migrations (S§5.14). A migration cannot be undone,
// and the daily copies end at the last night: this one holds the database as the older build left it.
// No copy, no upgrade.
//
// The name says the schema level the copy holds, which is what a build can or cannot open. The last
// two are kept, beside the daily ones (backup.ts) and never counted with them. Where the start fails
// after the copy and the container is started again and again, each start would make the same copy and
// push the older one out: a copy equal to the last one of its level is dropped, and that one stands.
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  type Database,
  MIGRATIONS,
  type Migration,
  type MigrationReport,
  migrate,
  migrationLevel,
  openDatabase,
} from '@agentic-dasher/db';
import { removePartials, stampOf } from './backup.ts';
import { ownerOnlyDir, ownerOnlyFile } from './files.ts';

/** `agentic-dasher-level-17-before-upgrade-20261125T100000Z.db` */
const UPGRADE_NAME = /^agentic-dasher-level-(\d+)-before-upgrade-(\d{8}T\d{6}Z)\.db$/;
export const UPGRADE_COPIES_KEPT = 2;

export interface UpgradeCopy {
  /** Its name inside the backups directory. */
  readonly file: string;
  /** The schema level it holds. */
  readonly level: number;
  /** True when an earlier start had made this very copy already. */
  readonly reused: boolean;
}

export interface UpgradeReport extends MigrationReport {
  /** Null when nothing was pending, and for a new database. */
  readonly copy: UpgradeCopy | null;
}

/** An upgrade that did not happen. The message is for the person who reads the log. */
export abstract class UpgradeError extends Error {}

const reasonOf = (cause: unknown): string => {
  const { code, message } = cause as NodeJS.ErrnoException;
  return `${code ?? 'error'}: ${message}`;
};

/** What to do about a copy that failed, by what it failed on. */
function adviceOn(code: string): string {
  if (code.startsWith('SQLITE_CORRUPT') || code === 'SQLITE_NOTADB') {
    return (
      'The database file itself is damaged. Keep it, and restore the newest backup from before the ' +
      'damage (docs/restore.md, "Restore"). The version you ran before may still open the damaged one.'
    );
  }
  if (code === 'SQLITE_FULL' || code === 'ENOSPC') {
    return (
      'Make room on the disk for one more copy of the database (move older copies elsewhere), then ' +
      'start the app again. If the disk has room enough, the database file is probably damaged: ' +
      'restore the newest backup from before that (docs/restore.md, "Restore"). Until then the ' +
      'version you ran before can still be used.'
    );
  }
  return (
    'Make sure that the user this app runs as can write to that folder and that the disk has room for ' +
    'one more copy of the database (to free room, move older copies elsewhere), then start the app ' +
    'again. Until then the version you ran before still opens it.'
  );
}

/** The copy could not be made, so no migration ran. */
export class UpgradeCopyError extends UpgradeError {
  override name = 'UpgradeCopyError';
  constructor(level: number, dir: string, cause: unknown) {
    super(
      `The database was not upgraded. It is copied first, and the copy could not be written to ${dir} ` +
        `(${reasonOf(cause)}). Nothing was changed: it is still at level ${level}. ` +
        adviceOn((cause as NodeJS.ErrnoException).code ?? ''),
      { cause },
    );
  }
}

/** A migration failed after the copy was made. */
export class UpgradeFailedError extends UpgradeError {
  override name = 'UpgradeFailedError';
  /** `unchanged`: the file was read again after the failure and is at the level it had. */
  constructor(
    plan: { readonly level: number; readonly pending: readonly number[] },
    copy: string,
    unchanged: boolean,
    cause: unknown,
  ) {
    const goBack = 'docs/restore.md, "Go back to the version before an upgrade"';
    super(
      `The database was not upgraded: migrations ${plan.pending.join(', ')} failed ` +
        `(${reasonOf(cause)}). ` +
        (unchanged
          ? `Nothing was changed: it is still at level ${plan.level}, and the version you ran before ` +
            `still opens it (${goBack}). A copy from before the upgrade is in ${copy}. `
          : `The database may have been changed. As it was before, at level ${plan.level}, it is in ` +
            `${copy}: go back to the version you ran before and restore that copy (${goBack}). `) +
        'Starting this version again helps only where the reason above can be mended, such as a full disk.',
      { cause },
    );
  }
}

export interface UpgradeOptions {
  readonly db: Database;
  /** The file `db` has open. */
  readonly file: string;
  readonly backupsDir: string;
  /** Epoch milliseconds. */
  readonly now?: () => number;
  readonly migrations?: readonly Migration[];
  /** For tests: writes the copy to this path. */
  readonly copyTo?: (partial: string) => void;
}

/** Runs the pending migrations, after a copy of the database when there is one to upgrade. */
export function upgradeDatabase(options: UpgradeOptions): UpgradeReport {
  const made: { copy: UpgradeCopy; pending: readonly number[] }[] = [];
  try {
    const report = migrate(options.db, options.migrations ?? MIGRATIONS, {
      beforeApplying: ({ level, pending }) => {
        try {
          made.push({ copy: copyBeforeUpgrade(options, level), pending });
        } catch (error) {
          throw new UpgradeCopyError(level, options.backupsDir, error);
        }
      },
    });
    return { ...report, copy: made[0]?.copy ?? null };
  } catch (error) {
    // Without a copy no migration had started: the runner's own refusal, or the copy's.
    if (made[0] === undefined) throw error;
    const { copy, pending } = made[0];
    throw new UpgradeFailedError(
      { level: copy.level, pending },
      join(options.backupsDir, copy.file),
      levelOnDisk(options.file) === copy.level,
      error,
    );
  }
}

/** Through a connection of its own, which sees only what was committed; null where it cannot be read. */
function levelOnDisk(file: string): number | null {
  try {
    const db = openDatabase(file);
    try {
      return migrationLevel(db);
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

function copyBeforeUpgrade(options: UpgradeOptions, level: number): UpgradeCopy {
  const {
    backupsDir: dir,
    now = Date.now,
    copyTo = (to) => copyDatabase(options.file, to),
  } = options;
  ownerOnlyDir(dir);
  removePartials(dir);

  const nameAt = (ms: number) => `agentic-dasher-level-${level}-before-upgrade-${stampOf(ms)}.db`;
  let at = now();
  while (existsSync(join(dir, nameAt(at)))) at += 1_000;
  const file = nameAt(at);
  const partial = join(dir, `${file}.partial`);
  try {
    copyTo(partial);
    const last = upgradeCopies(dir)
      .filter((c) => c.level === level)
      .at(-1);
    if (last !== undefined && sameBytes(join(dir, last.file), partial)) {
      rmSync(partial, { force: true });
      return { file: last.file, level, reused: true };
    }
    // A copy of the database is as private as the database (files.ts), and on the disk before the
    // migrations are.
    ownerOnlyFile(partial);
    flush(partial);
    renameSync(partial, join(dir, file));
  } catch (error) {
    // Half a copy on a full disk is in the way of whatever the person does next.
    rmSync(partial, { force: true });
    throw error;
  }

  const older = upgradeCopies(dir).filter((c) => c.file !== file);
  for (const c of older.slice(0, Math.max(0, older.length - (UPGRADE_COPIES_KEPT - 1)))) {
    rmSync(join(dir, c.file), { force: true });
  }
  return { file, level, reused: false };
}

/** Through a connection of its own: the server's holds the write lock, inside a transaction. */
function copyDatabase(from: string, to: string): void {
  const source = openDatabase(from);
  try {
    source.backupTo(to);
  } finally {
    source.close();
  }
}

/** The copies this module named, oldest first. */
function upgradeCopies(dir: string): { file: string; level: number; stamp: string }[] {
  return readdirSync(dir)
    .flatMap((file) => {
      const [, level, stamp] = UPGRADE_NAME.exec(file) ?? [];
      return level === undefined || stamp === undefined
        ? []
        : [{ file, level: Number(level), stamp }];
    })
    .sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : 0));
}

function flush(file: string): void {
  const fd = openSync(file, 'r+');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Read in pieces: a database may be larger than the memory the app should use. */
function sameBytes(a: string, b: string): boolean {
  if (statSync(a).size !== statSync(b).size) return false;
  const files = [openSync(a, 'r')];
  try {
    files.push(openSync(b, 'r'));
    const pieces = files.map(() => Buffer.alloc(1 << 20));
    for (;;) {
      const read = files.map((fd, i) => readSync(fd, pieces[i] as Buffer));
      const [x, y] = pieces.map((piece, i) => piece.subarray(0, read[i]));
      if (x === undefined || y === undefined || !x.equals(y)) return false;
      if (x.length === 0) return true;
    }
  } finally {
    for (const fd of files) closeSync(fd);
  }
}
