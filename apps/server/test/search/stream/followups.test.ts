// P2-F5, the follow-ups of PR 76's stream (S§5.6 "Progress stream"): a run nobody holds and nobody
// has written for `idleMs` answers 204 at open (item 2); a closed stream's undrained connection is
// destroyed after `stallMs` (item 3, real sockets); the stream's waits read a monotonic clock, not
// the wall clock (item 4); a slow client that does read is never dropped (item 5).
import {
  type ClientRequest,
  get,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { DEFAULT_PROFILE_ID, schema } from '@agentic-dasher/db';
import { serve } from '@hono/node-server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSearchRoutes } from '../../../src/search/routes.ts';
import { STREAM_LIMITS, type StreamLimits } from '../../../src/search/stream/stream.ts';
import type { SearchService } from '../../../src/search/types.ts';
import { hits, SEC, T0, World } from '../harness.ts';
import { Log, received, table } from './log.ts';
import { readAll, SseReader } from './sse.ts';

const MIN = 60 * SEC;
const ENGINE = 'searxng:duckduckgo';
const page = (host: string) => `https://${host}.example.ca/products/widget-pro`;
type Limits = Partial<StreamLimits> & { readonly streamsPerProfile?: number };

/** The service with its subscriptions counted. */
function counted(base: SearchService): { svc: SearchService; open: () => number } {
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
  return { svc, open: () => subscribed };
}

/** The routes on the world's fake time; `now` (the wall clock) may be stepped apart from it. */
function routes(w: World, svc: SearchService, limits: Limits = {}, now = w.clock.now) {
  return createSearchRoutes({
    db: w.db,
    search: svc,
    timers: w.timers,
    now,
    monotonic: w.clock.now,
    limits,
  });
}

async function connect(app: ReturnType<typeof createSearchRoutes>, id: number, after?: number) {
  const headers: Record<string, string> =
    after === undefined ? {} : { 'last-event-id': String(after) };
  const res = await app.request(`/search/${id}/events`, { headers });
  return { res, reader: new SseReader(res.status === 200 ? res.body : new Response('').body) };
}

// ---------------------------------------------------------------------------------------------
// Item 2: a run nobody holds, with no `end`, whose newest row (or creation) is older than idleMs.

describe('item 2: a run nobody holds and nobody has written for idleMs', () => {
  let w: World;
  afterEach(() => w.dispose());

  it('answers 204 on every open, whatever the cursor, and takes no slot', async () => {
    w = new World();
    const { svc, open } = counted(w.build());
    // Left `running` by a process that died; its last row 10 minutes old.
    const log = new Log(w);
    log.blocks(2);
    await w.advance(10 * MIN);
    const app = routes(w, svc, { streamsPerProfile: 1 });
    for (const after of [undefined, 0, 1, 2, 9]) {
      const { res } = await connect(app, log.id, after);
      expect(res.status).toBe(204);
      expect(await res.text()).toBe('');
    }
    const head = await app.request(`/search/${log.id}/events`, { method: 'HEAD' });
    expect(head.status).toBe(204);
    expect(open()).toBe(0);
    // No slot was taken: the one slot still opens a stream on a run written now.
    const fresh = new Log(w);
    fresh.blocks(1);
    expect((await connect(app, fresh.id)).res.status).toBe(200);
  });

  it('answers 204 on a run with no row whose creation is idleMs old, and 200 just before', async () => {
    w = new World();
    const svc = w.build();
    const log = new Log(w);
    await w.advance(STREAM_LIMITS.idleMs - 1);
    const before = await connect(routes(w, svc), log.id);
    expect(before.res.status).toBe(200);
    await before.reader.cancel();
    await w.advance(1);
    expect((await connect(routes(w, svc), log.id)).res.status).toBe(204);
  });

  it('streams as today when its newest row was written 5 s ago', async () => {
    w = new World();
    const svc = w.build();
    const log = new Log(w);
    log.blocks(2);
    await w.advance(10 * MIN);
    log.blocks(1, 2);
    await w.advance(5 * SEC);
    const { res, reader } = await connect(routes(w, svc), log.id);
    expect(res.status).toBe(200);
    for (let i = 0; i < 6; i++) await reader.next(5);
    expect(received(reader)).toEqual(table(w, log.id));
    expect(reader.done).toBe(false);
  });

  it('streams a run queued in this process with no row for 5 minutes', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('a')) } });
    w.reads.set(page('a'), [{ hang: true, fail: 'no_price' }]);
    const svc = w.build({ limits: { maxSearches: 1, deadlineMs: 10 * MIN } });
    if (!svc.start({ input: 'Widget Pro', origin: 'user' }).ok) throw new Error('not started');
    const second = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!second.ok) throw new Error('not started');
    expect(second.status).toBe('queued');
    await w.advance(5 * MIN);
    expect(w.events(second.searchRunId)).toEqual([]);
    const { res, reader } = await connect(routes(w, svc), second.searchRunId);
    expect(res.status).toBe(200);
    await reader.next(5);
    expect(reader.done).toBe(false);
  });

  it('answers 204 to the reconnect after the idle close, so a browser stops', async () => {
    w = new World();
    const svc = w.build();
    const log = new Log(w);
    log.blocks(1);
    const app = routes(w, svc);
    const { reader } = await connect(app, log.id);
    // A heartbeat at a time: `readAll` waits 30 ms of real time before each step, and a second at a
    // time the idle close is some hundred steps away. Every timer still fires when it comes due.
    const stepMs = STREAM_LIMITS.heartbeatMs;
    const from = w.clock.now();
    await readAll(reader, (ms) => w.advance(ms), { rounds: 100, stepMs });
    expect(reader.comments().at(-1)).toMatch(/not running/);
    // And the close came when due: every heartbeat starts `rounds` again, so that is no bound.
    expect(w.clock.now() - from).toBeLessThanOrEqual(STREAM_LIMITS.idleMs + stepMs);
    expect((await connect(app, log.id, 1)).res.status).toBe(204);
  });

  it('compares the stored stamps with the wall clock: a wall clock an hour behind streams', async () => {
    w = new World();
    const svc = w.build();
    const log = new Log(w);
    log.blocks(1);
    await w.advance(10 * MIN);
    const app = routes(w, svc, {}, () => w.clock.now() - 60 * MIN);
    expect((await connect(app, log.id)).res.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------------------------
// Item 4: the stream's own waits read the monotonic clock, never the wall clock.

describe('item 4: the stream’s waits read a monotonic clock', () => {
  let w: World;
  afterEach(() => w.dispose());

  it('closes a dead run’s stream after idleMs although the wall clock stepped back an hour', async () => {
    w = new World();
    const svc = w.build();
    const log = new Log(w);
    log.blocks(1);
    let step = 0;
    const app = routes(w, svc, {}, () => w.clock.now() + step);
    const { res, reader } = await connect(app, log.id);
    expect(res.status).toBe(200);
    await reader.next(5);
    step = -60 * MIN;
    await w.advance(STREAM_LIMITS.idleMs + SEC);
    await readAll(reader, (ms) => w.advance(ms), { rounds: 5 });
    expect(reader.comments().at(-1)).toMatch(/not running/);
  });

  it('keeps a client that takes nothing for one heartbeat when the wall clock steps forward', async () => {
    w = new World();
    const svc = w.build();
    const log = new Log(w);
    log.blocks(300);
    let step = 0;
    const limits = { paceBytes: 4_096, pageRows: 20 };
    const app = routes(w, svc, limits, () => w.clock.now() + step);
    const { reader } = await connect(app, log.id);
    for (let i = 0; i < 3; i++) await reader.next(5);
    // The queue is full at a heartbeat, then the wall clock jumps an hour, then a second heartbeat
    // finds it full again: 15 s of the monotonic clock, nothing near the stall bound.
    await w.advance(STREAM_LIMITS.heartbeatMs);
    step = 60 * MIN;
    await w.advance(STREAM_LIMITS.heartbeatMs);
    log.end();
    await readAll(reader, (ms) => w.advance(ms), { stepMs: 250 });
    expect(received(reader)).toEqual(table(w, log.id));
  });
});

// ---------------------------------------------------------------------------------------------
// Item 5: a slow client that does read is not dropped.

describe('item 5: a slow client that reads between heartbeats', () => {
  let w: World;
  afterEach(() => w.dispose());

  it('is never dropped, though its queue is full at every heartbeat past the stall bound', async () => {
    w = new World();
    const log = new Log(w);
    log.blocks(600);
    const limits = { paceBytes: 4_096, pageRows: 20 };
    const reader = log.open(0, limits);
    for (let i = 0; i < 3; i++) await reader.next(5);
    // Six heartbeats (90 s, past the 60 s stall bound), the queue full at each; between them the
    // client takes more than a page, so the stream reads again.
    for (let beat = 0; beat < 6; beat++) {
      await w.advance(STREAM_LIMITS.heartbeatMs);
      for (let i = 0; i < 25; i++) {
        const got = await reader.next(5);
        expect(got).not.toBe('eof');
      }
    }
    expect(6 * STREAM_LIMITS.heartbeatMs).toBeGreaterThan(STREAM_LIMITS.stallMs);
    log.end();
    await readAll(reader, (ms) => w.advance(ms), { stepMs: 250 });
    expect(received(reader)).toEqual(table(w, log.id));
  });
});

// ---------------------------------------------------------------------------------------------
// Item 3: a stream that has closed while its client is not reading; real sockets.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function connections(server: Server): Promise<number> {
  return new Promise((resolve, reject) =>
    server.getConnections((error, n) => (error ? reject(error) : resolve(n))),
  );
}

describe('item 3: a closed stream whose client stops reading, on real sockets', () => {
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

  async function listen(app: ReturnType<typeof createSearchRoutes>): Promise<number> {
    const s = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }) as Server;
    server = s;
    await new Promise<void>((r) => (s.listening ? r() : s.once('listening', () => r())));
    return (s.address() as AddressInfo).port;
  }

  /** A client that takes the head of the response and then reads nothing. */
  function paused(port: number, path: string): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      let answered = false;
      const req = get({ host: '127.0.0.1', port, path, agent: false }, (res: IncomingMessage) => {
        answered = true;
        res.pause();
        res.on('error', () => {});
        resolve(res.statusCode ?? 0);
      });
      req.on('error', (e) => {
        if (!answered) reject(e);
      });
      clients.push(req);
    });
  }

  async function settle(s: Server): Promise<number> {
    let open = await connections(s);
    for (let i = 0; i < 60 && open > 0; i++) {
      await sleep(50);
      open = await connections(s);
    }
    return open;
  }

  /**
   * About `megabytes` MB of rows (1,024 rows), then (when `ended`) the run's `end`, written by no
   * service. A paused client must not be able to take the whole response into the sockets' buffers:
   * Linux grows a loopback socket's send and receive buffers to about 6 MB each, so the tests of a
   * paused client use 32 MB, several times what both can hold.
   */
  function bigLog(ended: boolean, megabytes: number): Log {
    const log = new Log(w);
    const pad = 'x'.repeat(megabytes * 1_024);
    w.exec('BEGIN');
    for (let seq = 1; seq <= 1_024; seq++) {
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
    if (ended) log.end();
    return log;
  }

  for (const how of ['ends with its `end`', 'is stopped'] as const) {
    it(`destroys the connection stallMs after the stream ${how}`, async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      w = new World();
      const { svc, open } = counted(w.build());
      const log = bigLog(how === 'ends with its `end`', 32);
      const stallMs = 1_000;
      const app = createSearchRoutes({
        db: w.db,
        search: svc,
        // The rows are stamped T0: a wall clock at T0, so the open does not take the run as dead.
        now: () => Date.parse(T0),
        // No heartbeat while the test runs: only the closed stream's own bound can act. Ended, the
        // whole log fits the pace, so the stream reads to its `end` and closes with it queued.
        limits: {
          stallMs,
          heartbeatMs: 10 * MIN,
          ...(how === 'is stopped' ? {} : { paceBytes: 64 * 1024 * 1024 }),
        },
      });
      const port = await listen(app);
      const s = server as unknown as Server;
      const responses: ServerResponse[] = [];
      s.on('request', (_req, res: ServerResponse) => responses.push(res));
      const setUp =
        'set-up: the response finished while the client was paused (the sockets took it all); the test, not the code, failed';
      expect(await paused(port, `/search/${log.id}/events`)).toBe(200);
      expect(await connections(s), setUp).toBe(1);
      if (how === 'is stopped') {
        await sleep(100);
        await svc.stop();
      }
      // The stream has closed (its subscription released)...
      for (let i = 0; i < 200 && open() > 0; i++) await sleep(10);
      expect(open(), 'set-up: the stream did not close; the test, not the code, failed').toBe(0);
      // ...and half the bound later, the precondition of what is tested holds: the server still
      // holds the connection and the response has not finished, as the paused client cannot take
      // 32 MB. (A client that read would have taken it all by now.)
      await sleep(stallMs / 2);
      expect(responses.length, setUp).toBe(1);
      expect(responses[0]?.writableFinished, setUp).toBe(false);
      expect(await connections(s), setUp).toBe(1);
      expect(await settle(s)).toBe(0);
      // Closed normally, not dropped by the stall rule (which ends the body in an error).
      expect(errors.mock.calls.flat().map(String).join('\n')).not.toMatch(/StreamStalled/);
    }, 20_000);
  }

  it('leaves a client that reads to the end alone', async () => {
    w = new World();
    const svc = w.build();
    const log = bigLog(true, 2);
    const app = createSearchRoutes({
      db: w.db,
      search: svc,
      limits: { stallMs: 5_000, heartbeatMs: 10 * MIN },
    });
    const port = await listen(app);
    const bytes = await new Promise<number>((resolve, reject) => {
      const req = get(
        { host: '127.0.0.1', port, path: `/search/${log.id}/events`, agent: false },
        (res) => {
          let n = 0;
          res.on('data', (chunk: Buffer) => {
            n += chunk.length;
          });
          res.on('end', () => resolve(n));
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      clients.push(req);
    });
    expect(bytes).toBeGreaterThan(2 * 1_024 * 1_024);
  }, 20_000);
});
