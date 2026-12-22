// P2-6b: the progress stream (S§5.6 "Progress stream"). Each `search_event` row is one SSE message
// (`id:` its seq, `event:` its kind, `data:` its stored payload on one line); the stream replays
// what the table holds after the client's last id, follows the run live, sends `end` and closes.
// Against a real SQLite file, the real SearchService with scripted sources, and the real EventLog;
// every body is read through the strict reader of sse.ts.
import { foldStream } from '@agentic-dasher/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createSearchRoutes } from '../../../src/search/routes.ts';
import { STREAM_LIMITS, type StreamLimits } from '../../../src/search/stream/stream.ts';
import type { SearchService } from '../../../src/search/types.ts';
import { hits, SEC, World } from '../harness.ts';
import { Log, received, table } from './log.ts';
import { type Frame, parseFrame, readAll, SseReader } from './sse.ts';

const ENGINE = 'searxng:duckduckgo';
const page = (host: string) => `https://${host}.example.ca/products/widget-pro`;
const MIN = 60 * SEC;

function routes(w: World, svc: SearchService, limits: Partial<StreamLimits> = {}) {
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
  query = '',
) {
  const res = await app.request(`/search/${id}/events${query}`, { headers });
  return { res, reader: new SseReader(res.status === 200 ? res.body : new Response('').body) };
}

/** A run with two priced reads, ended. */
async function endedRun(w: World, title = 'Widget Pro') {
  w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('a'), page('b')) } });
  w.reads.set(page('a'), [{ delayMs: SEC, read: { title, sticker: 4_999 } }]);
  w.reads.set(page('b'), [{ delayMs: 2 * SEC, read: { title: 'Widget Pro', sticker: 5_999 } }]);
  const svc = w.build();
  const started = svc.start({ input: 'Widget Pro', origin: 'user' });
  if (!started.ok) throw new Error('not started');
  await w.finish(started.searchRunId);
  return { svc, id: started.searchRunId };
}

describe('the stream of a run that has ended (S§5.6)', () => {
  let w: World;
  afterEach(() => w.dispose());

  it('replays every event in order, one line of JSON each, sets retry once, then closes', async () => {
    w = new World();
    const { svc, id } = await endedRun(w);
    const { res, reader } = await connect(routes(w, svc), id);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/event-stream/);
    expect(res.headers.get('cache-control')).toMatch(/no-cache/);
    expect(res.headers.get('cache-control')).toMatch(/no-transform/);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    await readAll(reader, (ms) => w.advance(ms));
    expect(reader.frames[0]?.kind).toBe('retry');
    expect(received(reader)).toEqual(table(w, id));
    expect(received(reader).at(-1)?.event).toBe('end');
    expect(reader.done).toBe(true);
    const folded = foldStream(
      reader.messages().map((m) => ({ event: m.event, seq: m.id, ...m.data })),
    );
    expect(folded).toMatchObject({ ok: true, end: { status: 'completed' } });
  });

  it('starts after Last-Event-ID, or after ?after= when the header is absent; the header wins', async () => {
    w = new World();
    const { svc, id } = await endedRun(w);
    const app = routes(w, svc);
    const all = table(w, id);
    const cases: [Record<string, string>, string, number][] = [
      [{ 'Last-Event-ID': '3' }, '', 3],
      [{}, '?after=2', 2],
      [{ 'Last-Event-ID': '4' }, '?after=1', 4],
      [{}, '?after=0', 0],
    ];
    for (const [headers, query, after] of cases) {
      const { reader } = await connect(app, id, headers, query);
      await readAll(reader, (ms) => w.advance(ms));
      expect(received(reader)).toEqual(all.slice(after));
    }
  });

  it('refuses a cursor that is not a non-negative integer (400), and sends nothing past the end', async () => {
    w = new World();
    const { svc, id } = await endedRun(w);
    const app = routes(w, svc);
    // (A header's own surrounding spaces are trimmed by the Headers class, so not listed.)
    for (const bad of ['-1', '1.5', 'abc', '01', '', '2 3']) {
      const header = await app.request(`/search/${id}/events`, {
        headers: { 'Last-Event-ID': bad },
      });
      expect(header.status, `header ${JSON.stringify(bad)}`).toBe(400);
      expect(await header.json()).toMatchObject({ error: { code: 'invalid' } });
      const param = await app.request(`/search/${id}/events?after=${encodeURIComponent(bad)}`);
      expect(param.status, `param ${JSON.stringify(bad)}`).toBe(400);
    }
    const { reader } = await connect(app, id, { 'Last-Event-ID': '1000' });
    await readAll(reader, (ms) => w.advance(ms));
    expect(received(reader)).toEqual([]);
    expect(reader.done).toBe(true);
  });

  it('keeps page text inside the data line: a title with line breaks cannot end or forge a message', async () => {
    w = new World();
    const title = 'Widget Pro\nevent: end\r\n\r\ndata: {"forged":true}\n\nid: 99\r x';
    const { svc, id } = await endedRun(w, title);
    const { reader } = await connect(routes(w, svc), id);
    await readAll(reader, (ms) => w.advance(ms));
    expect(received(reader)).toEqual(table(w, id));
    const shown = reader
      .messages()
      .map((m) => (m.data.block as { type?: string; title?: string } | undefined) ?? {})
      .filter((b) => b.type === 'candidate')
      .map((b) => b.title);
    expect(shown).toContain(title);
  });
});

describe('live following, without loss, repeat or reordering (S§5.6)', () => {
  let w: World;
  afterEach(() => w.dispose());

  it('follows a running run from its start to its end, each event once and in order', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', {
      delayMs: SEC,
      outcome: { hits: hits(ENGINE, page('a'), page('b'), page('c')) },
    });
    for (const [i, h] of ['a', 'b', 'c'].entries()) {
      w.reads.set(page(h), [
        { delayMs: (i + 1) * 3 * SEC, read: { title: 'Widget Pro', sticker: 4_999 + i } },
      ]);
    }
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    const { reader } = await connect(routes(w, svc), started.searchRunId);
    await readAll(reader, (ms) => w.advance(ms));
    expect(received(reader)).toEqual(table(w, started.searchRunId));
    expect(received(reader).at(-1)?.event).toBe('end');
  });

  it('loses no event written after the replay found nothing and before the stream waits', async () => {
    w = new World();
    const log = new Log(w);
    log.blocks(3);
    let injected = false;
    log.afterRead = (rows) => {
      // The table answered "nothing more"; a write lands before the stream goes to sleep.
      if (rows.length === 0 && !injected) {
        injected = true;
        log.blocks(1, 3);
      }
    };
    const reader = log.open();
    // No time passes: only the subscription can bring the fourth event.
    for (let i = 0; i < 20 && reader.messages().length < 4; i++) await reader.next();
    expect(reader.messages().map((m) => m.id)).toEqual([1, 2, 3, 4]);
    log.end();
    for (let i = 0; i < 20 && !reader.done; i++) await reader.next();
    expect(received(reader)).toEqual(table(w, log.id));
    expect(reader.done).toBe(true);
  });

  it('delivers a burst of 500 events once each, in order', async () => {
    w = new World();
    const log = new Log(w);
    const reader = log.open();
    expect(await reader.next()).toMatchObject({ kind: 'retry' });
    log.blocks(500);
    log.end();
    await readAll(reader, (ms) => w.advance(ms));
    expect(received(reader)).toEqual(table(w, log.id));
    expect(reader.messages()).toHaveLength(501);
  });

  it('paces a slow client, drops it with its queue when it takes nothing, and the client resumes by id', async () => {
    w = new World();
    const log = new Log(w);
    log.blocks(300);
    const limits = { paceBytes: 4_096, pageRows: 20 };
    const reader = log.open(0, limits);
    // The client takes `retry` and five messages, then nothing: the stream takes from the table
    // only up to its pace.
    for (let i = 0; i < 6; i++) await reader.next();
    await w.advance(20 * SEC);
    expect(log.rowsRead).toBeGreaterThan(0);
    expect(log.rowsRead).toBeLessThanOrEqual(60);
    // Still nothing taken past the stall bound: the stream ends in an error, so the connection is
    // dropped with what it had queued (a comment would wait behind that queue for ever).
    await w.advance(STREAM_LIMITS.stallMs + STREAM_LIMITS.heartbeatMs);
    await expect(readAll(reader, (ms) => w.advance(ms))).rejects.toThrow(/not reading/);
    const got = reader.messages().map((m) => m.id);
    expect(got).toEqual([1, 2, 3, 4, 5]);
    log.end();
    const again = log.open(got.at(-1), limits);
    await readAll(again, (ms) => w.advance(ms));
    expect([...received(reader), ...received(again)]).toEqual(table(w, log.id));
  });

  it('serves only what the table holds while the database is busy, and a reconnect agrees', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('a'), page('b')) } });
    w.reads.set(page('a'), [{ delayMs: 2 * SEC, read: { title: 'Widget Pro', sticker: 4_999 } }]);
    w.reads.set(page('b'), [{ delayMs: 4 * SEC, read: { title: 'Widget Pro', sticker: 5_999 } }]);
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    const id = started.searchRunId;
    const app = routes(w, svc);
    const { reader } = await connect(app, id);
    await w.advance(1_500);
    for (let i = 0; i < 5; i++) await reader.next();
    w.readOnly(true);
    await w.advance(3 * SEC);
    for (let i = 0; i < 10; i++) await reader.next();
    // The second read's events wait in memory: the stream has sent the table, and nothing else.
    expect(received(reader)).toEqual(table(w, id));
    w.readOnly(false);
    await readAll(reader, (ms) => w.advance(ms));
    expect(received(reader)).toEqual(table(w, id));
    const { reader: again } = await connect(app, id);
    await readAll(again, (ms) => w.advance(ms));
    expect(received(again)).toEqual(received(reader));
  });

  it('waits with heartbeats on a queued run, then follows it', async () => {
    w = new World();
    w.webAnswers.set('first', { outcome: { hits: hits(ENGINE, page('a')) } });
    w.reads.set(page('a'), [{ hang: true, fail: 'no_price' }]);
    w.webAnswers.set('second', { outcome: { hits: hits(ENGINE, page('b')) } });
    w.reads.set(page('b'), [{ read: { title: 'second', sticker: 1_000 } }]);
    const svc = w.build({ limits: { maxSearches: 1 } });
    const first = svc.start({ input: 'first', origin: 'user' });
    const second = svc.start({ input: 'second', origin: 'user' });
    if (!first.ok || !second.ok) throw new Error('not started');
    expect(second.status).toBe('queued');
    const { reader } = await connect(routes(w, svc), second.searchRunId);
    // A client that reads as frames come (a heartbeat goes only into an empty queue).
    for (let s = 0; s < 31; s++) {
      await w.advance(SEC);
      await reader.next();
    }
    expect(reader.messages()).toEqual([]);
    expect(reader.comments().length).toBeGreaterThanOrEqual(2);
    await readAll(reader, (ms) => w.advance(ms));
    expect(received(reader)).toEqual(table(w, second.searchRunId));
    expect(received(reader).at(-1)?.event).toBe('end');
  });

  it('stays open while the end is held, and ends when the end row exists', async () => {
    w = new World();
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    const id = started.searchRunId;
    w.readOnly(true);
    const { reader } = await connect(routes(w, svc), id);
    await w.advance(5 * MIN);
    for (let i = 0; i < 5; i++) await reader.next();
    expect(svc.get(id)?.status).toBe('completed');
    expect(reader.messages().some((m) => m.event === 'end')).toBe(false);
    expect(reader.done).toBe(false);
    w.readOnly(false);
    await readAll(reader, (ms) => w.advance(ms));
    expect(received(reader)).toEqual(table(w, id));
    expect(received(reader).at(-1)?.event).toBe('end');
  });

  it('follows a run no live process writes by polling the table', async () => {
    w = new World();
    const svc = w.build();
    // Written by a log the service does not know (another process, as far as it can tell).
    const log = new Log(w);
    log.blocks(2);
    const { reader } = await connect(routes(w, svc), log.id);
    for (let i = 0; i < 5; i++) await reader.next();
    expect(reader.messages().map((m) => m.id)).toEqual([1, 2]);
    log.blocks(1, 2);
    log.end();
    await readAll(reader, (ms) => w.advance(ms), { stepMs: 250 });
    expect(received(reader)).toEqual(table(w, log.id));
  });

  it('closes every stream cleanly at shutdown', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('a')) } });
    w.reads.set(page('a'), [{ hang: true, fail: 'no_price' }]);
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    const app = routes(w, svc);
    const { reader: live } = await connect(app, started.searchRunId);
    const orphan = new Log(w);
    orphan.blocks(1);
    const { reader: other } = await connect(app, orphan.id);
    await w.advance(SEC);
    const stopped = svc.stop();
    await w.advance(SEC);
    await stopped;
    for (const reader of [live, other]) {
      await readAll(reader, (ms) => w.advance(ms), { rounds: 20 });
      expect(reader.done).toBe(true);
    }
    expect(received(live)).toEqual(table(w, started.searchRunId));
    expect(received(live).at(-1)).toMatchObject({ event: 'end', data: { status: 'cancelled' } });
    expect(other.comments().at(-1)).toMatch(/reconnect/i);
  });
});

describe('a client that goes away (S§5.6)', () => {
  let w: World;
  afterEach(() => w.dispose());

  it('never cancels the run: the search belongs to the person, not to the connection', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('a')) } });
    w.reads.set(page('a'), [{ delayMs: 5 * SEC, read: { title: 'Widget Pro', sticker: 4_999 } }]);
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    const { reader } = await connect(routes(w, svc), started.searchRunId);
    await reader.next();
    await reader.cancel();
    await w.finish(started.searchRunId);
    expect(w.run(started.searchRunId)).toMatchObject({
      status: 'completed',
      cancelRequestedAt: null,
    });
  });

  it('releases its subscription and timers: 200 connects and disconnects leave none', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('a')) } });
    w.reads.set(page('a'), [{ hang: true, fail: 'no_price' }]);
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
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.advance(SEC);
    const timers = w.timers.size;
    const app = routes(w, svc);
    for (let i = 0; i < 200; i++) {
      const { reader } = await connect(app, started.searchRunId);
      await reader.next();
      await reader.cancel();
    }
    await w.advance(0);
    expect(subscribed).toBe(0);
    expect(w.timers.size).toBe(timers);
    // And the per-profile count came back down: the full allowance is there again.
    const open: SseReader[] = [];
    for (let i = 0; i < 16; i++) {
      const { res, reader } = await connect(app, started.searchRunId);
      expect(res.status).toBe(200);
      open.push(reader);
    }
    const refused = await app.request(`/search/${started.searchRunId}/events`);
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ error: { code: 'too_many_streams' } });
    await open[0]?.cancel();
    await w.advance(0);
    const { res } = await connect(app, started.searchRunId);
    expect(res.status).toBe(200);
  });
});

describe('the strict test reader', () => {
  it('fails on a malformed frame', () => {
    const bad = [
      'id: 1\nevent: block\ndata: {}\ndata: {}',
      'id: 1\r\nevent: block\r\ndata: {}',
      'id: 1\nevent: other\ndata: {}',
      'id: x\nevent: block\ndata: {}',
      'event: block\nid: 1\ndata: {}',
      'id: 1\nevent: block\ndata: {"a":\n1}',
      'id: 1\nevent: block\ndata: [1]',
      'id: 1\nevent: block\nfoo: bar',
    ];
    for (const raw of bad) expect(() => parseFrame(raw), raw).toThrow();
    const good: Frame = parseFrame('id: 2\nevent: end\ndata: {"status":"completed"}');
    expect(good).toEqual({ kind: 'message', id: 2, event: 'end', data: { status: 'completed' } });
  });
});
