// What is read of a channel's answer (S§5.11): its status and its headers, and of the body no more
// than the first 64 KiB. The rest is not waited for and not kept.
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { MAX_ANSWER_BYTES, postOnce } from '../../src/notify/adapters/http.ts';

const SECRET = 'tk_secret_8c1e3b5d7f9a0c2e';
let server: Server | undefined;
afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

async function answered(listener: RequestListener, timeoutMs = 10_000, secret = SECRET) {
  const s = createServer((req, res) => {
    req.resume();
    listener(req, res);
  });
  server = s;
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  return postOnce(
    {
      url: `http://127.0.0.1:${(s.address() as AddressInfo).port}/`,
      ...{ headers: {}, body: '{}', secrets: [secret] },
    },
    { signal: new AbortController().signal, timeoutMs, fetch: globalThis.fetch },
  );
}

/** Answers with a body that has no end, and tells how much of it was taken and when it was let go. */
function endless(status: number, headers: Record<string, string> = {}) {
  const seen = { bytes: 0, closed: Promise.resolve() };
  const listener: RequestListener = (_req, res) => {
    seen.closed = new Promise((resolve) => res.on('close', () => resolve()));
    res.writeHead(status, headers);
    const chunk = Buffer.alloc(16 * 1024, 'x');
    const push = () => {
      while (!res.destroyed) {
        seen.bytes += chunk.length;
        if (!res.write(chunk)) return void res.once('drain', push);
      }
    };
    push();
  };
  return { seen, listener };
}

it('an answer without an end is let go once the first part is read', async () => {
  for (const status of [200, 503]) {
    const { seen, listener } = endless(status, { 'retry-after': '120' });
    const outcome = await answered(listener);
    await seen.closed;
    if (status === 200) {
      expect(outcome).toEqual({ attempt: { kind: 'accepted' }, errorClass: null, detail: null });
    } else {
      expect(outcome.attempt).toEqual({ kind: 'http_status', status, retryAfter: '120' });
      expect(outcome.detail).toBe(`HTTP 503: ${'x'.repeat(190)}`);
    }
    // What the sockets of both sides hold comes on top of what is read.
    expect(seen.bytes).toBeLessThan(MAX_ANSWER_BYTES + 16 * 1024 * 1024);
    server?.close();
  }
});

it('an answer of ordinary size is read whole and its connection used again', async () => {
  let connections = 0;
  const reply: RequestListener = (_req, res) => {
    res.writeHead(400);
    res.end('{"error":"topic\u0000é is not valid"}');
  };
  const first = await answered(reply);
  expect(first.detail).toBe('HTTP 400: {"error":"topic é is not valid"}');
  const open = server as Server;
  open.on('connection', () => {
    connections += 1;
  });
  // The client takes a connection back a turn of the loop after the body's end.
  await new Promise((resolve) => setTimeout(resolve, 20));
  const { port } = open.address() as AddressInfo;
  const second = await postOnce(
    { url: `http://127.0.0.1:${port}/`, headers: {}, body: '{}', secrets: [null] },
    { signal: new AbortController().signal, timeoutMs: 10_000, fetch: globalThis.fetch },
  );
  expect(second).toEqual(first);
  expect(connections).toBe(0);
});

it('a character that stands across two pieces of the answer is read as one', async () => {
  const [a, b] = [Buffer.from('é').subarray(0, 1), Buffer.from('é').subarray(1)];
  const outcome = await answered((_req, res) => {
    res.writeHead(400);
    res.write(a);
    setTimeout(() => res.end(b), 50);
  });
  expect(outcome.detail).toBe('HTTP 400: é');
});

it('the status stands where the body breaks off or never ends in time', async () => {
  const cut = await answered((_req, res) => {
    res.writeHead(503, { 'content-length': '100', 'retry-after': '60' });
    res.write('half');
    setTimeout(() => res.destroy(), 50);
  });
  expect(cut.attempt).toEqual({ kind: 'http_status', status: 503, retryAfter: '60' });
  server?.close();
  const slow = await answered((_req, res) => {
    res.writeHead(200);
    res.write('…');
  }, 200);
  expect(slow.attempt).toEqual({ kind: 'accepted' });
});

it('the secret is left out of the detail wherever the answer repeats it', async () => {
  // Longer than what the detail keeps: it is taken out before the text is cut, not after.
  const long = 's'.repeat(1_000);
  for (const secret of [SECRET, long]) {
    for (const before of ['', 'token ', 'x'.repeat(150)]) {
      const outcome = await answered(
        (_req, res) => {
          res.writeHead(401);
          res.end(`${before}${secret} and ${secret}`);
        },
        10_000,
        secret,
      );
      expect(outcome.detail).toContain('[redacted]');
      expect(outcome.detail).not.toContain(secret.slice(0, 12));
      server?.close();
    }
  }
});

it('what is read of a long answer ends before a secret, wherever it would end inside one', async () => {
  // The line feeds before it become one space. The last is begun and ended by the same words, so its own end looks like a beginning of it.
  for (const secret of [SECRET, 's3cr€t-'.repeat(40), 'key-8c1e3b5d7f-key-']) {
    const bytes = Buffer.byteLength(secret);
    for (const inside of [1, 10, bytes - 1, bytes]) {
      const outcome = await answered(
        (_req, res) => {
          res.writeHead(401);
          res.end(`${'\n'.repeat(MAX_ANSWER_BYTES - inside)}${secret} and more`);
        },
        10_000,
        secret,
      );
      expect(outcome.detail).toBe(inside === bytes ? 'HTTP 401:  [redacted]' : 'HTTP 401:');
      server?.close();
    }
  }
});
