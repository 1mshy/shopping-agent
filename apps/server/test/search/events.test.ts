// Fix round 1 of P2-6a2, finding 1: the progress log never forms a gap, whatever a write meets.
// A failed write keeps its events, in order, and tries again on the back-off, the busy error and
// any other alike; the backlog is bounded (1,000 events, 8 MiB of payload), dropping the oldest
// unwritten events and numbering what follows from what the database holds. A run's end is tried
// with its pending events, then alone; it is retried on any error, then once a minute for 30
// minutes, then left to boot recovery; meanwhile `cancel` and `get` say how the run ended.
import { DEFAULT_PROFILE_ID, schema } from '@agentic-dasher/db';
import { foldStream, type StreamBlock, StreamEvent } from '@agentic-dasher/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEventLog } from '../../src/search/events.ts';
import { hits, SEC, World } from './harness.ts';

const ENGINE = 'searxng:duckduckgo';
const page = (host: string) => `https://${host}.example.ca/products/widget-pro`;
const MIN = 60 * SEC;
/**
 * While the database refuses writes, a run's unwritten events are tried again every 2 s: 45 minutes
 * are some 1,400 timers a run. Nothing here waits on a file or a socket, only promises stand between
 * one timer and the next, so one turn of the event loop after each is enough (harness `flush`). It is
 * still thousands of refused writes, so the tests that do this have a limit of their own.
 */
const ONE_TURN = 1;

function expectGapless(w: World, id: number): void {
  const events = w.events(id);
  expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
  for (const e of events) expect(StreamEvent.safeParse(e).success).toBe(true);
  expect(events.at(-1)?.event).toBe('end');
  const folded = foldStream(events);
  if (!folded.ok) throw new Error(folded.error);
}

/** When each write transaction is asked of the database from now on, on the world's clock. */
function writesAsked(w: World): number[] {
  const at: number[] = [];
  const exec = w.db.exec.bind(w.db);
  vi.spyOn(w.db, 'exec').mockImplementation((sql) => {
    if (sql === 'BEGIN IMMEDIATE') at.push(w.clock.ms);
    return exec(sql);
  });
  return at;
}

describe('a write that fails for a reason other than the lock (S§4.2 search_event)', () => {
  let w: World;
  afterEach(() => w.dispose());

  it('keeps the events, writes them in order later, and ends the run with no gap', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('a'), page('b')) } });
    w.reads.set(page('a'), [{ delayMs: 2 * SEC, read: { title: 'Widget Pro', sticker: 4_999 } }]);
    w.reads.set(page('b'), [{ delayMs: 4 * SEC, read: { title: 'Widget Pro', sticker: 5_999 } }]);
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.advance(1_500);
    w.readOnly(true);
    await w.advance(1_000);
    w.readOnly(false);
    await w.finish(started.searchRunId);
    expect(w.run(started.searchRunId)?.status).toBe('completed');
    expectGapless(w, started.searchRunId);
    const folded = foldStream(w.events(started.searchRunId));
    if (!folded.ok) throw new Error(folded.error);
    // Both reads' blocks are there: the one whose events met the refusal too.
    expect(folded.blocks.filter((b) => b.type === 'store_read')).toHaveLength(2);
    expect(folded.end).toMatchObject({ status: 'completed' });
  });

  it('writes the end alone, after what the database holds, when the pending events cannot be written', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('a')) } });
    w.reads.set(page('a'), [{ read: { title: 'Widget Pro', sticker: 4_999 } }]);
    // Every block is refused for good (not a lock): only an `end` can be written.
    w.exec(`CREATE TEMP TRIGGER refuse_blocks BEFORE INSERT ON search_event
      WHEN NEW.event <> 'end' BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    const row = w.run(started.searchRunId);
    expect(row?.status).toBe('completed');
    expect(row?.endedAt).not.toBeNull();
    const events = w.events(started.searchRunId);
    expect(events).toEqual([
      { event: 'end', seq: 1, status: 'completed', coverage: row?.coverage },
    ]);
    expect(JSON.stringify(row?.coverage)).toContain('a.example.ca');
  });

  it('retries the end on any error, then once a minute, and says meanwhile how the run ended', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', {
      delayMs: 2 * SEC,
      outcome: { hits: hits(ENGINE, page('a')) },
    });
    w.reads.set(page('a'), [{ read: { title: 'Widget Pro', sticker: 4_999 } }]);
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.advance(SEC);
    w.readOnly(true);
    // Past the first schedule (about a minute) and into the minute schedule.
    await w.advance(5 * MIN);
    expect(w.run(started.searchRunId)?.status).toBe('running');
    expect(svc.get(started.searchRunId)?.status).toBe('completed');
    expect(svc.cancel(started.searchRunId).status).toBe('completed');
    w.readOnly(false);
    await w.advance(MIN + SEC);
    const row = w.run(started.searchRunId);
    expect(row?.status).toBe('completed');
    expect(row?.endedAt).not.toBeNull();
    expectGapless(w, started.searchRunId);
    await svc.settled(started.searchRunId);
  });

  it('holds a decided end for as long as the process lives, trying once a minute (fix round 2, M4)', async () => {
    w = new World();
    const svc = w.build({ limits: { maxSearches: 1 } });
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    w.readOnly(true);
    const from = w.clock.ms;
    const asked = writesAsked(w);
    let settled = false;
    void svc.settled(started.searchRunId).then(() => {
      settled = true;
    });
    await w.advance(45 * MIN, ONE_TURN);
    // Each minute past the first schedule: one try of the end, which is two transactions (with the
    // pending events, then alone), and one of the unwritten events every 2 s. Counted, because the
    // time limit below passes a retry that runs far too often.
    const inMinute = (m: number) =>
      asked.filter((t) => t > from + m * MIN && t <= from + (m + 1) * MIN).length;
    expect(Array.from({ length: 44 }, (_, i) => inMinute(i + 1))).toEqual(Array(44).fill(2 + 30));
    // Past the old 30 minutes: still held, still answered as decided, never `running` again.
    expect(settled).toBe(false);
    expect(w.run(started.searchRunId)?.status).toBe('running');
    expect(svc.get(started.searchRunId)?.status).toBe('completed');
    expect(svc.cancel(started.searchRunId)).toEqual({ ok: false, status: 'completed' });
    // The slot was given back: another search runs meanwhile (one at a time here).
    w.readOnly(false);
    const next = svc.start({ input: 'Widget Pro', origin: 'user' });
    expect(next).toMatchObject({ ok: true, status: 'running' });
    await w.advance(MIN + SEC);
    expect(settled).toBe(true);
    expect(w.run(started.searchRunId)?.status).toBe('completed');
    expect(w.run(started.searchRunId)?.cancelRequestedAt).toBeNull();
    expectGapless(w, started.searchRunId);
    if (next.ok) await w.finish(next.searchRunId);
  }, 60_000);

  it('holds at most 50 ends; beyond that the oldest is given up, and logged', async () => {
    w = new World();
    const svc = w.build({ limits: { maxSearches: 60 } });
    const ids: number[] = [];
    for (let i = 0; i < 51; i++) {
      const s = svc.start({
        input: `Widget ${String.fromCharCode(65 + (i % 26))}`,
        origin: 'user',
      });
      if (!s.ok) throw new Error('not started');
      ids.push(s.searchRunId);
    }
    w.readOnly(true);
    await w.advance(10 * MIN, ONE_TURN);
    const first = ids[0] as number;
    // The oldest held end was given up: it says `running` again, and recovery will end it failed.
    expect(svc.get(first)?.status).toBe('running');
    for (const id of ids.slice(1)) expect(svc.get(id)?.status, `run ${id}`).toBe('completed');
    expect(w.logs.filter((r) => r.event === 'search_end_given_up')).toEqual([
      expect.objectContaining({ searchRunId: first }),
    ]);
    w.readOnly(false);
    await w.advance(2 * MIN);
    for (const id of ids.slice(1)) expect(w.run(id)?.status, `run ${id}`).toBe('completed');
    expect(w.run(first)?.status).toBe('running');
    expect(svc.recover()).toBe(1);
    expect(w.run(first)?.status).toBe('failed');
  }, 60_000);

  it('stop makes one last attempt at every held end, and logs the ones it could not write', async () => {
    for (const writable of [true, false]) {
      w = new World();
      const svc = w.build();
      const started = svc.start({ input: 'Widget Pro', origin: 'user' });
      if (!started.ok) throw new Error('not started');
      w.readOnly(true);
      await w.advance(5 * MIN, ONE_TURN);
      if (writable) w.readOnly(false);
      let stopped = false;
      void svc.stop().then(() => {
        stopped = true;
      });
      // No minute passes: the last attempt is stop's own.
      await w.advance(SEC);
      expect(stopped, `writable ${writable}`).toBe(true);
      w.readOnly(false);
      expect(w.run(started.searchRunId)?.status).toBe(writable ? 'completed' : 'running');
      const notEnded = w.logs.filter((r) => r.event === 'search_not_ended');
      if (writable) expect(notEnded).toEqual([]);
      else {
        expect(notEnded).toEqual([
          expect.objectContaining({ searchRunIds: [started.searchRunId] }),
        ]);
        expect(svc.recover()).toBe(1);
        expect(w.run(started.searchRunId)?.status).toBe('failed');
      }
      w.dispose();
    }
    w = new World();
  }, 60_000);

  it('stop during the first schedule tries the end again at once, before giving it up', async () => {
    w = new World();
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    w.readOnly(true);
    await w.advance(SEC);
    w.readOnly(false);
    let stopped = false;
    void svc.stop().then(() => {
      stopped = true;
    });
    await w.advance(1);
    expect(stopped).toBe(true);
    expect(w.run(started.searchRunId)?.status).toBe('completed');
  });

  it('refuses a start as storage_failed, never throwing, when the database refuses the write', () => {
    w = new World();
    const svc = w.build();
    w.readOnly(true);
    let answer: unknown;
    expect(() => {
      answer = svc.start({ input: 'Widget Pro', origin: 'user' });
    }).not.toThrow();
    expect(answer).toMatchObject({ ok: false, code: 'storage_failed' });
    w.readOnly(false);
    expect(w.db.orm.select().from(schema.searchRun).all()).toHaveLength(0);
  });
});

describe('the backlog of unwritten events is bounded', () => {
  let w: World;
  afterEach(() => w.dispose());

  function runRow(): number {
    return w.db.orm
      .insert(schema.searchRun)
      .values({
        profileId: DEFAULT_PROFILE_ID,
        intent: null,
        mode: 'fast',
        budget: { deadlineMs: 40_000 },
        status: 'running',
        coverage: null,
        result: null,
        runId: null,
        input: 'Widget',
        country: 'CA',
        currency: 'CAD',
        language: 'en',
        createdAt: w.clock.iso,
        endedAt: null,
        cancelRequestedAt: null,
      })
      .returning()
      .get().id;
  }

  const read = (n: number): StreamBlock => ({
    type: 'store_read',
    state: 'reading',
    host: `h${n}.example.ca`,
    storeId: null,
    url: `https://h${n}.example.ca/`,
    observationId: null,
    price: null,
    wallVendor: null,
  });

  it('numbers each write after what the database holds, not from a count of its own', () => {
    w = new World();
    const id = runRow();
    const first = createEventLog({
      db: w.db,
      searchRunId: id,
      profileId: DEFAULT_PROFILE_ID,
      now: w.clock.now,
      timers: w.timers,
      log: (r) => w.logs.push(r),
    });
    for (let n = 1; n <= 3; n++) first.block(read(n));
    // A second writer of the same run's log (as after a restart): it follows the three held.
    const second = createEventLog({
      db: w.db,
      searchRunId: id,
      profileId: DEFAULT_PROFILE_ID,
      now: w.clock.now,
      timers: w.timers,
      log: (r) => w.logs.push(r),
    });
    second.block(read(4));
    first.block(read(5));
    expect(
      w.events(id).map((e) => [e.seq, JSON.stringify(e).includes(`h${e.seq}.example`)]),
    ).toEqual([
      [1, true],
      [2, true],
      [3, true],
      [4, true],
      [5, true],
    ]);
  });

  it('keeps the newest 1,000 events and numbers them after what the database holds', async () => {
    w = new World();
    const id = runRow();
    const log = createEventLog({
      db: w.db,
      searchRunId: id,
      profileId: DEFAULT_PROFILE_ID,
      now: w.clock.now,
      timers: w.timers,
      log: (r) => w.logs.push(r),
    });
    for (let n = 1; n <= 5; n++) log.block(read(n));
    expect(w.events(id)).toHaveLength(5);
    w.readOnly(true);
    for (let n = 6; n <= 1_105; n++) {
      const blockId = log.block(read(n));
      if (blockId !== null && n % 2 === 0) {
        log.patch(blockId, [{ op: 'replace', path: '/state', value: 'no_price' }]);
      }
    }
    await w.advance(SEC);
    w.readOnly(false);
    await w.advance(5 * SEC);
    const events = w.events(id);
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
    expect(events.length).toBeLessThanOrEqual(5 + 1_000);
    expect(events.length).toBeGreaterThan(900);
    // The oldest unwritten went; the newest is there; every patch names a block the log holds.
    expect(JSON.stringify(events.at(-1))).toContain('h1105.example.ca');
    expect(JSON.stringify(events)).not.toContain('"h6.example.ca"');
    const folded = foldStream(events);
    if (!folded.ok) throw new Error(folded.error);
    expect(w.logs.some((r) => r.event === 'search_events_dropped')).toBe(true);
  });

  it('drops the patches of a block dropped from the backlog, pending or later', async () => {
    w = new World();
    const id = runRow();
    const log = createEventLog({
      db: w.db,
      searchRunId: id,
      profileId: DEFAULT_PROFILE_ID,
      now: w.clock.now,
      timers: w.timers,
      log: (r) => w.logs.push(r),
    });
    w.readOnly(true);
    const patch = [{ op: 'replace' as const, path: '/state', value: 'no_price' }];
    for (let n = 1; n <= 1_000; n++) log.block(read(n));
    // The 1,001st event is a patch of block 1: block 1 goes, and its pending patch with it.
    log.patch(1, patch);
    // A later patch of the dropped block is not kept either.
    log.patch(1, patch);
    w.readOnly(false);
    await w.advance(5 * SEC);
    const events = w.events(id);
    expect(events).toHaveLength(999);
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
    expect(events.some((e) => e.event === 'patch')).toBe(false);
    const folded = foldStream(events);
    if (!folded.ok) throw new Error(folded.error);
  });

  it('keeps at most 8 MiB of unwritten payload', async () => {
    w = new World();
    const id = runRow();
    const log = createEventLog({
      db: w.db,
      searchRunId: id,
      profileId: DEFAULT_PROFILE_ID,
      now: w.clock.now,
      timers: w.timers,
      log: (r) => w.logs.push(r),
    });
    // A coverage block of 500 store sources is some 100 KB.
    const coverage = {
      sources: Array.from({ length: 500 }, (_, i) => ({
        kind: 'store' as const,
        host: `a-rather-long-host-name-for-the-bound-${i}.example.ca`,
        storeId: i + 1,
        enabled: true,
        attempted: true,
        completed: false,
        walled: false,
        timedOut: true,
        foundUnverified: 0,
        verified: 0,
      })),
    };
    const one = Buffer.byteLength(
      JSON.stringify({ blockId: 1, block: { type: 'coverage', coverage } }),
    );
    w.readOnly(true);
    const total = Math.ceil((12 * 1024 * 1024) / one);
    for (let n = 0; n < total; n++) log.block({ type: 'coverage', coverage });
    w.readOnly(false);
    await w.advance(5 * SEC);
    const rows = w.db.orm
      .select()
      .from(schema.searchEvent)
      .all()
      .filter((r) => r.searchRunId === id);
    const bytes = rows.reduce((sum, r) => sum + Buffer.byteLength(JSON.stringify(r.payload)), 0);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(total);
    expect(bytes).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(rows.map((r) => r.seq).sort((a, b) => a - b)).toEqual(rows.map((_, i) => i + 1));
  });
});
