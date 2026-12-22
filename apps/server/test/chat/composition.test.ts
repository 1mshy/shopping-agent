// The composition root (index.ts) as the chat's door needs it: one chat store for the process, since
// it holds the claims being applied, and the session's profile. index.ts is imported with the HTTP
// server replaced by a stand-in, so nothing listens, no job starts and no request leaves.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from 'hono';
import { afterAll, expect, it, vi } from 'vitest';
import type { ChatRoutesDeps } from '../../src/chat/routes.ts';
import type { ChatStore } from '../../src/chat/store.ts';
import { fromAddress, PASSWORD, SAME_ORIGIN, tokenOf } from '../auth/harness.ts';

type Fetch = (request: Request, env: unknown) => Promise<Response>;
const seen = vi.hoisted(() => ({
  served: [] as unknown[],
  stores: [] as { deps: unknown; store: unknown }[],
  routes: [] as unknown[],
}));
vi.mock('@hono/node-server', () => ({
  serve: (options: { fetch: unknown }) => {
    seen.served.push(options.fetch);
    return { close: () => {} };
  },
}));
vi.mock('../../src/chat/store.ts', async (original) => {
  const real = await original<typeof import('../../src/chat/store.ts')>();
  return {
    ...real,
    createChatStore: (deps: Parameters<typeof real.createChatStore>[0]) => {
      const store = real.createChatStore(deps);
      seen.stores.push({ deps, store });
      return store;
    },
  };
});
vi.mock('../../src/chat/routes.ts', async (original) => {
  const real = await original<typeof import('../../src/chat/routes.ts')>();
  return {
    ...real,
    createChatRoutes: (deps: ChatRoutesDeps) => {
      seen.routes.push(deps);
      return real.createChatRoutes(deps);
    },
  };
});

const dir = mkdtempSync(join(tmpdir(), 'dasher-root-'));
const signals = ['SIGTERM', 'SIGINT'] as const;
const before = signals.map((s) => process.listeners(s));
afterAll(() => {
  for (const [i, s] of signals.entries()) {
    for (const f of process.listeners(s)) if (!before[i]?.includes(f)) process.off(s, f);
  }
  (seen.stores[0]?.deps as { db?: { close(): void } } | undefined)?.db?.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

it('makes one chat store, gives it to the routes, and takes the profile from the session', async () => {
  vi.stubEnv('DATA_DIR', dir);
  vi.stubEnv('WEB_ROOT', join(dir, 'none'));
  vi.stubEnv('ALLOWED_HOSTS', '');
  const said = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
  await import('../../src/index.ts');
  expect(existsSync(join(dir, 'agentic-dasher.db'))).toBe(true);

  expect(seen.stores).toHaveLength(1);
  expect(seen.routes).toHaveLength(1);
  const deps = seen.routes[0] as ChatRoutesDeps;
  expect(deps.chat).toBe(seen.stores[0]?.store as ChatStore);
  const session = { get: () => ({ profileId: 7 }) } as unknown as Context;
  expect(deps.profileId?.(session)).toBe(7);
  deps.onError?.(new Error('disk'), 'chat proposal 1');
  expect(said).toHaveBeenCalledExactlyOnceWith('chat proposal 1: disk');

  // Mounted, behind the session.
  const fetch = seen.served[0] as Fetch;
  const ask = (path: string, init: RequestInit = {}) =>
    fetch(new Request(`http://localhost${path}`, init), fromAddress('192.0.2.10'));
  expect((await ask('/api/chat/proposals/1')).status).toBe(401);
  const body = JSON.stringify({ password: PASSWORD });
  const setup = await ask('/api/auth/setup', { method: 'POST', headers: SAME_ORIGIN, body });
  const cookie = `dasher_session=${tokenOf(setup)}`;
  const none = await ask('/api/chat/proposals/1', { headers: { cookie } });
  expect(await none.json()).toEqual({ error: { code: 'not_found', message: 'No such proposal.' } });
});
