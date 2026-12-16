// The endpoint API (requirement 10) and the leak check across a whole life of an endpoint.
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { call } from '../auth/harness.ts';
import {
  claude,
  endpoints,
  KEY,
  leaks,
  localEndpoint,
  OTHER_KEY,
  type Rig,
  rig,
  signIn,
  unreachable,
} from './harness.ts';

let r: Rig;
afterEach(() => r?.dispose());

describe('the endpoint routes (requirement 10)', () => {
  it('need a session, and a same-origin JSON request to change anything', async () => {
    r = rig();
    const cookie = await signIn(r);
    expect((await call(r.app, '/api/llm/endpoints')).status).toBe(401);
    expect((await call(r.app, '/api/llm/endpoints', { body: claude() })).status).toBe(401);
    const crossSite = await call(r.app, '/api/llm/endpoints', {
      body: claude(),
      cookie,
      origin: 'http://localhost',
      headers: { Origin: 'https://evil.example' },
    });
    expect(crossSite.status).toBe(403);
    expect(r.fetch.seen).toHaveLength(0);
  });

  it('list, get, create, update, enable, disable, probe, edit and delete', async () => {
    r = rig();
    const cookie = await signIn(r);
    const created = await call(r.app, '/api/llm/endpoints', { body: claude(), cookie });
    expect(created.status).toBe(201);
    const { endpoint, probe } = (await created.json()) as {
      endpoint: { id: number };
      probe: { ok: boolean };
    };
    expect(probe.ok).toBe(true);
    const id = endpoint.id;
    const list = (await (await call(r.app, '/api/llm/endpoints', { cookie })).json()) as {
      endpoints: unknown[];
    };
    expect(list.endpoints).toHaveLength(1);
    expect((await call(r.app, `/api/llm/endpoints/${id}`, { cookie })).status).toBe(200);
    expect((await call(r.app, '/api/llm/endpoints/999', { cookie })).status).toBe(404);
    expect((await call(r.app, '/api/llm/endpoints/x', { cookie })).status).toBe(404);
    const renamed = await call(r.app, `/api/llm/endpoints/${id}`, {
      method: 'PATCH',
      body: { name: 'Judge' },
      cookie,
    });
    expect(((await renamed.json()) as { endpoint: { name: string } }).endpoint.name).toBe('Judge');
    expect(
      (await call(r.app, `/api/llm/endpoints/${id}/disable`, { body: {}, cookie })).status,
    ).toBe(200);
    expect(
      (await call(r.app, `/api/llm/endpoints/${id}/enable`, { body: {}, cookie })).status,
    ).toBe(200);
    const second = await call(r.app, '/api/llm/endpoints', {
      body: claude({ name: 'Two' }),
      cookie,
    });
    expect(second.status).toBe(409);
    expect((await call(r.app, `/api/llm/endpoints/${id}/probe`, { body: {}, cookie })).status).toBe(
      200,
    );
    const current = (await (await call(r.app, `/api/llm/endpoints/${id}`, { cookie })).json()) as {
      endpoint: { capabilities: Record<string, unknown> };
    };
    const edit = await call(r.app, `/api/llm/endpoints/${id}/record`, {
      method: 'PUT',
      body: { capabilities: { ...current.endpoint.capabilities, supportsTools: 'no' } },
      cookie,
    });
    expect(edit.status).toBe(200);
    expect(
      (await call(r.app, `/api/llm/endpoints/${id}`, { method: 'DELETE', cookie })).status,
    ).toBe(200);
    expect((await call(r.app, `/api/llm/endpoints/${id}`, { cookie })).status).toBe(404);
  });

  it('lists the models a key can use for the wizard, ids and names only, and stores nothing', async () => {
    r = rig();
    const cookie = await signIn(r);
    const res = await call(r.app, '/api/llm/models', { body: { key: KEY }, cookie });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      models: [
        { id: 'claude-haiku-5-5', displayName: 'Claude Haiku 5.5' },
        { id: 'claude-other', displayName: 'Claude Other' },
      ],
    });
    expect(r.fetch.seen.at(-1)?.url).toBe('https://api.anthropic.com/v1/models');
    expect(r.db.orm.all(sql`select * from llm_endpoint`)).toHaveLength(0);
    expect(r.db.orm.all(sql`select * from setting`)).toHaveLength(0);
    const refused = await call(r.app, '/api/llm/models', { body: { key: OTHER_KEY }, cookie });
    expect(refused.status).toBe(400);
    expect(leaks(await refused.text(), OTHER_KEY)).toBe(false);
  });

  it('refuses a bad body by naming the fields, never echoing what was sent', async () => {
    r = rig();
    const cookie = await signIn(r);
    const marker = 'MARKER-not-echoed-0123456789';
    const res = await call(r.app, '/api/llm/endpoints', {
      body: claude({ name: `x\n${marker}`, key: `${marker}\u0000` }),
      cookie,
    });
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).not.toContain(marker);
    expect(JSON.parse(text).error.fields).toEqual(expect.arrayContaining(['name', 'key']));
    const notJson = await call(r.app, '/api/llm/endpoints', {
      body: undefined,
      method: 'POST',
      cookie,
    });
    expect(notJson.status).toBe(400);
  });

  it('adds per-role states to /api/health, with no names', async () => {
    r = rig();
    await r.service.create(claude({ name: 'Secret Name' }), new AbortController().signal);
    const res = await call(r.app, '/api/health');
    const text = await res.text();
    expect(text).not.toContain('Secret Name');
    expect(JSON.parse(text).llm).toEqual({
      planner: { configured: false, breakerOpen: false },
      judge: { configured: true, breakerOpen: false },
      chat: { configured: false, breakerOpen: false },
      browse: { configured: false, breakerOpen: false },
    });
  });
});

describe('the key never leaves the server', () => {
  it('in any response, log line or stored column across a whole life of an endpoint', async () => {
    r = rig();
    const cookie = await signIn(r);
    const texts: string[] = [];
    const send = async (path: string, options: Parameters<typeof call>[2] = {}) => {
      const res = await call(r.app, path, { cookie, ...options });
      texts.push(`${res.status} ${await res.text()}`);
      return res;
    };
    // A wrong key first (the endpoint echoes it), then the right one.
    r.route = endpoints({ key: KEY });
    await send('/api/llm/endpoints', { body: claude({ key: OTHER_KEY }) });
    await send('/api/llm/endpoints', { body: localEndpoint({ key: OTHER_KEY }) });
    await send('/api/llm/endpoints/1', { method: 'PATCH', body: { key: KEY } });
    await send('/api/llm/endpoints/2', {
      method: 'PATCH',
      body: { key: KEY, model: 'local-model' },
    });
    await send('/api/llm/endpoints/1/enable', { body: {} });
    await send('/api/llm/endpoints/2/enable', { body: {} });
    await send('/api/llm/endpoints');
    await send('/api/llm/endpoints/1/probe', { body: {} });
    await send('/api/llm/models', { body: { key: KEY } });
    await send('/api/llm/models', { body: { key: OTHER_KEY } });
    // Failures: an outage, a breaker, a refusal.
    const breaker = r.service.forRole('judge')?.breaker;
    for (let i = 0; i < 3; i++) await breaker?.recordFailure('auth');
    r.route = unreachable;
    await send('/api/llm/endpoints/2/probe', { body: {} });
    const { llmHealthJob } = await import('../../src/llm/index.ts');
    await llmHealthJob({
      db: r.db,
      secrets: r.secrets,
      now: r.clock.now,
      fetch: r.fetch,
      log: (l) => r.logs.push(l),
    }).handler({
      signal: new AbortController().signal,
      runId: 1,
      reason: 'slot',
      coalescedSlots: 1,
      startedAt: new Date().toISOString(),
      report: () => {},
    });
    await send('/api/llm/endpoints/1', {
      method: 'PATCH',
      body: { name: 'x', key: 'bad key with spaces' },
    });
    await send('/api/health');
    await send('/api/llm/endpoints/1', { method: 'DELETE' });
    await send('/api/llm/endpoints/2', { method: 'DELETE' });

    const stored: string[] = [];
    const tables = r.db.orm.all<{ name: string }>(
      sql`select name from sqlite_master where type = 'table'`,
    );
    for (const { name } of tables) {
      for (const row of r.db.orm.all<Record<string, unknown>>(sql.raw(`select * from "${name}"`))) {
        for (const [column, value] of Object.entries(row)) {
          if (column === 'auth_enc' || column === 'value_enc' || column === 'secret_enc') continue;
          stored.push(
            String(value instanceof Uint8Array ? Buffer.from(value).toString('latin1') : value),
          );
        }
      }
    }
    const everything = [...texts, ...r.logs, ...stored].join('\n');
    expect(texts.length).toBeGreaterThan(10);
    expect(stored.length).toBeGreaterThan(0);
    expect(r.db.orm.all(sql`select * from notification_event`).length).toBeGreaterThan(0);
    expect(leaks(everything, KEY)).toBe(false);
    expect(leaks(everything, OTHER_KEY)).toBe(false);
  });
});
