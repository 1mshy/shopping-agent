// Test helpers for web search: a fake clock, a scripted HTTP server bound to loopback, and a
// migrated SQLite database in a temporary file. No test here reaches anything but 127.0.0.1.
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Database, migrate, openDatabase } from '@agentic-dasher/db';

/** 2026-12-07T09:00:00.000Z */
export const T0 = Date.UTC(2026, 11, 7, 9, 0, 0);

/** Virtual time that moves only when the test moves it. */
export class FakeClock {
  #t: number;
  constructor(start = T0) {
    this.#t = start;
  }
  readonly now = (): number => this.#t;
  advance(ms: number): void {
    this.#t += ms;
  }
  set(at: number): void {
    this.#t = at;
  }
}

/** One request as the scripted server saw it. */
export interface SeenRequest {
  readonly method: string;
  readonly url: URL;
  readonly headers: IncomingMessage['headers'];
  readonly body: string;
}

/** What the script answers: a status, headers and a body, or `hang` to never answer. */
export type Reply =
  | {
      readonly status?: number;
      readonly headers?: Record<string, string>;
      readonly body?: string | object;
    }
  | 'hang';

export type Script = (request: SeenRequest) => Reply | Promise<Reply>;

export interface ScriptedServer {
  /** `http://127.0.0.1:<port>` */
  readonly origin: string;
  readonly seen: SeenRequest[];
  /** Replaces the script. */
  script(next: Script): void;
  close(): Promise<void>;
}

/** An HTTP server on 127.0.0.1 answering from `script`. */
export async function scriptedServer(initial: Script): Promise<ScriptedServer> {
  let script = initial;
  const seen: SeenRequest[] = [];
  const hanging = new Set<ServerResponse>();
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const request: SeenRequest = {
        method: req.method ?? '',
        url: new URL(req.url ?? '/', 'http://127.0.0.1'),
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      seen.push(request);
      void Promise.resolve(script(request)).then((reply) => {
        if (reply === 'hang') {
          hanging.add(res);
          res.on('close', () => hanging.delete(res));
          return;
        }
        const body =
          typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? null);
        res.writeHead(reply.status ?? 200, {
          'content-type': 'application/json',
          ...reply.headers,
        });
        res.end(body);
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    seen,
    script(next) {
      script = next;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const res of hanging) res.destroy();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export interface TempDatabase {
  open(): Database;
  dispose(): void;
}

/** A migrated database file; every handle `open` returns is closed by `dispose`. */
export function tempDatabase(): TempDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'search-store-'));
  const file = join(dir, 'app.db');
  const handles: Database[] = [];
  return {
    open() {
      const db = openDatabase(file);
      migrate(db);
      handles.push(db);
      return db;
    },
    dispose() {
      for (const db of handles) {
        try {
          db.close();
        } catch {
          // Already closed.
        }
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A SearXNG JSON answer, as searx/webutils.py get_json_response builds it. */
export function searxngBody(
  results: ReadonlyArray<{
    url: string;
    title?: string;
    content?: string;
    engine: string;
    engines?: string[];
  }>,
  unresponsive: ReadonlyArray<readonly [string, string]> = [],
): object {
  return {
    query: 'q',
    number_of_results: 0,
    results: results.map((r) => ({
      url: r.url,
      title: r.title ?? 'A title',
      content: r.content ?? 'A snippet',
      engine: r.engine,
      engines: r.engines ?? [r.engine],
      score: 1,
      category: 'general',
      positions: [1],
    })),
    answers: [],
    corrections: [],
    infoboxes: [],
    suggestions: [],
    unresponsive_engines: unresponsive,
  };
}
