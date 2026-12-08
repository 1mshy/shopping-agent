// The door for operator-configured service URLs (search/service.ts): http or https only, no
// redirect followed, a deadline, a body cap and the caller's AbortSignal.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseServiceUrl, serviceRequest } from '../../src/search/service.ts';
import { FakeClock, type ScriptedServer, scriptedServer } from './helpers.ts';

let server: ScriptedServer;
beforeEach(async () => {
  server = await scriptedServer(() => ({ body: { ok: true } }));
});
afterEach(async () => {
  await server.close();
});

describe('parseServiceUrl', () => {
  it('takes an http or https base URL with an optional path', () => {
    expect(parseServiceUrl('http://searxng:8080')?.href).toBe('http://searxng:8080/');
    expect(parseServiceUrl('https://search.example.org/searx/')?.href).toBe(
      'https://search.example.org/searx/',
    );
  });

  it('refuses other schemes, user-info, a query or a fragment, and text that is not a URL', () => {
    for (const bad of [
      'ftp://search.example.org',
      'file:///etc/passwd',
      'https://user:pass@search.example.org',
      'https://search.example.org/?a=1',
      'https://search.example.org/#x',
      'search.example.org',
      '',
    ]) {
      expect(parseServiceUrl(bad), bad).toBeNull();
    }
  });
});

describe('serviceRequest', () => {
  const clock = new FakeClock();
  const base = () => ({
    method: 'GET' as const,
    headers: {},
    deadline: clock.now() + 5_000,
    signal: new AbortController().signal,
    now: clock.now,
    maxBytes: 1_000,
  });

  it('returns the status, headers and body', async () => {
    server.script(() => ({ status: 503, headers: { 'retry-after': '7' }, body: 'busy' }));
    const r = await serviceRequest({ ...base(), url: new URL(`${server.origin}/x`) });
    expect(r.kind).toBe('ok');
    if (r.kind !== 'ok') return;
    expect(r.status).toBe(503);
    expect(r.headers.get('retry-after')).toBe('7');
    expect(new TextDecoder().decode(r.body)).toBe('busy');
  });

  it('never follows a redirect', async () => {
    server.script((req) =>
      req.url.pathname === '/x'
        ? { status: 302, headers: { location: '/y' } }
        : { body: 'followed' },
    );
    const r = await serviceRequest({ ...base(), url: new URL(`${server.origin}/x`) });
    expect(r).toEqual({ kind: 'failed', reason: 'redirect', status: 302 });
    expect(server.seen.map((s) => s.url.pathname)).toEqual(['/x']);
  });

  it('refuses a body over the cap', async () => {
    server.script(() => ({ body: 'x'.repeat(5_000) }));
    const r = await serviceRequest({ ...base(), url: new URL(`${server.origin}/x`) });
    expect(r).toEqual({ kind: 'failed', reason: 'too_large' });
  });

  it('stops at the deadline', async () => {
    server.script(() => 'hang');
    const started = Date.now();
    const r = await serviceRequest({
      ...base(),
      deadline: clock.now() + 150,
      url: new URL(`${server.origin}/x`),
    });
    expect(r).toEqual({ kind: 'failed', reason: 'timed_out' });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('does not start when the deadline has passed', async () => {
    const r = await serviceRequest({
      ...base(),
      deadline: clock.now(),
      url: new URL(`${server.origin}/x`),
    });
    expect(r).toEqual({ kind: 'failed', reason: 'timed_out' });
    expect(server.seen).toHaveLength(0);
  });

  it('honours the caller’s AbortSignal, before and during the exchange', async () => {
    const before = new AbortController();
    before.abort();
    expect(
      await serviceRequest({
        ...base(),
        signal: before.signal,
        url: new URL(`${server.origin}/x`),
      }),
    ).toEqual({ kind: 'failed', reason: 'cancelled' });
    expect(server.seen).toHaveLength(0);

    server.script(() => 'hang');
    const during = new AbortController();
    const pending = serviceRequest({
      ...base(),
      signal: during.signal,
      url: new URL(`${server.origin}/x`),
    });
    setTimeout(() => during.abort(), 50);
    expect(await pending).toEqual({ kind: 'failed', reason: 'cancelled' });
  });

  it('reports a refused connection as a network error', async () => {
    const closed = await scriptedServer(() => ({}));
    const origin = closed.origin;
    await closed.close();
    expect(await serviceRequest({ ...base(), url: new URL(`${origin}/x`) })).toEqual({
      kind: 'failed',
      reason: 'network_error',
    });
  });
});
