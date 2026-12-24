// The review routes in the app that index.ts puts together: where their files go, and that the larger
// request body is the import's alone. index.ts is imported with the HTTP server replaced by a
// stand-in, so nothing listens, no job starts and no request leaves.
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ImportReviewResponse } from '@agentic-dasher/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AppDeps, AppType } from '../../src/app.ts';
import { fromAddress, PASSWORD, SAME_ORIGIN, tokenOf } from '../auth/harness.ts';
import { reviewFile } from './synthetic.ts';

const seen = vi.hoisted(() => ({
  served: [] as unknown[],
  apps: [] as unknown[],
  dbs: [] as { close(): void }[],
}));
vi.mock('@hono/node-server', () => ({
  serve: (options: { fetch: unknown }) => {
    seen.served.push(options.fetch);
    return { close: () => {} };
  },
}));
vi.mock('../../src/app.ts', async (original) => {
  const real = await original<typeof import('../../src/app.ts')>();
  const createApp = (deps: AppDeps) => {
    const app = real.createApp(deps);
    seen.apps.push(app);
    return app;
  };
  return { ...real, createApp };
});
vi.mock('@agentic-dasher/db', async (original) => {
  const real = await original<typeof import('@agentic-dasher/db')>();
  const openDatabase = (...args: Parameters<typeof real.openDatabase>) => {
    const db = real.openDatabase(...args);
    seen.dbs.push(db);
    return db;
  };
  return { ...real, openDatabase };
});

const KIB = 1024;
const MIB = 1024 * KIB;
const FILES = '/api/review/files';
const dir = mkdtempSync(join(tmpdir(), 'dasher-review-root-'));
const signals = ['SIGTERM', 'SIGINT'] as const;
const before = signals.map((s) => process.listeners(s));
let app: AppType;
let cookie: string;

beforeAll(async () => {
  vi.stubEnv('DATA_DIR', dir);
  vi.stubEnv('WEB_ROOT', join(dir, 'none'));
  vi.stubEnv('ALLOWED_HOSTS', '');
  vi.spyOn(console, 'info').mockImplementation(() => {});
  await import('../../src/index.ts');
  expect(seen.apps).toHaveLength(1);
  app = seen.apps[0] as AppType;
  const body = JSON.stringify({ password: PASSWORD });
  cookie = `dasher_session=${tokenOf(await ask('POST', '/api/auth/setup', body))}`;
}, 60_000);
afterAll(() => {
  for (const [i, s] of signals.entries()) {
    for (const f of process.listeners(s)) if (!before[i]?.includes(f)) process.off(s, f);
  }
  for (const db of seen.dbs) db.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const ask = (
  method: string,
  path: string,
  body?: string | ReadableStream,
  headers: Record<string, string> = {},
) => {
  const init = {
    method,
    headers: { ...SAME_ORIGIN, ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body,
    ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
  } as RequestInit;
  const fetch = seen.served[0] as (request: Request, env: unknown) => Promise<Response>;
  return fetch(new Request(`http://localhost${path}`, init), fromAddress('192.0.2.10'));
};

/** JSON of exactly so many bytes: blanks may follow a value. */
const padded = (value: unknown, bytes: number) => JSON.stringify(value).padEnd(bytes, ' ');
const importOf = (seed: string) => ({ reviewerId: 'l1', file: reviewFile([], seed) });
const TOO_LARGE = {
  error: { code: 'payload_too_large', message: 'the request body is too large', fields: [] },
};

/** A body that never ends, and how many bytes of it were asked for. */
function endless() {
  const chunk = new Uint8Array(64 * KIB).fill(0x20);
  const read = { bytes: 0 };
  const body = new ReadableStream(
    {
      pull(controller) {
        read.bytes += chunk.length;
        if (read.bytes > 64 * MIB) controller.close();
        else controller.enqueue(chunk);
      },
    },
    { highWaterMark: 0 },
  );
  return { body, read };
}

describe('the size of a request body', () => {
  it('stays at 64 KiB for every other route of the app', { timeout: 60_000 }, async () => {
    const routes = app.routes.filter((r) => !['ALL', 'GET'].includes(r.method));
    const names = new Set(routes.map((r) => `${r.method} ${r.path}`));
    // Not vacuous: the walk meets the routes of every part, the queue's own others included.
    for (const name of [
      'POST /api/auth/login',
      'PUT /api/settings/:key',
      'POST /api/channels',
      'POST /api/watches',
      'POST /api/search',
      'POST /api/chat/conversations/:id/messages',
      `PUT ${FILES}/:id/labels`,
      `DELETE ${FILES}/:id`,
    ]) {
      expect(names).toContain(name);
    }
    expect(names.delete(`POST ${FILES}`)).toBe(true);
    const over = ' '.repeat(64 * KIB + 1);
    for (const name of names) {
      const [method, path] = name.split(' ') as [string, string];
      const res = await ask(method, path.replace(/:[A-Za-z]+/g, '1'), over);
      expect([name, res.status, await res.json()]).toEqual([name, 413, TOO_LARGE]);
    }
  });

  it('is not raised by an address or a method that is only like the import', async () => {
    const over = padded(importOf('like'), 64 * KIB + 1);
    for (const [method, path] of [
      ['POST', `${FILES}/`],
      ['PUT', FILES],
      ['PATCH', FILES],
      ['DELETE', FILES],
      ['POST', `${FILES}/import`],
      ['POST', `/api/settings/..%2Freview%2Ffiles`],
      ['POST', '/api/REVIEW/files'],
    ] as const) {
      expect((await ask(method, path, over)).status, `${method} ${path}`).toBe(413);
    }
  });

  it('is up to 4 MiB for the import, and not a byte more', async () => {
    expect((await ask('POST', FILES, padded(importOf('small'), 64 * KIB + 1))).status).toBe(201);
    expect((await ask('POST', FILES, padded(importOf('full'), 4 * MIB))).status).toBe(201);
    const files = readdirSync(join(dir, 'review')).length;
    const over = await ask('POST', FILES, padded(importOf('over'), 4 * MIB + 1));
    expect([over.status, await over.json()]).toEqual([413, TOO_LARGE]);
    expect(readdirSync(join(dir, 'review'))).toHaveLength(files);
  });

  it('is refused by what it says of itself, or as soon as it is past the limit', async () => {
    const said = endless();
    const length = { 'Content-Length': String(4 * MIB + 1) };
    expect((await ask('POST', FILES, said.body, length)).status).toBe(413);
    expect(said.read.bytes).toBe(0);
    const silent = endless();
    expect((await ask('POST', FILES, silent.body)).status).toBe(413);
    expect(silent.read.bytes).toBeLessThanOrEqual(4 * MIB + 64 * KIB);
    // Nothing is read for someone who is not signed in.
    const stranger = endless();
    expect((await ask('POST', FILES, stranger.body, { Cookie: '' })).status).toBe(401);
    expect(stranger.read.bytes).toBe(0);
  });
});

it('keeps the files in the data directory, and logs a write that failed', async () => {
  const file = reviewFile();
  const id = file.fingerprint.slice(0, 16);
  const imported = await ask('POST', FILES, JSON.stringify({ reviewerId: 'l1', file }));
  expect(imported.status).toBe(201);
  expect(existsSync(join(dir, 'review', id, 'file.json'))).toBe(true);
  const { entry } = ImportReviewResponse.parse(await imported.json());
  expect(Math.abs(Date.now() - Date.parse(entry.importedAt))).toBeLessThan(60_000);

  // The folder is a file now: nothing can be read or written there.
  rmSync(join(dir, 'review'), { recursive: true });
  writeFileSync(join(dir, 'review'), '');
  const said = vi.spyOn(console, 'error').mockImplementation(() => {});
  const res = await ask('POST', FILES, JSON.stringify({ reviewerId: 'l1', file }));
  expect(res.status).toBe(500);
  expect(await res.json()).toMatchObject({ error: { code: 'not_saved' } });
  expect(said).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^review POST: ENOTDIR/));
});
