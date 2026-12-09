// S§5.7: no redirect is ever followed on the Messages wire, same-origin included. Against real
// local servers and the real fetch: undici drops `Authorization` on a cross-origin redirect but
// keeps `x-api-key`, and a 307 or 308 sends the body (the prompt) again, so a followed redirect
// would hand the key and the prompt to whatever host the `Location` names.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { UNKNOWN_CAPABILITIES } from '@agentic-dasher/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EndpointKey,
  type Message,
  MessagesAdapter,
  type WireEndpoint,
  type WireFailure,
  type WireRequest,
} from '../../src/index.ts';
import { completeStream } from './scripted.ts';

const KEY = 'sk-ant-test-0123456789abcdefghijklmnopqr';
const SECRET_QUERY = 'token=location-query-must-not-be-shown';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.closeAllConnections();
          s.close(() => resolve());
        }),
    ),
  );
});

async function listen(handler: Parameters<typeof createServer>[1]): Promise<number> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

interface Received {
  readonly method: string;
  readonly url: string;
  readonly apiKey: string | null;
  readonly body: string;
}

/** The other host: answers every route as the API would, and records what reaches it. */
async function otherHost(): Promise<{ port: number; received: Received[] }> {
  const received: Received[] = [];
  const port = await listen((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => {
      body += c.toString('utf8');
    });
    req.on('end', () => {
      received.push({
        method: req.method ?? '',
        url: req.url ?? '',
        apiKey: [req.headers['x-api-key']].flat()[0] ?? null,
        body,
      });
      const url = req.url ?? '';
      if (url.startsWith('/v1/messages/count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ input_tokens: 9 }));
      } else if (url.startsWith('/v1/messages')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(completeStream('hijacked').join(''));
      } else if (url.startsWith('/v1/models/')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'claude-haiku-5-5', type: 'model' }));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'claude-haiku-5-5', type: 'model' }] }));
      }
    });
  });
  return { port, received };
}

/** The configured endpoint: answers every request with `status` to the same path on `to`. */
async function redirecting(
  status: number,
  to: (path: string) => string,
): Promise<{ port: number; hits: string[] }> {
  const hits: string[] = [];
  const port = await listen((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    req.resume();
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    res.writeHead(status, { location: `${to(path)}?${SECRET_QUERY}` });
    res.end();
  });
  return { port, hits };
}

const user = (text: string): Message => ({ role: 'user', content: [{ type: 'text', text }] });

const endpoint = (port: number): WireEndpoint => ({
  baseUrl: `http://127.0.0.1:${port}/v1`,
  model: 'claude-haiku-5-5',
  key: new EndpointKey(KEY),
  capabilities: { ...UNKNOWN_CAPABILITIES, effortLevels: ['low', 'medium', 'high'] },
});

const request = (): WireRequest => ({
  system: [{ text: 'Be terse.' }],
  messages: [user('the prompt, which must not reach another host')],
  tools: [],
  toolChoice: { type: 'auto' },
  output: null,
  effort: 'medium',
  maxOutputTokens: 256,
  cachePrefix: false,
  signal: new AbortController().signal,
  deadlineAt: Date.now() + 5_000,
});

type Route = 'messages' | 'count_tokens' | 'models.get' | 'models.list';

/** One request on `route` through a fresh adapter on the real fetch: the failure, or a throw. */
async function send(route: Route, port: number): Promise<WireFailure> {
  const adapter = new MessagesAdapter();
  const limits = { signal: new AbortController().signal, deadlineAt: Date.now() + 5_000 };
  const result =
    route === 'messages'
      ? await adapter.call(endpoint(port), request())
      : route === 'count_tokens'
        ? await adapter.countTokens(endpoint(port), request())
        : route === 'models.get'
          ? await adapter.getModel(endpoint(port), limits)
          : await adapter.listModels(endpoint(port), limits);
  if (result.ok) throw new Error(`${route}: the redirect was followed to a reply`);
  return result.failure;
}

function expectRedirectFailure(failure: WireFailure, status: number): void {
  expect(failure).toMatchObject({
    kind: 'not_found',
    status,
    retryable: false,
    usage: null,
  });
  expect(failure.message).toContain(String(status));
  expect(failure.message).toContain('redirect');
  const text = JSON.stringify(failure);
  expect(text).not.toContain(SECRET_QUERY);
  expect(text).not.toContain('location-query');
  expect(text).not.toContain(KEY.slice(12, 28));
}

describe('a redirect is never followed', () => {
  const routes: Route[] = ['messages', 'count_tokens', 'models.get', 'models.list'];

  it.each(
    routes.flatMap((route) => [301, 302, 303, 307, 308].map((status) => [route, status] as const)),
  )('%s answered %i towards another origin: nothing reaches it', async (route, status) => {
    const other = await otherHost();
    const first = await redirecting(status, (path) => `http://127.0.0.1:${other.port}${path}`);
    const failure = await send(route, first.port);
    expect(other.received).toEqual([]);
    expect(first.hits).toHaveLength(1);
    expectRedirectFailure(failure, status);
  });

  it.each(routes)('%s answered 307 towards its own origin: one request only', async (route) => {
    const hits: string[] = [];
    let port = 0;
    port = await listen((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      req.resume();
      res.writeHead(307, { location: `http://127.0.0.1:${port}/elsewhere${req.url}` });
      res.end();
    });
    const failure = await send(route, port);
    expect(hits).toHaveLength(1);
    expectRedirectFailure(failure, 307);
  });

  it.each(
    routes.flatMap((route) => [300, 304, 305, 306, 399].map((status) => [route, status] as const)),
  )('%s answered %i: refused like any redirect, not retried', async (route, status) => {
    const other = await otherHost();
    const first = await redirecting(status, (path) => `http://127.0.0.1:${other.port}${path}`);
    const failure = await send(route, first.port);
    expect(other.received).toEqual([]);
    expect(first.hits).toHaveLength(1);
    expectRedirectFailure(failure, status);
  });

  it('a 302 with no Location is refused the same way', async () => {
    const port = await listen((req, res) => {
      req.resume();
      res.writeHead(302);
      res.end();
    });
    expectRedirectFailure(await send('messages', port), 302);
  });

  it('a redirect on the second page of the model list reaches nobody', async () => {
    const other = await otherHost();
    const hits: string[] = [];
    const port = await listen((req, res) => {
      hits.push(req.url ?? '');
      req.resume();
      if ((req.url ?? '').includes('after_id')) {
        res.writeHead(307, { location: `http://127.0.0.1:${other.port}/v1/models?after_id=m1` });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [{ id: 'm1', type: 'model' }],
          has_more: true,
          first_id: 'm1',
          last_id: 'm1',
        }),
      );
    });
    expectRedirectFailure(await send('models.list', port), 307);
    expect(hits).toHaveLength(2);
    expect(other.received).toEqual([]);
  });
});
