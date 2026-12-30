// What a person reads in the log when the server does not start (S§5.14): the entry itself, run on a
// data directory of its own. It stops before it listens.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MIGRATIONS, migrate, migrationLevel, openDatabase } from '@agentic-dasher/db';
import { afterEach, beforeEach, expect, it } from 'vitest';

const ENTRY = fileURLToPath(new URL('../../src/index.ts', import.meta.url));
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dasher-start-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function start(env: Record<string, string>) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [ENTRY], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, DATA_DIR: dir, ...env },
    timeout: 50_000,
  });
  return { status, log: stdout + stderr };
}

it('a SEARXNG_URL that cannot be used is named in plain words, its value is not shown', () => {
  const { status, log } = start({ SEARXNG_URL: 'http://someone:hunter2@searxng:8080' });
  expect(status).toBe(1);
  expect(log).toContain('SEARXNG_URL');
  expect(log).toContain('http://searxng:8080');
  expect(log).not.toMatch(/hunter2|someone|RangeError|\n\s+at /);
  // Before anything is opened or upgraded.
  expect(readdirSync(dir)).toEqual([]);
}, 60_000);

it('an upgrade that fails after its copy names the copy, without a stack', () => {
  const file = join(dir, 'agentic-dasher.db');
  const db = openDatabase(file);
  migrate(db, MIGRATIONS.slice(0, 17));
  // A row that the foreign key check after the migrations refuses.
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec(
    "INSERT INTO event (profile_id, kind, created_at) VALUES (999, 'x', '2026-11-25T10:00:00.000Z')",
  );
  db.close();
  const { status, log } = start({});
  expect(status).toBe(1);
  const [copy] = readdirSync(join(dir, 'backups'));
  expect(copy).toMatch(/^agentic-dasher-level-17-before-upgrade-/);
  expect(log).toContain(copy);
  expect(log).toContain('Nothing was changed: it is still at level 17');
  expect(log).toContain('foreign key');
  expect(log).not.toMatch(/\n\s+at /);
  const after = openDatabase(file);
  expect(migrationLevel(after)).toBe(17);
  after.close();
}, 60_000);
