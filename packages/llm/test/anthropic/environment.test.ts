// S§5.7 "Transport": nothing from the environment shapes a request. The SDK's constructor merges
// ANTHROPIC_CUSTOM_HEADERS into its default headers and builds every request's headers from them,
// so a line it cannot build (a bad header name) would fail every call before anything is sent.
// Against a real local server and the real fetch, so the headers checked are the ones on the wire.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { UNKNOWN_CAPABILITIES } from '@agentic-dasher/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { MESSAGES_USER_AGENT } from '../../src/anthropic/transport.ts';
import {
  EndpointKey,
  type Message,
  MessagesAdapter,
  type WireEndpoint,
  type WireRequest,
} from '../../src/index.ts';
import { completeStream } from './scripted.ts';

const KEY = 'sk-ant-test-0123456789abcdefghijklmnopqr';

const saved = process.env.ANTHROPIC_CUSTOM_HEADERS;
const servers: Server[] = [];
afterEach(async () => {
  if (saved === undefined) delete process.env.ANTHROPIC_CUSTOM_HEADERS;
  else process.env.ANTHROPIC_CUSTOM_HEADERS = saved;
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

/** A server that answers like the API and records each request's raw headers. */
async function api(): Promise<{ port: number; seen: [string, string][][] }> {
  const seen: [string, string][][] = [];
  const server = createServer((req, res) => {
    const pairs: [string, string][] = [];
    for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
      pairs.push([(req.rawHeaders[i] ?? '').toLowerCase(), req.rawHeaders[i + 1] ?? '']);
    }
    seen.push(pairs);
    req.resume();
    if ((req.url ?? '').startsWith('/v1/models/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'claude-haiku-5-5', type: 'model' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(completeStream('ok').join(''));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as AddressInfo).port, seen };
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
  messages: [user('hi')],
  tools: [],
  toolChoice: { type: 'auto' },
  output: null,
  effort: 'medium',
  maxOutputTokens: 256,
  cachePrefix: false,
  signal: new AbortController().signal,
  deadlineAt: Date.now() + 5_000,
});

/** Headers the HTTP client (undici) adds itself, whatever it is given. */
const CLIENT_OWN = [
  'accept-encoding',
  'accept-language',
  'connection',
  'content-length',
  'host',
  'sec-fetch-mode',
];

function expectAllowListed(pairs: [string, string][], accept: string, body: boolean): void {
  const ours = pairs.filter(([name]) => !CLIENT_OWN.includes(name));
  expect(Object.fromEntries(ours)).toEqual({
    accept,
    'anthropic-version': '2026-10-21',
    ...(body ? { 'content-type': 'application/json' } : {}),
    'user-agent': MESSAGES_USER_AGENT,
    'x-api-key': KEY,
  });
  // Each header once: nothing appended beside the adapter's own value.
  expect(ours).toHaveLength(body ? 5 : 4);
  expect(
    pairs
      .map(([name]) => name)
      .filter((n) => CLIENT_OWN.includes(n))
      .sort(),
  ).toEqual(body ? CLIENT_OWN : CLIENT_OWN.filter((n) => n !== 'content-length'));
}

describe('ANTHROPIC_CUSTOM_HEADERS', () => {
  it.each([
    ['a name with a space', 'Bad Name: v'],
    ['an empty name', ': novalue'],
    ['a non-ASCII name', 'X-Ü: v'],
    [
      'well-formed headers',
      'X-Leak: yes\nanthropic-beta: foo-2025\nAuthorization: Bearer other\nx-api-key: other',
    ],
  ])('with %s: the call and a probe succeed, and only the allow-list is sent', async (_, line) => {
    process.env.ANTHROPIC_CUSTOM_HEADERS = line;
    const server = await api();
    const adapter = new MessagesAdapter();
    const result = await adapter.call(endpoint(server.port), request());
    expect(result.ok ? 'ok' : result.failure).toBe('ok');
    const model = await adapter.getModel(endpoint(server.port), {
      signal: new AbortController().signal,
      deadlineAt: Date.now() + 5_000,
    });
    expect(model.ok ? 'ok' : model.failure).toBe('ok');
    expect(server.seen).toHaveLength(2);
    expectAllowListed(server.seen[0] ?? [], 'text/event-stream', true);
    expectAllowListed(server.seen[1] ?? [], 'application/json', false);
  });
});
