import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { MIGRATIONS, migrate, openDatabase, schema } from '@agentic-dasher/db';
import { asc, eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { importTranco, TRANCO_MAX_ROWS } from '../../src/ops/import-tranco.ts';
import { insertStore, TempDb } from '../sweep/harness.ts';

const NOW = Date.parse('2026-11-29T12:00:00.000Z');
const PY22J = { listId: 'PY22J', listDate: '2026-11-26' };
/** The official file's shape: `rank,domain`, no header, CRLF line ends. */
const csv = (domains: readonly string[], eol = '\r\n') =>
  domains.map((domain, i) => `${i + 1},${domain}${eol}`).join('');

let tmp: TempDb;
beforeEach(() => {
  tmp = new TempDb();
});
afterEach(() => tmp.dispose());

const run = (
  text: string | Buffer,
  list: { listId: string; listDate: string } = PY22J,
  options: { maxRows?: number } = {},
) =>
  importTranco(Readable.from([Buffer.from(text)]), tmp.file, list, { now: () => NOW, ...options });
const ranks = () =>
  tmp.db.orm
    .select()
    .from(schema.trancoRank)
    .orderBy(asc(schema.trancoRank.rank))
    .all()
    .map((r) => `${r.rank},${r.domain}`);
const stored = () => tmp.db.orm.select().from(schema.trancoList).all();

describe('importTranco', () => {
  it("records the operator's list with its id, date and row count, and every rank by domain", async () => {
    // The head of PY22J, one of its `_wildcard_` entries (DNS-derived lists carry six), a
    // multi-label public suffix and a punycode domain.
    const domains = [
      'google.com',
      'cloudflare.com',
      'amazonaws.com',
      '_wildcard_.ph',
      'amazon.co.uk',
      'bestbuy.ca',
      'example.xn--p1ai',
    ];
    expect(await run(csv(domains), { listId: 'py22j', listDate: '2026-11-26' })).toEqual({
      listId: 'PY22J',
      listDate: '2026-11-26',
      rows: 7,
      storesUpdated: 0,
    });
    expect(stored()).toEqual([
      {
        id: 1,
        listId: 'PY22J',
        listDate: '2026-11-26',
        rowCount: 7,
        importedAt: '2026-11-29T12:00:00.000Z',
      },
    ]);
    expect(ranks()).toEqual(domains.map((d, i) => `${i + 1},${d}`));
  });

  it('reads LF line ends and a last line without one', async () => {
    expect((await run(csv(['a.com', 'b.com'], '\n').trimEnd())).rows).toBe(2);
    expect(ranks()).toEqual(['1,a.com', '2,b.com']);
  });

  it('replaces the previous list whole', async () => {
    await run(csv(['a.com', 'b.com', 'c.com']));
    expect(await run(csv(['d.com', 'a.com']), { listId: 'Z2XKG', listDate: '2026-11-28' })).toEqual(
      { listId: 'Z2XKG', listDate: '2026-11-28', rows: 2, storesUpdated: 0 },
    );
    expect(ranks()).toEqual(['1,d.com', '2,a.com']);
    expect(stored()).toMatchObject([{ listId: 'Z2XKG', listDate: '2026-11-28', rowCount: 2 }]);
  });

  it.each([
    ['a rank out of sequence', '1,a.com\n3,b.com\n', /line 2/],
    ['a list that does not start at rank 1', '2,a.com\n', /line 1/],
    ['a repeated rank', '1,a.com\n1,b.com\n', /line 2/],
    ['a rank with a leading zero', '01,a.com\n', /line 1/],
    ['a duplicate domain', '1,a.com\n2,b.com\n3,a.com\n', /a\.com/],
    ['a header row', 'rank,domain\n1,a.com\n', /line 1/],
    ['a blank line', '1,a.com\n\n2,b.com\n', /line 2/],
    ['a quoted field', '1,"a.com"\n', /line 1/],
    ['a third column', '1,a.com,x\n', /line 1/],
    ['a space', '1, a.com\n', /line 1/],
    ['an upper-case domain', '1,A.com\n', /line 1/],
    ['a single label', '1,com\n', /line 1/],
    ['an empty label', '1,a..com\n', /line 1/],
    ['a trailing dot', '1,a.com.\n', /line 1/],
    ['a label that starts with a hyphen', '1,-a.com\n', /line 1/],
    ['a label over 63 characters', `1,${'a'.repeat(64)}.com\n`, /line 1/],
    ['a domain over 253 characters', `1,${'a.'.repeat(126)}com\n`, /line 1/],
    ['a non-ASCII domain', '1,bücher.de\n', /line 1/],
    ['a byte order mark', '﻿1,a.com\n', /line 1/],
    ['lone CR line ends', '1,a.com\r2,b.com\r', /line 1/],
    ['an over-long line', `1,${'a'.repeat(100_000)}`, /line 1/],
    ['an empty file', '', /no rows/],
  ])('refuses %s whole and keeps the previous list', async (_, text, message) => {
    await run(csv(['kept.com', 'also-kept.com']));
    const before = { ranks: ranks(), list: stored() };
    await expect(run(text, { listId: 'Z2XKG', listDate: '2026-11-28' })).rejects.toThrow(message);
    expect({ ranks: ranks(), list: stored() }).toEqual(before);
  });

  it('refuses more rows than the cap, which is the top 1M', async () => {
    expect(TRANCO_MAX_ROWS).toBe(1_000_000);
    await expect(
      run(csv(['a.com', 'b.com', 'c.com', 'd.com']), PY22J, { maxRows: 3 }),
    ).rejects.toThrow(/more than 3 rows/);
    expect(stored()).toEqual([]);
    expect((await run(csv(['a.com', 'b.com', 'c.com']), PY22J, { maxRows: 3 })).rows).toBe(3);
  });

  it.each([
    { listId: '', listDate: '2026-11-26' },
    { listId: 'PY 2J', listDate: '2026-11-26' },
    { listId: 'PY22J/', listDate: '2026-11-26' },
    { listId: 'PY22J', listDate: '2026-11-31' },
    { listId: 'PY22J', listDate: '26 November 2026' },
    { listId: 'PY22J', listDate: '2026-11-26T00:00:00.000Z' },
    // Generated after today (UTC), allowing a day for the operator's time zone.
    { listId: 'PY22J', listDate: '2026-12-01' },
  ])('refuses the list name %o before reading the file', async (list) => {
    const input = new PassThrough();
    input.end(csv(['a.com']));
    await expect(importTranco(input, tmp.file, list, { now: () => NOW })).rejects.toThrow(
      /list id|list date/,
    );
    expect(input.readableLength).toBeGreaterThan(0);
    expect(stored()).toEqual([]);
  });

  it("accepts a list dated tomorrow in UTC, today in the operator's zone", async () => {
    expect((await run(csv(['a.com']), { listId: 'PY22J', listDate: '2026-11-30' })).rows).toBe(1);
  });

  it('takes the write lock only after the whole file has been read and checked', async () => {
    await run(csv(['kept.com']));
    // Another connection, as the running server's, that would rather fail than wait.
    tmp.db.exec('PRAGMA busy_timeout = 0');
    const input = new PassThrough();
    const done = importTranco(
      input,
      tmp.file,
      { listId: 'Z2XKG', listDate: '2026-11-28' },
      {
        now: () => NOW,
      },
    );
    input.write('1,a.com\r\n2,b.com\r\n');
    await new Promise((resolve) => setTimeout(resolve, 50));
    const storeId = insertStore(tmp.db, { host: 'written-meanwhile.ca' });
    expect(storeId).toBeGreaterThan(0);
    // Readers keep seeing the previous list until the import commits.
    expect(ranks()).toEqual(['1,kept.com']);
    input.end('3,c.com\r\n');
    expect((await done).rows).toBe(3);
    expect(ranks()).toEqual(['1,a.com', '2,b.com', '3,c.com']);
  });

  it('refuses a database file that does not exist, without creating one', async () => {
    const missing = join(tmp.dir, 'missing.db');
    await expect(
      importTranco(Readable.from([csv(['a.com'])]), missing, PY22J, { now: () => NOW }),
    ).rejects.toThrow(/ENOENT/);
    expect(existsSync(missing)).toBe(false);
  });

  it('refuses a database that Core has not migrated to a Tranco store yet', async () => {
    const at = MIGRATIONS.findIndex((m) => m.name.endsWith('_tranco_list'));
    const file = join(tmp.dir, 'older.db');
    const older = openDatabase(file);
    try {
      migrate(older, MIGRATIONS.slice(0, at));
    } finally {
      older.close();
    }
    await expect(
      importTranco(Readable.from([csv(['a.com'])]), file, PY22J, { now: () => NOW }),
    ).rejects.toThrow(/Start Core once/);
  });

  it('brings the Tranco reasons of directory stores in step with the new list in the same transaction', async () => {
    const s = schema.store;
    const reason = (domain: string, rank: number, list = 'list PY22J of 2026-11-26') =>
      `${domain} is in the Tranco top 1M (rank ${rank}, ${list})`;
    const add = (host: string, trustReasons: string[], trustTier?: 'known' | 'blocked') => {
      const id = insertStore(tmp.db, { host, ...(trustTier ? { trustTier } : {}) });
      tmp.db.orm.update(s).set({ trustReasons }).where(eq(s.id, id)).run();
    };
    add('www.bestbuy.ca', ['operator']);
    // A storefront on a platform's shared suffix is not the platform.
    add('kettles.myshopify.com', []);
    add('blocked.ca', ['owner blocked it'], 'blocked');
    add('sail.ca', [reason('sail.ca', 9, 'list ABCDE of 2026-01-01'), 'operator']);
    add('gone.ca', [reason('gone.ca', 12, 'list ABCDE of 2026-01-01')]);
    add('unranked.ca', ['operator']);
    const result = await run(csv(['bestbuy.ca', 'myshopify.com', 'blocked.ca', 'sail.ca']));
    expect(result.storesUpdated).toBe(3);
    const rows = Object.fromEntries(
      tmp.db.orm
        .select()
        .from(s)
        .all()
        .map((r) => [r.host, { tier: r.trustTier, reasons: r.trustReasons }]),
    );
    expect(rows).toEqual({
      'www.bestbuy.ca': { tier: 'known', reasons: ['operator', reason('bestbuy.ca', 1)] },
      'kettles.myshopify.com': { tier: 'known', reasons: [] },
      'blocked.ca': { tier: 'blocked', reasons: ['owner blocked it'] },
      'sail.ca': { tier: 'known', reasons: ['operator', reason('sail.ca', 4)] },
      'gone.ca': { tier: 'known', reasons: [] },
      'unranked.ca': { tier: 'known', reasons: ['operator'] },
    });
    // Unchanged reasons are not rewritten on a repeated import.
    expect(
      (await run(csv(['bestbuy.ca', 'myshopify.com', 'blocked.ca', 'sail.ca']))).storesUpdated,
    ).toBe(0);
    expect(
      tmp.db.orm.get(sql`select count(*) as n from store where trust_reasons_json like '%Tranco%'`),
    ).toEqual({ n: 2 });
  });
});
