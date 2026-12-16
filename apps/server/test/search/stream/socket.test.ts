// P2-6b, fix round 1: a client that stops reading, on real HTTP sockets. The stall rule must end the
// connection itself, its queue dropped, so the socket does not outlive the stream's slot (S§5.6).
import { type ClientRequest, get, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DEFAULT_PROFILE_ID, schema } from '@agentic-dasher/db';
import { serve } from '@hono/node-server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSearchRoutes } from '../../../src/search/routes.ts';
import type { SearchService } from '../../../src/search/types.ts';
import { T0, World } from '../harness.ts';
import { Log } from './log.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function connections(server: Server): Promise<number> {
  return new Promise((resolve, reject) =>
    server.getConnections((error, n) => (error ? reject(error) : resolve(n))),
  );
}

describe('a client that takes nothing, on real sockets', () => {
  let w: World;
  let server: Server | null = null;
  const clients: ClientRequest[] = [];
  afterEach(async () => {
    for (const c of clients) c.destroy();
    clients.length = 0;
    if (server !== null) {
      server.closeAllConnections();
      await new Promise((r) => server?.close(r));
      server = null;
    }
    vi.restoreAllMocks();
    w.dispose();
  });

  it('is disconnected by the stall rule: no server connection outlives its stream', async () => {
    // The stall ends the response with an error, which the adapter logs.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    w = new World();
    const base = w.build();
    let subscribed = 0;
    const svc: SearchService = {
      ...base,
      subscribe(id, listener) {
        const s = base.subscribe(id, listener);
        subscribed += 1;
        let gone = false;
        return {
          live: s.live,
          unsubscribe() {
            if (!gone) subscribed -= 1;
            gone = true;
            s.unsubscribe();
          },
        };
      },
    };
    // About 32 MB of rows, several times what the sockets' buffers hold (Linux grows a loopback
    // socket's send and receive buffers to about 6 MB each), so the client's queue fills.
    const log = new Log(w);
    const pad = 'x'.repeat(32_000);
    w.exec('BEGIN');
    for (let seq = 1; seq <= 1_000; seq++) {
      w.db.orm
        .insert(schema.searchEvent)
        .values({
          searchRunId: log.id,
          profileId: DEFAULT_PROFILE_ID,
          seq,
          event: 'block',
          payload: { block: { type: 'pad', pad } },
          createdAt: T0,
        })
        .run();
    }
    w.exec('COMMIT');
    const app = createSearchRoutes({
      db: w.db,
      search: svc,
      // The rows are stamped T0, and nobody holds the run: a wall clock at T0, so the open does not
      // answer 204 for a run nobody has written for 80 s (P2-F5 item 2).
      now: () => Date.parse(T0),
      limits: { stallMs: 300, heartbeatMs: 100 },
    });
    const s = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }) as Server;
    server = s;
    await new Promise<void>((r) => (s.listening ? r() : s.once('listening', () => r())));
    const { port } = s.address() as AddressInfo;
    const statuses = await Promise.all(
      Array.from(
        { length: 5 },
        () =>
          new Promise<number>((resolve, reject) => {
            let answered = false;
            const req = get(
              { host: '127.0.0.1', port, path: `/search/${log.id}/events`, agent: false },
              (res: IncomingMessage) => {
                answered = true;
                // The client reads nothing more.
                res.pause();
                res.on('error', () => {});
                resolve(res.statusCode ?? 0);
              },
            );
            // Once answered, an error is the server ending the connection: what is tested.
            req.on('error', (e) => {
              if (!answered) reject(e);
            });
            clients.push(req);
          }),
      ),
    );
    expect(statuses).toEqual([200, 200, 200, 200, 200]);
    expect(await connections(s)).toBe(5);
    let open = 5;
    for (let i = 0; i < 60 && open > 0; i++) {
      await sleep(50);
      open = await connections(s);
    }
    expect(open).toBe(0);
    expect(subscribed).toBe(0);
  }, 20_000);
});
