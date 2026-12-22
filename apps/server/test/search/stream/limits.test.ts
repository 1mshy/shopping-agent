// P2-6b, fix round 1: what a stream costs and when it ends (S§5.6 "Progress stream"). A HEAD takes
// no stream; a cursor at or past the stored `end` is a 204; a stream on a run this process does not
// hold closes after 80 s with no new row; the 1 s poll, the heartbeat into an empty queue only, and
// the stop path's pace. Fake time throughout; the real SearchService, EventLog and SQLite file.
import { afterEach, describe, expect, it } from 'vitest';
import { createSearchRoutes } from '../../../src/search/routes.ts';
import { STREAM_LIMITS, type StreamLimits } from '../../../src/search/stream/stream.ts';
import { SEARCH_DEADLINE_MS, type SearchService } from '../../../src/search/types.ts';
import { hits, SEC, World } from '../harness.ts';
import { Log, received, table } from './log.ts';
import { readAll, SseReader } from './sse.ts';

const ENGINE = 'searxng:duckduckgo';
const page = (host: string) => `https://${host}.example.ca/products/widget-pro`;
const MIN = 60 * SEC;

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

function routes(w: World, svc: SearchService, limits: Limits = {}) {
  return createSearchRoutes({
    db: w.db,
    search: svc,
    timers: w.timers,
    now: w.clock.now,
    monotonic: w.clock.now,
    limits,
  });
}

async function connect(
  app: ReturnType<typeof createSearchRoutes>,
  id: number,
  headers: Record<string, string> = {},
) {
  const res = await app.request(`/search/${id}/events`, { headers });
  return { res, reader: new SseReader(res.status === 200 ? res.body : new Response('').body) };
}

/** A run whose log holds `blocks` blocks then its `end` (seq `blocks + 1`), written by no service. */
function endedLog(w: World, blocks: number): Log {
  const log = new Log(w);
  log.blocks(blocks);
  log.end();
  return log;
}

/** A run that runs (its one read never answers) for as long as `deadlineMs`. */
function runningRun(w: World, extra: Parameters<World['build']>[0] = {}) {
  w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('a')) } });
  w.reads.set(page('a'), [{ hang: true, fail: 'no_price' }]);
  const svc = w.build(extra);
  const started = svc.start({ input: 'Widget Pro', origin: 'user' });
  if (!started.ok) throw new Error('not started');
  return { svc, id: started.searchRunId };
}

describe('a HEAD request on the stream route', () => {
  let w: World;
  afterEach(() => w.dispose());

  it('answers as the GET would, and opens no stream and takes no slot', async () => {
    w = new World();
    const { svc: base, id } = runningRun(w);
    const { svc, open } = counted(base);
    const app = routes(w, svc, { streamsPerProfile: 2 });
    for (let i = 0; i < 2; i++) {
      const head = await app.request(`/search/${id}/events`, { method: 'HEAD' });
      expect(head.status).toBe(200);
      expect(head.headers.get('content-type')).toMatch(/^text\/event-stream/);
      expect(head.headers.get('cache-control')).toMatch(/no-cache/);
      expect(await head.text()).toBe('');
    }
    expect(open()).toBe(0);
    const { res } = await connect(app, id);
    expect(res.status).toBe(200);
    expect(open()).toBe(1);
    // The same validation and status as the GET.
    expect((await app.request(`/search/${id + 100}/events`, { method: 'HEAD' })).status).toBe(404);
    const bad = await app.request(`/search/${id}/events`, {
      method: 'HEAD',
      headers: { 'Last-Event-ID': 'x' },
    });
    expect(bad.status).toBe(400);
    await connect(app, id);
    expect(open()).toBe(2);
    expect((await app.request(`/search/${id}/events`, { method: 'HEAD' })).status).toBe(429);
    expect(open()).toBe(2);
  });

  it('gives the slot back when opening the stream throws', async () => {
    w = new World();
    const { svc: base, id } = runningRun(w);
    let fail = true;
    const svc: SearchService = {
      ...base,
      subscribe(searchRunId, listener) {
        if (fail) {
          fail = false;
          throw new Error('subscribe failed');
        }
        return base.subscribe(searchRunId, listener);
      },
    };
    const app = routes(w, svc, { streamsPerProfile: 1 });
    const broken = await app.request(`/search/${id}/events`);
    expect(broken.status).toBe(500);
    const { res } = await connect(app, id);
    expect(res.status).toBe(200);
  });
});

describe('a cursor at or past the stored end', () => {
  let w: World;
  afterEach(() => w.dispose());

  it('is answered 204 with no body and no slot; one before it gets exactly the end', async () => {
    w = new World();
    const svc = w.build();
    const log = endedLog(w, 52);
    expect(w.events(log.id).at(-1)).toMatchObject({ event: 'end', seq: 53 });
    const { svc: watched, open } = counted(svc);
    const app = routes(w, watched, { streamsPerProfile: 1 });
    for (const cursor of ['53', '60']) {
      const res = await app.request(`/search/${log.id}/events`, {
        headers: { 'Last-Event-ID': cursor },
      });
      expect(res.status, cursor).toBe(204);
      expect(await res.text()).toBe('');
      const query = await app.request(`/search/${log.id}/events?after=${cursor}`);
      expect(query.status, `?after=${cursor}`).toBe(204);
      const head = await app.request(`/search/${log.id}/events`, {
        method: 'HEAD',
        headers: { 'Last-Event-ID': cursor },
      });
      expect(head.status, `HEAD ${cursor}`).toBe(204);
    }
    expect(open()).toBe(0);
    // No slot was taken: the one stream of the profile's allowance opens.
    const before = await connect(app, log.id, { 'Last-Event-ID': '52' });
    expect(before.res.status).toBe(200);
    await readAll(before.reader, (ms) => w.advance(ms));
    expect(received(before.reader)).toEqual(table(w, log.id).slice(52));
    expect(received(before.reader).map((m) => m.event)).toEqual(['end']);
    const all = await connect(app, log.id, { 'Last-Event-ID': '0' });
    expect(all.res.status).toBe(200);
    await readAll(all.reader, (ms) => w.advance(ms));
    expect(received(all.reader)).toEqual(table(w, log.id));
  });

  it('is not a 204 on a run still running: the stream answers 200 and waits', async () => {
    w = new World();
    const { svc, id } = runningRun(w);
    await w.advance(SEC);
    const last = w.events(id).at(-1)?.seq ?? 0;
    const { res, reader } = await connect(routes(w, svc), id, {
      'Last-Event-ID': String(last + 10),
    });
    expect(res.status).toBe(200);
    for (let i = 0; i < 3; i++) await reader.next();
    expect(reader.done).toBe(false);
    expect(reader.messages()).toEqual([]);
  });
});

describe('a stream on a run this process does not hold', () => {
  let w: World;
  afterEach(() => w.dispose());

  it('closes with a comment 80 s after its last new row, releasing its timers, subscription and slot', async () => {
    w = new World();
    expect(STREAM_LIMITS.idleMs).toBe(2 * SEARCH_DEADLINE_MS);
    expect(STREAM_LIMITS.idleMs).toBe(80 * SEC);
    const { svc, open } = counted(w.build());
    const timers = w.timers.size;
    // Left `running` by a process that died: no live process writes it, and it has no `end`.
    const log = new Log(w);
    log.blocks(2);
    const app = routes(w, svc, { streamsPerProfile: 1 });
    const { res, reader } = await connect(app, log.id);
    expect(res.status).toBe(200);
    await w.advance(79 * SEC);
    for (let i = 0; i < 12; i++) await reader.next(5);
    expect(received(reader)).toEqual(table(w, log.id));
    expect(reader.done).toBe(false);
    expect((await app.request(`/search/${log.id}/events`)).status).toBe(429);
    await w.advance(SEC);
    await readAll(reader, (ms) => w.advance(ms), { rounds: 3 });
    expect(reader.done).toBe(true);
    expect(received(reader)).toEqual(table(w, log.id));
    const said = reader.comments().at(-1) ?? '';
    expect(said).toMatch(/not running/);
    expect(said).toContain('GET /api/search/:id');
    expect(open()).toBe(0);
    expect(w.timers.size).toBe(timers);
    // The slot is free again, and the run's newest row is now 80 s old: the reconnect is a 204, so
    // a browser stops (P2-F5 item 2; it was a 200 that streamed for another 80 s).
    expect((await connect(app, log.id)).res.status).toBe(204);
  });

  it('counts the 80 s from the last row it sent, not from when it opened', async () => {
    w = new World();
    const svc = w.build();
    const log = new Log(w);
    const { reader } = await connect(routes(w, svc), log.id);
    await w.advance(60 * SEC);
    log.blocks(1);
    // Within the next second's poll the row is sent; 80 s from then the stream is still open at 79.
    await w.advance(SEC);
    await w.advance(78 * SEC);
    for (let i = 0; i < 12; i++) await reader.next(5);
    expect(reader.messages().map((m) => m.id)).toEqual([1]);
    expect(reader.done).toBe(false);
    await readAll(reader, (ms) => w.advance(ms), { rounds: 5 });
    expect(reader.comments().at(-1)).toMatch(/not running/);
    expect(received(reader)).toEqual(table(w, log.id));
  });

  it('never closes a stream on a run queued in this process, however long it waits', async () => {
    w = new World();
    // The run ahead runs for 10 minutes, so the second waits `queued` the whole time.
    const { svc: base } = runningRun(w, { limits: { maxSearches: 1, deadlineMs: 10 * MIN } });
    const second = base.start({ input: 'Widget Pro', origin: 'user' });
    if (!second.ok) throw new Error('not started');
    expect(second.status).toBe('queued');
    const { svc, open } = counted(base);
    const { reader } = await connect(routes(w, svc), second.searchRunId);
    for (let m = 0; m < 5; m++) {
      await w.advance(MIN);
      for (let i = 0; i < 5; i++) await reader.next(5);
    }
    expect(w.run(second.searchRunId)?.status).toBe('queued');
    expect(reader.done).toBe(false);
    expect(reader.comments().some((c) => /not running/.test(c))).toBe(false);
    expect(open()).toBe(1);
  });

  it('follows a run another process writes by the 1 s poll alone', async () => {
    w = new World();
    const svc = w.build();
    const log = new Log(w);
    log.blocks(1);
    // No heartbeat within the test: only the poll can bring a row the subscription never hears of.
    const { reader } = await connect(routes(w, svc, { heartbeatMs: 30 * MIN }), log.id);
    for (let i = 0; i < 3; i++) await reader.next();
    expect(reader.messages().map((m) => m.id)).toEqual([1]);
    log.blocks(1, 1);
    await w.advance(STREAM_LIMITS.pollMs - 1);
    for (let i = 0; i < 3; i++) await reader.next();
    expect(reader.messages().map((m) => m.id)).toEqual([1]);
    await w.advance(1);
    for (let i = 0; i < 3; i++) await reader.next();
    expect(reader.messages().map((m) => m.id)).toEqual([1, 2]);
  });
});

describe('the heartbeat and the stop path, against the pace', () => {
  let w: World;
  afterEach(() => w.dispose());

  it('sends no keep-alive into a queue the client has not taken', async () => {
    w = new World();
    const log = new Log(w);
    log.blocks(3);
    const reader = log.open();
    // The client takes nothing for two heartbeats: the three messages wait in the queue.
    await w.advance(2 * STREAM_LIMITS.heartbeatMs + SEC);
    for (let i = 0; i < 6; i++) await reader.next();
    expect(reader.messages().map((m) => m.id)).toEqual([1, 2, 3]);
    expect(reader.comments()).toEqual([]);
    // Taken: the next heartbeat goes into the empty queue.
    await w.advance(STREAM_LIMITS.heartbeatMs);
    await reader.next();
    expect(reader.comments()).toEqual(['keep-alive']);
  });

  it('at shutdown sends only what the pace allows, then the comment to come back', async () => {
    w = new World();
    const log = new Log(w);
    log.blocks(300);
    const limits = { paceBytes: 4_096, pageRows: 20 };
    const reader = log.open(0, limits);
    await w.advance(SEC);
    const taken = log.rowsRead;
    expect(taken).toBeLessThan(300);
    for (const listener of [...log.listeners]) listener('stop');
    // The queue was full: the stop path read no further page.
    expect(log.rowsRead).toBe(taken);
    await readAll(reader, (ms) => w.advance(ms));
    expect(reader.messages().length).toBe(taken);
    expect(reader.comments().at(-1)).toMatch(/stopping/);
  });
});
