// The name of the web build (P2-W4): read from the page that is served, and told in a header of every
// answer that the guard lets through.
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WEB_BUILD_HEADER } from '@agentic-dasher/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openWebPage } from '../src/web-page.ts';
import { call, type Harness, harness, setUp } from './auth/harness.ts';

const A = 'a'.repeat(16);
const B = '0123456789abcdef';
const page = (build: string, text = '') =>
  `<!doctype html><head><meta name="web-build" content="${build}"></head>${text}`;

describe('the page that is served', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dasher-web-'));
    file = join(dir, 'index.html');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('names its build', () => {
    writeFileSync(file, page(A));
    const web = openWebPage(file);
    expect([web.build(), web.html()]).toEqual([A, page(A)]);
  });

  it('names the new one once the page is built again under a running server', () => {
    writeFileSync(file, page(A));
    const web = openWebPage(file);
    writeFileSync(file, page(B, 'another length'));
    expect([web.build(), web.html()]).toEqual([B, page(B, 'another length')]);
  });

  it('names none while the page is not there, and goes on when it is back', () => {
    writeFileSync(file, page(A));
    const web = openWebPage(file);
    renameSync(file, `${file}.away`);
    expect([web.build(), web.html()]).toEqual([null, page(A)]);
    renameSync(`${file}.away`, file);
    expect(web.build()).toBe(A);
  });

  it('names none for a page that does not say, or says something else', () => {
    for (const html of ['<!doctype html>', page('1.2.3'), page(''), page(`${A}0`)]) {
      writeFileSync(file, html);
      expect(openWebPage(file).build(), html).toBeNull();
    }
  });
});

describe('the header', () => {
  let h: Harness;
  afterEach(() => h?.dispose());
  const named = async (answer: Response | Promise<Response>) =>
    (await answer).headers.get(WEB_BUILD_HEADER);

  it('is on every answer to somebody signed in, a refusal and a HEAD too', async () => {
    h = harness({ webBuild: () => A });
    const cookie = await setUp(h);
    for (const path of ['/api/settings', '/api/watches', '/api/search', '/api/health']) {
      expect(await named(call(h.app, path, { cookie })), path).toBe(A);
      expect(await named(call(h.app, path, { cookie, method: 'HEAD' })), path).toBe(A);
    }
    expect(await named(call(h.app, '/api/search/99', { cookie }))).toBe(A);
    expect(await named(call(h.app, '/api/no-such-thing', { cookie }))).toBe(A);
    expect(await named(call(h.app, '/api/search', { cookie, body: { input: 7 } }))).toBe(A);
  });

  it('is told somebody not signed in on the open routes alone', async () => {
    h = harness({ webBuild: () => A });
    await setUp(h);
    expect(await named(call(h.app, '/api/auth/status'))).toBe(A);
    expect(await named(call(h.app, '/api/health', { method: 'HEAD' }))).toBe(A);
    for (const path of ['/api/settings', '/api/search/1/events', '/api/no-such-thing']) {
      const refused = await call(h.app, path);
      expect([refused.status, await named(refused)], path).toEqual([401, null]);
    }
    const elsewhere = await call(h.app, '/api/health', { origin: 'http://shop.example' });
    expect([elsewhere.status, await named(elsewhere)]).toEqual([403, null]);
  });

  it('follows the page that is served now, and is not there when none is named', async () => {
    let build: string | null = A;
    h = harness({ webBuild: () => build });
    expect(await named(call(h.app, '/api/health'))).toBe(A);
    build = B;
    expect(await named(call(h.app, '/api/health'))).toBe(B);
    build = null;
    expect(await named(call(h.app, '/api/health'))).toBeNull();
    h.dispose();
    h = harness();
    expect(await named(call(h.app, '/api/health'))).toBeNull();
  });
});
