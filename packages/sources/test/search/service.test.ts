// The door for operator-configured service URLs (search/service.ts): http or https only, no
// redirect followed, a deadline, a body cap and the caller's AbortSignal.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer as createSocketServer } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  afterMs,
  parseServiceUrl,
  serviceEndpoint,
  serviceRequest,
} from '../../src/search/service.ts';
import { FakeClock, type ScriptedServer, scriptedServer } from './helpers.ts';

interface Raw {
  readonly origin: string;
  close(): Promise<void>;
}

/** An HTTP server on 127.0.0.1 whose handler writes the response itself. */
async function rawServer(
  handle: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<Raw> {
  const server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** A TCP server on 127.0.0.1 that answers every connection with `bytes` as they are. */
async function socketServer(bytes: string): Promise<Raw> {
  const server = createSocketServer((socket) => {
    socket.on('error', () => undefined);
    socket.once('data', () => socket.end(bytes));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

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

  it('refuses an empty path segment or a backslash, which a resolver could read as another host', () => {
    for (const bad of [
      'http://searxng:8080//169.254.169.254/',
      'http://searxng:8080//evil.example',
      'http://searxng:8080/searx//',
      'http://searxng:8080/a//b/',
      'http://searxng:8080/\\evil.example/',
      'http://searxng:8080\\@evil.example/',
      'http:\\\\evil.example/',
    ]) {
      expect(parseServiceUrl(bad), bad).toBeNull();
    }
  });
});

describe('afterMs', () => {
  it('refuses a delay that is not a finite number', () => {
    for (const ms of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => afterMs(ms, () => undefined), String(ms)).toThrow(RangeError);
    }
    const cancel = afterMs(1_000, () => undefined);
    cancel();
  });
});

describe('serviceEndpoint', () => {
  it('sets the path on a copy of the base: the origin never changes', () => {
    const base = parseServiceUrl('https://search.example.org/searx');
    if (base === null) throw new Error('base');
    expect(serviceEndpoint(base, 'search').href).toBe('https://search.example.org/searx/search');
    const root = parseServiceUrl('http://searxng:8080');
    if (root === null) throw new Error('root');
    expect(serviceEndpoint(root, 'search').href).toBe('http://searxng:8080/search');
    expect(serviceEndpoint(root, '').href).toBe('http://searxng:8080/');
  });

  it('refuses a base whose path would resolve elsewhere, however it was made', () => {
    // A URL object built without parseServiceUrl: the path is still never resolved as a string.
    const crafted = new URL('http://searxng:8080/');
    crafted.pathname = '//169.254.169.254/';
    expect(() => serviceEndpoint(crafted, 'search')).toThrow(RangeError);
    expect(() => serviceEndpoint(new URL('http://searxng:8080/'), '/x')).toThrow(RangeError);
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

  it('waits for an answer under a deadline more than 2^31-1 ms away (no timer overflow)', async () => {
    for (const ahead of [2 ** 31 + 10, 40 * 86_400_000, Number.MAX_SAFE_INTEGER - clock.now()]) {
      server.script(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return { body: 'late but fine' };
      });
      const r = await serviceRequest({
        ...base(),
        deadline: clock.now() + ahead,
        url: new URL(`${server.origin}/x`),
      });
      expect(r.kind, String(ahead)).toBe('ok');
    }
  });

  it('sends nothing under a deadline that is not a finite number', async () => {
    for (const deadline of [Number.POSITIVE_INFINITY, Number.NaN]) {
      expect(
        await serviceRequest({ ...base(), deadline, url: new URL(`${server.origin}/x`) }),
      ).toEqual({ kind: 'failed', reason: 'timed_out' });
    }
    expect(server.seen).toHaveLength(0);
  });

  it('cuts a body that trickles past the deadline', async () => {
    const raw = await rawServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('[');
      const t = setInterval(() => res.write(' '), 20);
      res.on('close', () => clearInterval(t));
    });
    const started = Date.now();
    const r = await serviceRequest({
      ...base(),
      deadline: clock.now() + 200,
      maxBytes: 1_000_000,
      url: new URL(`${raw.origin}/x`),
    });
    await raw.close();
    expect(r).toEqual({ kind: 'failed', reason: 'timed_out' });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  describe('the body cap', () => {
    it('holds on a chunked body with no Content-Length', async () => {
      const raw = await rawServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        for (let i = 0; i < 50; i++) res.write('x'.repeat(100));
        res.end();
      });
      const r = await serviceRequest({ ...base(), url: new URL(`${raw.origin}/x`) });
      await raw.close();
      expect(r).toEqual({ kind: 'failed', reason: 'too_large' });
    });

    it('holds when the Content-Length is smaller than the body', async () => {
      const raw = await socketServer(
        `HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 100\r\nConnection: close\r\n\r\n${'x'.repeat(5_000)}`,
      );
      const r = await serviceRequest({ ...base(), url: new URL(`${raw.origin}/x`) });
      await raw.close();
      // Read only as far as declared, or failed: never more than the cap.
      if (r.kind === 'ok') expect(r.body.byteLength).toBeLessThanOrEqual(100);
      else expect(r.reason).toBe('network_error');
    });

    it('refuses a Content-Length over the cap before reading, even when the body is small', async () => {
      const raw = await socketServer(
        'HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 5000\r\nConnection: close\r\n\r\nsmall',
      );
      const r = await serviceRequest({ ...base(), url: new URL(`${raw.origin}/x`) });
      await raw.close();
      expect(r).toEqual({ kind: 'failed', reason: 'too_large' });
    });

    it('applies to the decoded body of a compressed answer', async () => {
      const packed = gzipSync('x'.repeat(50_000));
      expect(packed.byteLength).toBeLessThan(1_000);
      const raw = await rawServer((_req, res) => {
        res.writeHead(200, {
          'content-type': 'text/plain',
          'content-encoding': 'gzip',
          'content-length': String(packed.byteLength),
        });
        res.end(packed);
      });
      const r = await serviceRequest({ ...base(), url: new URL(`${raw.origin}/x`) });
      await raw.close();
      expect(r).toEqual({ kind: 'failed', reason: 'too_large' });
    });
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
