// The Messages transport's byte counter (PR 72, third review, C1). The counter of round 2 rescanned
// each chunk for every line break: a legitimate 128,000-token stream took 12 s of CPU and a 2xx
// stream of bare line feeds stalled the event loop for 102 s, past the call's deadline. It is now
// one forward pass, O(bytes). Here: the counter alone (its speed on 1 MiB floods and its exact
// bounds), and on a real loopback server, a 128,000-token stream against the same stream with the
// counter bypassed, and a newline flood ended by the deadline and by the caller's abort.
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { UNKNOWN_CAPABILITIES } from '@agentic-dasher/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bodyCount,
  bodyCounter,
  MAX_JSON_BODY_BYTES,
  MAX_STREAM_BODY_BYTES,
  MAX_STREAM_LINE_BYTES,
} from '../../src/anthropic/transport.ts';
import {
  EndpointKey,
  MessagesAdapter,
  type WireEndpoint,
  type WireRequest,
  type WireResult,
} from '../../src/index.ts';
import { attempted, type Timed, timed } from '../denied-time.ts';
import { cpuMs } from '../thread-cpu.ts';

const MiB = 1024 * 1024;
const STREAM = { total: MAX_STREAM_BODY_BYTES, line: MAX_STREAM_LINE_BYTES };

let server: Server | null = null;
afterEach(() => {
  vi.restoreAllMocks();
  server?.closeAllConnections();
  server?.close();
  server = null;
});

function serve(write: (res: ServerResponse) => void): Promise<number> {
  const s = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    write(res);
  });
  server = s;
  return new Promise((resolve) =>
    s.listen(0, '127.0.0.1', () => resolve((s.address() as AddressInfo).port)),
  );
}

/** Writes `buf` in pieces of the sizes `sizes` gives, as fast as the socket takes them. */
async function pump(res: ServerResponse, buf: Buffer, sizes: () => number) {
  let at = 0;
  while (at < buf.byteLength && !res.destroyed) {
    const n = Math.min(sizes(), buf.byteLength - at);
    const ok = res.write(buf.subarray(at, at + n));
    at += n;
    if (!ok) await new Promise((r) => res.once('drain', r));
  }
  if (!res.destroyed) res.end();
}

const endpoint = (port: number): WireEndpoint => ({
  baseUrl: `http://127.0.0.1:${port}/v1`,
  model: 'claude-haiku-5-5',
  key: new EndpointKey('sk-ant-test-0123456789abcdefghijklmnop'),
  capabilities: UNKNOWN_CAPABILITIES,
});

const request = (ms: number, signal = new AbortController().signal): WireRequest => ({
  system: [],
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
  tools: [],
  toolChoice: { type: 'auto' },
  output: null,
  effort: 'low',
  maxOutputTokens: 128_000,
  cachePrefix: false,
  signal,
  deadlineAt: Date.now() + ms,
});

const ev = (type: string, data: object, nl: string) =>
  `event: ${type}${nl}data: ${JSON.stringify({ type, ...data })}${nl}${nl}`;

/** A whole Messages stream: one `text_delta` event per piece, lines ended by `nl`. */
function stream(pieces: readonly string[], nl: string, pad: readonly string[] = []): Buffer {
  const parts = [
    ev(
      'message_start',
      {
        message: {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-haiku-5-5',
          content: [],
          stop_reason: null,
          usage: { input_tokens: 10, output_tokens: 1 },
        },
      },
      nl,
    ),
    ...pad,
    ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }, nl),
  ];
  for (const p of pieces) {
    parts.push(ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: p } }, nl));
  }
  parts.push(ev('content_block_stop', { index: 0 }, nl));
  parts.push(
    ev(
      'message_delta',
      { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: pieces.length } },
      nl,
    ),
  );
  parts.push(ev('message_stop', {}, nl));
  return Buffer.from(parts.join(''));
}

/** 128,000 one-token deltas, multi-byte characters among them. */
const PIECES = Array.from(
  { length: 128_000 },
  (_, i) => ['é', '😀', ' a', 'ü字', ' ', 'x'][i % 6] ?? '',
);

const textOf = (r: WireResult) =>
  r.ok ? r.reply.content.map((p) => (p.type === 'text' ? p.text : '')).join('') : null;

/** Pieces of 1 to 70,000 bytes, the same sequence every time, so characters split anywhere. */
function sizes(): () => number {
  let seed = 7;
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return (seed % 70_000) + 1;
  };
}

/** One call to a server of its own, which is closed after it. */
async function timedCall(
  port: Promise<number>,
  call: (at: WireEndpoint) => Promise<WireResult>,
): Promise<Timed<WireResult>> {
  const at = endpoint(await port);
  const made = await timed(() => call(at));
  server?.closeAllConnections();
  server?.close();
  return made;
}
const read = (body: Buffer) =>
  timedCall(
    serve((res) => void pump(res, body, sizes())),
    (at) => new MessagesAdapter().call(at, request(60_000)),
  );

describe('the byte counter, alone', () => {
  it('counts 1 MiB of bare LFs, of bare CRs and of CR LF pairs in under 100 ms each', () => {
    const floods: [string, Buffer][] = [
      ['LF', Buffer.alloc(MiB, 0x0a)],
      ['CR', Buffer.alloc(MiB, 0x0d)],
      ['CR LF', Buffer.from('\r\n'.repeat(MiB / 2))],
    ];
    for (const [name, flood] of floods) {
      const count = bodyCounter(STREAM);
      const ms = cpuMs(() => expect(count(new Uint8Array(flood))).toBeNull(), 1);
      expect(ms, name).toBeLessThan(100);
    }
  });

  it('passes a line of 4 MiB - 1 and of exactly 4 MiB, and cuts one of 4 MiB + 1', () => {
    for (const [extra, cut] of [
      [-1, false],
      [0, false],
      [1, true],
    ] as const) {
      const count = bodyCounter(STREAM);
      const line = Buffer.alloc(MAX_STREAM_LINE_BYTES + extra, 0x78);
      // The line in two chunks, then its end: the count runs across chunks.
      const first = count(new Uint8Array(line.subarray(0, 1000)));
      const rest = count(new Uint8Array(line.subarray(1000)));
      const end = count(new Uint8Array([0x0a]));
      expect([first, rest, end].some((p) => p !== null)).toBe(cut);
    }
  });

  it('ends a line at a lone CR, at a LF and at CR LF, and counts the next one from zero', () => {
    const half = Buffer.alloc(3 * MiB, 0x78);
    for (const brk of ['\r', '\n', '\r\n']) {
      const count = bodyCounter(STREAM);
      expect(count(new Uint8Array(Buffer.concat([half, Buffer.from(brk), half])))).toBeNull();
    }
    // Without a break the two halves are one line of 6 MiB.
    expect(bodyCounter(STREAM)(new Uint8Array(Buffer.concat([half, half])))).toMatch(/line/);
  });

  it('passes a body of exactly its bound in all, and cuts one byte more', () => {
    for (const [limits, size] of [
      [STREAM, MAX_STREAM_BODY_BYTES],
      [{ total: MAX_JSON_BODY_BYTES, line: null }, MAX_JSON_BODY_BYTES],
    ] as const) {
      const lines = Buffer.alloc(size, 0x0a);
      const count = bodyCounter(limits);
      expect(count(new Uint8Array(lines.subarray(0, size - 1)))).toBeNull();
      expect(count(new Uint8Array(lines.subarray(size - 1)))).toBeNull();
      expect(count(new Uint8Array([0x0a]))).toMatch(/longer than/);
    }
  });

  it('holds no line bound on a JSON body', () => {
    const count = bodyCounter({ total: MAX_JSON_BODY_BYTES, line: null });
    expect(count(new Uint8Array(Buffer.alloc(MAX_JSON_BODY_BYTES, 0x78)))).toBeNull();
  });
});

describe('the byte counter on a real socket', () => {
  for (const nl of ['\n', '\r\n', '\r']) {
    it(`reads a 128,000-token stream (lines ended by ${JSON.stringify(nl)}) byte for byte, in step with the stream without it`, async () => {
      const body = stream(PIECES, nl);
      const { without, counted } = await attempted(
        async () => {
          const bare = vi.spyOn(bodyCount, 'wrap').mockImplementation((response) => response);
          const without = await read(body);
          bare.mockRestore();
          const counted = await read(body);
          expect(textOf(without.value)).toBe(PIECES.join(''));
          expect(textOf(counted.value)).toBe(PIECES.join(''));
          return { without, counted };
        },
        ({ without, counted }, clock) =>
          counted[clock] >= 2000 || counted[clock] > 3 * Math.max(without[clock], 100),
      );
      expect(counted.wall).toBeLessThan(2000);
      expect(counted.wall).toBeLessThanOrEqual(3 * Math.max(without.wall, 100));
    }, 180_000);
  }

  it('passes an event-stream line of exactly 4 MiB and cuts one of 4 MiB + 1', async () => {
    for (const [extra, ok] of [
      [0, true],
      [1, false],
    ] as const) {
      const head = 'data: {"type":"ping","p":"';
      const tail = '"}';
      const n = MAX_STREAM_LINE_BYTES + extra - head.length - tail.length;
      const line = `event: ping\n${head}${'x'.repeat(n)}${tail}\n\n`;
      const { value: r } = await read(stream(['hi'], '\n', [line]));
      expect(r.ok).toBe(ok);
      if (!r.ok) expect(r.failure.kind).toBe('invalid_response');
    }
  }, 60_000);

  /** A newline flood that never ends: 1 MiB of LFs every 50 ms, under the 64 MiB bound for 3 s. */
  const flood = () =>
    serve((res) => {
      const lfs = Buffer.alloc(MiB, 0x0a);
      const t = setInterval(() => (res.destroyed ? clearInterval(t) : res.write(lfs)), 50);
      res.on('close', () => clearInterval(t));
    });

  it('ends a newline flood at the deadline', async () => {
    const made = await attempted(
      async () => {
        const call = await timedCall(flood(), (at) =>
          new MessagesAdapter().call(at, request(1500)),
        );
        expect(call.value.ok ? null : call.value.failure.kind).toBe('timeout');
        return call;
      },
      (call, clock) => call[clock] >= 2500,
    );
    expect(made.wall).toBeLessThan(2500);
  }, 60_000);

  it("ends a newline flood at the caller's abort", async () => {
    const made = await attempted(
      async () => {
        const call = await timedCall(flood(), (at) => {
          const cancel = new AbortController();
          setTimeout(() => cancel.abort(), 500);
          return new MessagesAdapter().call(at, request(30_000, cancel.signal));
        });
        expect(call.value.ok ? null : call.value.failure.kind).toBe('aborted');
        return call;
      },
      (call, clock) => call[clock] >= 1500,
    );
    expect(made.wall).toBeLessThan(1500);
  }, 60_000);
});
