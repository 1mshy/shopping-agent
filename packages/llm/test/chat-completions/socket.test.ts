// The adapter with its default transport, Node's global fetch, against a scripted server on
// 127.0.0.1: what an injected fetch cannot show (a real socket, real redirects, a real abort).
// Every response here is synthetic.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { ChatCompletionsAdapter } from '../../src/chat-completions/index.ts';
import { textOf } from '../../src/index.ts';
import { chunk, DONE, endpoint, KEY_TEXT, request, textStream } from './scripted.ts';

interface Seen {
  readonly path: string;
  readonly authorization: string | undefined;
}

const servers: { close(): void }[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    seen.push({ path: req.url ?? '', authorization: req.headers.authorization });
    req.resume();
    req.on('end', () => handler(req, res));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push({
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { seen, baseUrl: `${origin}/v1` };
}

describe('with the global fetch', () => {
  it('reads a streamed reply written in pieces', async () => {
    const { seen, baseUrl } = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const pieces = textStream('Hello from a socket.');
      const write = (): void => {
        const piece = pieces.shift();
        if (piece === undefined) {
          res.end();
          return;
        }
        res.write(piece);
        setTimeout(write, 5);
      };
      write();
    });
    const result = await new ChatCompletionsAdapter().call(endpoint({}, { baseUrl }), request());
    if (!result.ok) throw new Error(JSON.stringify(result.failure));
    expect(textOf(result.reply.content)).toBe('Hello from a socket.');
    expect(seen).toEqual([{ path: '/v1/chat/completions', authorization: `Bearer ${KEY_TEXT}` }]);
  });

  it('does not follow a redirect, so the key is sent to the configured origin once', async () => {
    const { seen, baseUrl } = await serve((req, res) => {
      if (req.url === '/v1/chat/completions') {
        res.writeHead(308, { location: '/elsewhere/chat/completions' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(textStream('followed').join(''));
    });
    const result = await new ChatCompletionsAdapter().call(endpoint({}, { baseUrl }), request());
    expect(result).toMatchObject({ ok: false, failure: { kind: 'not_found', status: 308 } });
    expect(seen.map((s) => s.path)).toEqual(['/v1/chat/completions']);
  });

  it('ends a stalled stream at the deadline with the usage seen so far', async () => {
    const { baseUrl } = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        chunk({ content: 'Hel' }, null, { usage: { prompt_tokens: 7, completion_tokens: 1 } }),
      );
    });
    const started = Date.now();
    const result = await new ChatCompletionsAdapter().call(
      endpoint({}, { baseUrl }),
      request({ deadlineAt: Date.now() + 150 }),
    );
    expect(result).toMatchObject({
      ok: false,
      failure: {
        kind: 'timeout',
        usage: { 'gen_ai.usage.input_tokens': 7, 'gen_ai.usage.output_tokens': 1 },
      },
    });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("ends at the caller's AbortSignal mid-stream", async () => {
    const { baseUrl } = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(chunk({ content: 'Hel' }));
      setTimeout(() => res.end(chunk({}, 'stop') + DONE), 5000).unref();
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const result = await new ChatCompletionsAdapter().call(
      endpoint({}, { baseUrl }),
      request({ signal: controller.signal }),
    );
    expect(result).toMatchObject({ ok: false, failure: { kind: 'aborted' } });
  });

  it('types a refused connection as a network failure', async () => {
    const { baseUrl } = await serve(() => {});
    for (const s of servers.splice(0)) s.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const result = await new ChatCompletionsAdapter().call(endpoint({}, { baseUrl }), request());
    expect(result).toMatchObject({ ok: false, failure: { kind: 'network', status: null } });
  });
});
