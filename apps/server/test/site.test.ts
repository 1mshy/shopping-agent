// What the server answers a browser with: the API and the built web app under one set of response
// headers (S§5.15), whatever the route and whatever became of the request.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createSite } from '../src/site.ts';
import { call, type Harness, harness, setUp } from './auth/harness.ts';

const HTML =
  '<!doctype html><title>the app</title><script type="module" src="/assets/a.js"></script>';
let webRoot: string;
let h: Harness | undefined;

beforeEach(() => {
  webRoot = mkdtempSync(join(tmpdir(), 'dasher-web-'));
  mkdirSync(join(webRoot, 'assets'));
  writeFileSync(join(webRoot, 'index.html'), HTML);
  writeFileSync(join(webRoot, 'assets', 'a.js'), 'export {};');
  writeFileSync(join(webRoot, 'assets', 'a.css'), 'p{}');
});
afterEach(() => {
  h?.dispose();
  h = undefined;
  vi.restoreAllMocks();
  rmSync(webRoot, { recursive: true, force: true });
});

/** The directives of the policy an answer carries, by name. */
function policy(res: Response): Record<string, string> {
  const text = res.headers.get('content-security-policy') ?? '';
  return Object.fromEntries(
    text.split(';').map((part) => {
      const [name = '', ...values] = part.trim().split(/\s+/);
      return [name, values.join(' ')];
    }),
  );
}

function expectHeaders(res: Response, what: string) {
  expect(policy(res), what).toEqual({
    'default-src': "'self'",
    'object-src': "'none'",
    'base-uri': "'none'",
    'form-action': "'self'",
    'frame-ancestors': "'none'",
  });
  expect(res.headers.get('x-frame-options'), what).toBe('DENY');
  expect(res.headers.get('x-content-type-options'), what).toBe('nosniff');
  expect(res.headers.get('referrer-policy'), what).toBe('same-origin');
}

it('carries the headers on every route of the API, signed in or not', async () => {
  h = harness();
  const site = createSite(h.app, webRoot);
  const cookie = await setUp(h);
  const paths = new Map(
    h.app.routes.filter((r) => r.method !== 'ALL').map((r) => [`${r.method} ${r.path}`, r]),
  );
  expect(paths.size).toBeGreaterThan(30);
  for (const [name, route] of paths) {
    const path = route.path.replace(/:key\b/g, 'market.currency').replace(/:[A-Za-z]+/g, '999');
    for (const session of [undefined, cookie]) {
      const res = await site.request(`http://localhost${path}`, {
        method: route.method,
        headers: session === undefined ? {} : { Cookie: `dasher_session=${session}` },
      });
      await res.body?.cancel();
      expectHeaders(res, `${name} ${session === undefined ? 'signed out' : 'signed in'}`);
    }
  }
  const missing = await site.request('http://localhost/api/nothing-here', {
    headers: { Cookie: `dasher_session=${cookie}` },
  });
  expect(missing.status).toBe(404);
  expectHeaders(missing, 'an unknown path');
});

it('answers the API as it did, its own headers kept', async () => {
  h = harness();
  const site = createSite(h.app, webRoot);
  const res = await call(site as unknown as Harness['app'], '/api/auth/setup', {
    body: { password: 'correct horse battery staple' },
  });
  expect(res.status).toBe(201);
  expect(await res.json()).toEqual({ signedIn: true });
  expect(res.headers.get('set-cookie')).toContain('HttpOnly');
  expect(res.headers.get('content-type')).toContain('application/json');
});

it('carries them on the page, on its files and on a path of the app’s own', async () => {
  const site = createSite(new Hono(), webRoot);
  for (const [path, type, body] of [
    ['/', 'text/html', HTML],
    ['/index.html', 'text/html', HTML],
    ['/watches/of/mine', 'text/html', HTML],
    ['/assets/a.js', 'text/javascript', 'export {};'],
    ['/assets/a.css', 'text/css', 'p{}'],
  ] as const) {
    const res = await site.request(path);
    expect(res.status, path).toBe(200);
    expect(res.headers.get('content-type'), path).toContain(type);
    expect(await res.text(), path).toBe(body);
    expectHeaders(res, path);
  }
  const api = await site.request('/api/nothing-here');
  expect(api.status).toBe(404);
  expectHeaders(api, 'no page for a path of the API');
});

it('has the page asked for again each time, from the file and for any other address, and no other file', async () => {
  const site = createSite(new Hono(), webRoot);
  const kept = async (path: string, method = 'GET') => {
    const res = await site.request(path, { method });
    await res.body?.cancel();
    return res.headers.get('cache-control');
  };
  // The first two are the file itself; the others are answered with the page in its place.
  for (const path of ['/', '/index.html', '/watches/of/mine', '/assets/of-an-older-build.js']) {
    expect(await kept(path), path).toBe('no-cache');
    expect(await kept(path, 'HEAD'), path).toBe('no-cache');
  }
  for (const path of ['/assets/a.js', '/assets/a.css', '/api/nothing-here']) {
    expect(await kept(path), path).toBeNull();
  }
});

it('serves the API alone where no web app is built', async () => {
  const site = createSite(
    new Hono().get('/api/x', (c) => c.text('x')),
    join(webRoot, 'not-there'),
  );
  expectHeaders(await site.request('/api/x'), 'the API');
  const page = await site.request('/');
  expect(page.status).toBe(404);
  expectHeaders(page, 'no page');
});

it('carries them on an answer of an error, and on a stream without holding it back', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const api = new Hono()
    .get('/api/broken', () => {
      throw new Error('broken');
    })
    .get('/api/events', () => {
      const bytes = new TextEncoder();
      const body = new ReadableStream({
        async start(controller) {
          controller.enqueue(bytes.encode('data: 1\n\n'));
          await held;
          controller.enqueue(bytes.encode('data: 2\n\n'));
          controller.close();
        },
      });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    });
  const site = createSite(api, webRoot);
  const broken = await site.request('/api/broken');
  expect(broken.status).toBe(500);
  expectHeaders(broken, 'an error');

  const stream = await site.request('/api/events');
  expectHeaders(stream, 'a stream');
  expect(stream.headers.get('content-type')).toBe('text/event-stream');
  const reader = (stream.body as ReadableStream<Uint8Array>).getReader();
  const next = async () => new TextDecoder().decode((await reader.read()).value);
  expect(await next()).toBe('data: 1\n\n');
  release();
  expect(await next()).toBe('data: 2\n\n');
});
