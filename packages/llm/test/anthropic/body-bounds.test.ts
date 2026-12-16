// Every 2xx body on the Messages wire is bounded (PR 72 review, H1), on a real loopback server: an
// event stream at 64 MiB in all and at 4 MiB without a line break (the Chat Completions decoder's
// line bound), a JSON body at 4 MiB. A cut is `invalid_response`, as the Chat Completions adapter
// gives for its over-long line, and the connection is closed. Before the bound, an endless SSE line
// took the process from 114 MiB to 2.1 GiB in 3 s.
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { UNKNOWN_CAPABILITIES } from '@agentic-dasher/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { BodyTooLong, classifyError } from '../../src/anthropic/transport.ts';
import {
  EndpointKey,
  MessagesAdapter,
  type MessagesFetch,
  type WireEndpoint,
  type WireRequest,
} from '../../src/index.ts';

const MiB = 1024 * 1024;
/** What may be read past a bound: the chunk that crossed it (undici reads at most 64 KiB). */
const SLACK = MiB;

let server: Server | null = null;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  server = null;
});

interface Pumped {
  /** Bytes the server wrote. */
  sent: number;
  /** Resolves when the server sees the connection closed by the client. */
  closed: Promise<void>;
}

/**
 * A server that answers every request 200 with `type`, writes `head`, then `piece` over and over
 * as fast as the socket takes it, until the client goes away.
 */
function pumping(
  type: string,
  head: string,
  piece: Buffer,
): Promise<{ port: number; pumped: Pumped }> {
  let onClose: () => void = () => {};
  const pumped: Pumped = { sent: 0, closed: new Promise((r) => (onClose = r)) };
  const s = createServer((req, res: ServerResponse) => {
    req.resume();
    res.on('close', onClose);
    res.writeHead(200, { 'content-type': type });
    res.write(head);
    const go = () => {
      while (!res.destroyed) {
        pumped.sent += piece.byteLength;
        if (!res.write(piece)) return void res.once('drain', go);
      }
    };
    go();
  });
  server = s;
  return new Promise((resolve) =>
    s.listen(0, '127.0.0.1', () => resolve({ port: (s.address() as AddressInfo).port, pumped })),
  );
}

/** The global fetch, counting every body byte the adapter reads. */
function counting(): MessagesFetch & { read: number } {
  const state = { read: 0 };
  const fn = async (input: string | URL | Request, init?: RequestInit) => {
    const response = await globalThis.fetch(input, init);
    const source = response.body;
    if (source === null) return response;
    const reader = source.getReader();
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          const { done, value } = await reader.read();
          if (done) return controller.close();
          state.read += value.byteLength;
          controller.enqueue(value);
        },
        cancel(reason) {
          return reader.cancel(reason);
        },
      },
      { highWaterMark: 0 },
    );
    return new Response(body, { status: response.status, headers: response.headers });
  };
  // A getter, read when asked (Object.assign would copy its value once).
  return Object.defineProperty(fn, 'read', { get: () => state.read }) as MessagesFetch & {
    read: number;
  };
}

const endpoint = (port: number): WireEndpoint => ({
  baseUrl: `http://127.0.0.1:${port}/v1`,
  model: 'claude-haiku-5-5',
  key: new EndpointKey('sk-ant-test-0123456789abcdefghijklmnop'),
  capabilities: UNKNOWN_CAPABILITIES,
});

const request = (ms: number): WireRequest => ({
  system: [],
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
  tools: [],
  toolChoice: { type: 'auto' },
  output: null,
  effort: 'low',
  maxOutputTokens: 16,
  cachePrefix: false,
  signal: new AbortController().signal,
  deadlineAt: Date.now() + ms,
});

/** Within 2 s of the call's end, the server saw the connection closed. */
async function closedSoon(pumped: Pumped) {
  const timeout = new Promise<'open'>((r) => setTimeout(() => r('open'), 2000));
  expect(await Promise.race([pumped.closed.then(() => 'closed' as const), timeout])).toBe('closed');
}

describe('bounded 2xx bodies on the Messages wire', () => {
  it('cuts an event stream line with no line break at 4 MiB', async () => {
    const { port, pumped } = await pumping(
      'text/event-stream',
      'event: message_start\ndata: "',
      Buffer.alloc(MiB, 'x'),
    );
    const fetch = counting();
    const started = performance.now();
    const r = await new MessagesAdapter({ fetch }).call(endpoint(port), request(5000));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.failure.kind).toBe('invalid_response');
    expect(r.failure.retryable).toBe(true);
    expect(r.failure.message).toMatch(/line/);
    expect(fetch.read).toBeLessThanOrEqual(4 * MiB + SLACK);
    expect(performance.now() - started).toBeLessThan(4000);
    await closedSoon(pumped);
  }, 20_000);

  it('cuts an event stream at 64 MiB in all, however short its lines', async () => {
    // Comment lines of 64 KiB each: none is over the line bound, and nothing is an event.
    const line = Buffer.from(`:${'x'.repeat(64 * 1024 - 2)}\n`);
    const { port, pumped } = await pumping('text/event-stream', '', line);
    const fetch = counting();
    const r = await new MessagesAdapter({ fetch }).call(endpoint(port), request(30_000));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.failure.kind).toBe('invalid_response');
    expect(fetch.read).toBeGreaterThanOrEqual(64 * MiB);
    expect(fetch.read).toBeLessThanOrEqual(64 * MiB + SLACK);
    await closedSoon(pumped);
  }, 60_000);

  it('cuts a JSON reply to POST /v1/messages at 4 MiB', async () => {
    // JSON whitespace, line breaks included: only the JSON bound can cut it at 4 MiB.
    const { port, pumped } = await pumping(
      'application/json',
      '{"type":"message","content":[',
      Buffer.from(`${' '.repeat(1023)}\n`.repeat(1024)),
    );
    const fetch = counting();
    const r = await new MessagesAdapter({ fetch }).call(endpoint(port), request(5000));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.failure.kind).toBe('invalid_response');
    expect(fetch.read).toBeLessThanOrEqual(4 * MiB + SLACK);
    await closedSoon(pumped);
  }, 20_000);

  it('cuts a JSON model record at 4 MiB (a call that is not streamed)', async () => {
    const { port, pumped } = await pumping(
      'application/json',
      '{"type":"model","id":"claude-haiku-5-5","pad":"',
      Buffer.alloc(MiB, 'x'),
    );
    const fetch = counting();
    const r = await new MessagesAdapter({ fetch }).getModel(endpoint(port), {
      signal: new AbortController().signal,
      deadlineAt: Date.now() + 5000,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.failure.kind).toBe('invalid_response');
    expect(fetch.read).toBeLessThanOrEqual(4 * MiB + SLACK);
    await closedSoon(pumped);
  }, 20_000);

  it('reads a cut as a cut, whatever error the runtime wraps it in', () => {
    // A read cancelled under a pending one can reject with an AbortError that carries the cause.
    const cut = new BodyTooLong('an event-stream line is longer than 4194304 bytes');
    const wrapped = Object.assign(new Error('This operation was aborted', { cause: cut }), {
      name: 'AbortError',
    });
    expect(classifyError(wrapped)).toEqual({ kind: 'other', message: cut.message });
  });
});
