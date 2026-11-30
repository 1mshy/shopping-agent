// Offline CLI (S§5.5): replace the local Tranco top-1M list with a CSV the operator already has.
// The server never downloads a list. Pipe the file into the running container using Compose exec -T.
import { createReadStream, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { openDatabase, schema } from '@agentic-dasher/db';
import { eq, ne, sql } from 'drizzle-orm';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { trancoLookup, updateTrancoReason } from '../directory/trust.ts';

/** Tranco's top 1M. A longer file (the site's "full list") is refused, not cut short. */
export const TRANCO_MAX_ROWS = 1_000_000;
/** Seven digits, a comma, a domain of at most 253 characters and a CR, with room to spare. */
const MAX_LINE = 300;
/**
 * `rank,domain`: a rank without leading zeros and a lower-case ASCII name of two or more labels.
 * Labels may hold `_`: DNS-derived source lists put `_wildcard_` entries in Tranco (PY22J has six),
 * and no store host can match one.
 */
const ROW = /^([1-9][0-9]{0,6}),([a-z0-9_-]{1,63}(?:\.[a-z0-9_-]{1,63})+)$/;
const HYPHEN_EDGE = /(?:^|\.)-|-(?:\.|$)/;
/** Tranco names a list with a short code of capitals and digits (PY22J). */
const LIST_ID = /^[A-Z0-9]{1,16}$/;
const DAY = 24 * 60 * 60_000;
const BATCH = 10_000;

/** The importer's own staging table, in the connection's temporary database (never the file). */
const stage = sqliteTable('tranco_stage', {
  domain: text('domain').primaryKey(),
  rank: integer('rank').notNull(),
});

export interface TrancoList {
  /** The list's id on tranco-list.eu, such as PY22J. */
  readonly listId: string;
  /** The day Tranco generated the list, YYYY-MM-DD, from the list's page. */
  readonly listDate: string;
}

export interface TrancoImport extends TrancoList {
  readonly rows: number;
  /** Directory stores whose Tranco reason the new list added, changed or removed. */
  readonly storesUpdated: number;
}

function checkList(list: TrancoList, now: number): TrancoList {
  const listId = list.listId.toUpperCase();
  if (!LIST_ID.test(listId))
    throw new Error(
      `The Tranco list id is letters and digits, as on its page (PY22J); got ${JSON.stringify(list.listId)}`,
    );
  const day = /^\d{4}-\d{2}-\d{2}$/.test(list.listDate)
    ? Date.parse(`${list.listDate}T00:00:00.000Z`)
    : Number.NaN;
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== list.listDate)
    throw new Error(
      `The Tranco list date is the day it was generated, YYYY-MM-DD; got ${JSON.stringify(list.listDate)}`,
    );
  // A day of slack for the operator's time zone.
  if (day > now + DAY) throw new Error(`The Tranco list date ${list.listDate} is in the future`);
  return { listId, listDate: list.listDate };
}

/**
 * Hands `take` each line of the file, numbered from 1, without its LF or CRLF, and returns the
 * number of lines. A line longer than MAX_LINE is refused before more of it is buffered.
 */
async function eachLine(input: Readable, take: (n: number, line: string) => void): Promise<number> {
  let pending = '';
  let n = 0;
  const cut = (line: string) => take(++n, line.endsWith('\r') ? line.slice(0, -1) : line);
  for await (const chunk of input) {
    // latin1 maps each byte to one character, so a non-ASCII byte fails the row check.
    pending += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('latin1');
    let start = 0;
    for (let end = pending.indexOf('\n'); end !== -1; end = pending.indexOf('\n', start)) {
      cut(pending.slice(start, end));
      start = end + 1;
    }
    pending = pending.slice(start);
    if (pending.length > MAX_LINE)
      throw new Error(`Tranco CSV line ${n + 1} is longer than ${MAX_LINE} characters`);
  }
  if (pending) cut(pending);
  return n;
}

/**
 * Reads and checks the whole file into a temporary table, then replaces the stored list, its
 * record and the stores' Tranco reasons in one transaction. Until the file has been read and
 * checked in full no write lock is taken, so the running server keeps writing, and readers see the
 * previous list until the commit. A malformed file is refused whole: the previous list stays.
 */
export async function importTranco(
  input: Readable,
  dbFile: string,
  list: TrancoList,
  options: { now?: () => number; maxRows?: number } = {},
): Promise<TrancoImport> {
  const now = options.now ?? Date.now;
  const maxRows = options.maxRows ?? TRANCO_MAX_ROWS;
  const { listId, listDate } = checkList(list, now());
  const db = openDatabase(realpathSync(dbFile));
  try {
    const tables = db.orm.get<{ n: number }>(
      sql`select count(*) as n from sqlite_schema where type = 'table' and name in ('tranco_list', 'tranco_rank')`,
    );
    if (tables?.n !== 2)
      throw new Error(
        'The database has no Tranco tables yet. Start Core once so it migrates the database, then import again.',
      );
    db.exec(
      'CREATE TEMP TABLE tranco_stage (domain TEXT NOT NULL PRIMARY KEY, rank INTEGER NOT NULL) WITHOUT ROWID',
    );
    const insert = db.orm
      .insert(stage)
      .values({ domain: sql.placeholder('domain'), rank: sql.placeholder('rank') })
      .onConflictDoNothing()
      .prepare();
    // A transaction that writes only the temporary database locks nothing in the file.
    const flush = (rows: [string, number][]) =>
      db.orm.transaction(() => {
        for (const [domain, rank] of rows)
          if (insert.run({ domain, rank }).changes === 0)
            throw new Error(`Tranco CSV line ${rank}: ${domain} is listed twice`);
      });

    let batch: [string, number][] = [];
    const rows = await eachLine(input, (n, line) => {
      if (n > maxRows) throw new Error(`The Tranco CSV has more than ${maxRows} rows`);
      const row = ROW.exec(line);
      if (!row?.[1] || !row[2])
        throw new Error(
          `Tranco CSV line ${n} is not "rank,domain" with a lower-case ASCII domain name`,
        );
      const rank = Number(row[1]);
      const domain = row[2];
      if (rank !== n) throw new Error(`Tranco CSV line ${n} has rank ${rank}: ranks run 1, 2, 3…`);
      if (domain.length > 253 || HYPHEN_EDGE.test(domain))
        throw new Error(`Tranco CSV line ${n}: ${domain} is not a domain name`);
      batch.push([domain, rank]);
      if (batch.length === BATCH) {
        flush(batch);
        batch = [];
      }
    });
    flush(batch);
    if (rows === 0) throw new Error('The Tranco CSV has no rows');

    const importedAt = new Date(now()).toISOString();
    const storesUpdated = db.orm.transaction(
      (tx) => {
        tx.run(sql`delete from tranco_rank`);
        tx.run(
          sql`insert into tranco_rank (domain, rank) select domain, rank from temp.tranco_stage`,
        );
        const record = { listId, listDate, rowCount: rows, importedAt };
        tx.insert(schema.trancoList)
          .values({ id: 1, ...record })
          .onConflictDoUpdate({ target: schema.trancoList.id, set: record })
          .run();
        // Every reason the old list gave changes with it. Blocked stores keep the owner's reasons.
        const s = schema.store;
        const reason = trancoLookup(tx);
        let updated = 0;
        for (const row of tx
          .select({ id: s.id, host: s.host, trustReasons: s.trustReasons })
          .from(s)
          .where(ne(s.trustTier, 'blocked'))
          .all()) {
          const trustReasons = updateTrancoReason(row.trustReasons, reason(row.host));
          if (!trustReasons) continue;
          tx.update(s).set({ trustReasons }).where(eq(s.id, row.id)).run();
          updated++;
        }
        return updated;
      },
      { behavior: 'immediate' },
    );
    // Give back the write-ahead log the swap filled, best effort: the checkpoint holds off new
    // writers while it waits for readers of the old snapshot, so it waits half a second at most
    // and otherwise leaves the log to the server's own checkpoints.
    db.exec('PRAGMA busy_timeout = 500');
    db.orm.get(sql`pragma wal_checkpoint(TRUNCATE)`);
    return { listId, listDate, rows, storesUpdated };
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  const [listId, listDate, file, ...extra] = process.argv.slice(2);
  if (!listId || !listDate || !file || extra.length)
    throw new Error(
      'Usage: node dist/import-tranco.mjs <list-id> <list-date YYYY-MM-DD> <tranco.csv | ->',
    );
  const dbFile = join(process.env.DATA_DIR ?? 'data', 'agentic-dasher.db');
  console.info(
    JSON.stringify(
      await importTranco(file === '-' ? process.stdin : createReadStream(file), dbFile, {
        listId,
        listDate,
      }),
    ),
  );
}
