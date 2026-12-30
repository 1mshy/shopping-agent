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

/** The copy could not be made, so no migration ran. The message is for the person who reads the log. */
export class UpgradeCopyError extends Error {
  override name = 'UpgradeCopyError';
  constructor(level: number, dir: string, cause: unknown) {
    const { code, message } = cause as NodeJS.ErrnoException;
    super(
      `The database was not upgraded. It is copied first, and the copy could not be written to ${dir} ` +
        `(${code ?? 'error'}: ${message}). Nothing was changed: it is still at level ${level}. Make ` +
        'sure that the disk has room for one more copy of the database and that the user this app runs ' +
        'as can write to that folder (to free room, move older copies elsewhere), then start the app ' +
        'again. Until then the version you ran before still opens it.',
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
  let copy: UpgradeCopy | null = null;
  const report = migrate(options.db, options.migrations ?? MIGRATIONS, {
    beforeApplying: ({ level }) => {
      try {
        copy = copyBeforeUpgrade(options, level);
      } catch (error) {
        throw new UpgradeCopyError(level, options.backupsDir, error);
      }
    },
  });
  return { ...report, copy };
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
