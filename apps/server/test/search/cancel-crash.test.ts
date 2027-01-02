// P2-W4a: a search that crashes, or whose process dies, in the middle of a cancel. It ends `failed`
// once, never as cancelled: what a cancelled search stores (its ranked partial result) is not there.
// P2-W4d: when the cancel was asked for is stored at once, so the next start knows of it.
// P2-W4e: one that nobody cancelled keeps the record its log holds too.
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabase, schema } from '@agentic-dasher/db';
import { foldStream } from '@agentic-dasher/shared';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createSearchService } from '../../src/search/index.ts';
import type { ModelSteps } from '../../src/search/types.ts';
import { CA, hits, PROFILE, SEC, World } from './harness.ts';

const ENGINE = 'searxng:duckduckgo';
const page = (host: string) => `https://${host}.example.ca/products/widget-pro`;
const OPEN = { attempted: true, completed: false, timedOut: false };
/** As the cancel route asks. */
const PERSON = { askedByPerson: true } as const;
/** The model run's own end never comes, and the search's end waits for it. */
const NEVER_ENDS = { modelsFor: () => ({ end: () => new Promise<void>(() => {}) }) };

describe('a crash during a cancel', () => {
  let w: World;
  afterEach(() => w.dispose());

  const of = (id: number, host: string) =>
    w.coverage(id).find((s) => s.host === `${host}.example.ca`);

  /** A search with one shop read, one that refused and one still being read, at 2 s. */
  async function reading(extra: Parameters<World['build']>[0]) {
    w = new World();
    const urls = ['priced', 'refused', 'slow'].map(page);
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, ...urls) } });
    w.reads.set(page('priced'), [{ read: { title: 'Case for Widget Pro', sticker: 4_999 } }]);
    w.reads.set(page('refused'), [{ fail: 'wall' }]);
    w.reads.set(page('slow'), [{ hang: true, read: {} }]);
    const svc = w.build(extra);
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.advance(2 * SEC);
    return { svc, id: started.searchRunId };
  }

  /** The same, cancelled then. */
  async function cancelled(extra: Parameters<World['build']>[0]) {
    const { svc, id } = await reading(extra);
    const at = w.clock.iso;
    expect(svc.cancel(id, PERSON)).toEqual({ ok: true, status: 'running' });
    return { svc, id, at };
  }

  it('the run throws: it ends failed, with when the cancel came and what that stopped', async () => {
    const recall: ModelSteps['recall'] = () => {
      throw new Error('scripted');
    };
    const { svc, id, at } = await cancelled({ models: { recall } });
    await w.finish(id);
    expect(w.logs).toContainEqual(expect.objectContaining({ event: 'search_crashed' }));
    const row = w.run(id);
    expect(row).toMatchObject({ status: 'failed', cancelRequestedAt: at });
    expect(row?.result).toMatchObject({ kind: 'failed', code: 'crashed' });
    expect(row?.endedAt).not.toBeNull();
    expect(of(id, 'priced')).toMatchObject({ completed: true, timedOut: false, verified: 1 });
    expect(of(id, 'refused')).toMatchObject({ ...OPEN, walled: true });
    expect(of(id, 'slow')).toMatchObject({ ...OPEN, stopped: true });
    const folded = foldStream(w.events(id));
    expect(folded.ok && folded.end).toMatchObject({ status: 'failed', coverage: row?.coverage });
    // It has ended: a further cancel, and the next start, leave it as it is.
    expect(svc.cancel(id, PERSON)).toEqual({ ok: false, status: 'failed' });
    expect(svc.recover()).toBe(0);
    expect(w.run(id)).toEqual(row);
  });

  it('the process dies before the end is stored: the next start ends it failed, once', async () => {
    // The cancel waits for the model run's own end, which never comes: the process dies there.
    const { id, at } = await cancelled(NEVER_ENDS);
    await w.advance(SEC);
    expect(w.run(id)).toMatchObject({ status: 'running', endedAt: null, cancelRequestedAt: at });
    const before = w.events(id);

    const next = w.build();
    expect(next.recover()).toBe(1);
    const row = w.run(id);
    expect(row).toMatchObject({
      status: 'failed',
      result: { kind: 'failed', code: 'interrupted' },
      endedAt: w.clock.iso,
      cancelRequestedAt: at,
    });
    // Its record is the one its log holds: what the cancel stopped is said to be stopped by it.
    expect(of(id, 'priced')).toMatchObject({ completed: true, timedOut: false, verified: 1 });
    expect(of(id, 'refused')).toMatchObject({ ...OPEN, walled: true });
    expect(of(id, 'slow')).toMatchObject({ ...OPEN, stopped: true });
    const events = w.events(id);
    expect(events.slice(0, -1)).toEqual(before);
    const folded = foldStream(events);
    expect(folded.ok && folded.end).toMatchObject({ status: 'failed', coverage: row?.coverage });
    expect(next.cancel(id, PERSON)).toEqual({ ok: false, status: 'failed' });
    expect(next.recover()).toBe(0);
    expect(w.run(id)).toEqual(row);
  });

  describe('nobody cancelled, and the process dies (P2-W4e)', () => {
    /** What the next start makes of it: failed, interrupted, no cancel told of, one `end` more. */
    function recovered(id: number) {
      const before = w.events(id);
      const next = w.build();
      expect(next.recover()).toBe(1);
      const row = w.run(id);
      expect(row).toMatchObject({
        status: 'failed',
        result: { kind: 'failed', code: 'interrupted' },
        endedAt: w.clock.iso,
        cancelRequestedAt: null,
      });
      const events = w.events(id);
      expect(events.slice(0, -1)).toEqual(before);
      const folded = foldStream(events);
      expect(folded.ok && folded.end).toMatchObject({ status: 'failed', coverage: row?.coverage });
      expect(next.recover()).toBe(0);
      expect(w.run(id)).toEqual(row);
      return row?.coverage;
    }
    const logged = (id: number) =>
      w.events(id).flatMap((e) => {
        return e.event === 'block' && e.block.type === 'coverage' ? [e.block.coverage] : [];
      });

    it('after its time ran out, its end not stored: it keeps the record its log holds', async () => {
      const { id } = await reading(NEVER_ENDS);
      await w.advance(60 * SEC);
      expect(w.run(id)).toMatchObject({ status: 'running', endedAt: null, coverage: null });
      const held = logged(id);
      expect(held).toHaveLength(1);
      expect(recovered(id)).toEqual(held[0]);
      expect(of(id, 'priced')).toMatchObject({ completed: true, timedOut: false, verified: 1 });
      expect(of(id, 'refused')).toMatchObject({ ...OPEN, walled: true });
      expect(of(id, 'slow')).toMatchObject({ ...OPEN, timedOut: true });
    });

    it('stopped by a shutdown: what that left under way is timed out, not stopped', async () => {
      const { svc, id } = await reading(NEVER_ENDS);
      void svc.stop();
      await w.advance(SEC);
      const [held] = logged(id);
      expect(held?.sources.filter((s) => s.stopped)).toHaveLength(1);
      // All else is as the log has it.
      expect(recovered(id)).toEqual({
        ...held,
        sources: held?.sources.map(({ stopped, ...s }) => (stopped ? { ...s, timedOut: true } : s)),
      });
      expect(of(id, 'priced')).toMatchObject({ completed: true, timedOut: false, verified: 1 });
      expect(of(id, 'refused')).toMatchObject({ ...OPEN, walled: true });
      expect(of(id, 'slow')).toMatchObject({ ...OPEN, timedOut: true });
      expect(of(id, 'slow')).not.toHaveProperty('stopped');
    });

    it('while it still reads: its log has no record yet, and nothing is said of its shops', async () => {
      const { id } = await reading({});
      expect(logged(id)).toEqual([]);
      expect(recovered(id)).toEqual({ sources: [] });
    });
  });

  it('the process is killed in the turn of the cancel: its time is in the database', () => {
    const probe = join(import.meta.dirname, 'cancel-crash-probe.ts');
    const died = spawnSync(process.execPath, [probe], { encoding: 'utf8' });
    const said = JSON.parse(died.stdout || '{}');
    expect(said.answer, died.stderr).toEqual({ ok: true, status: 'running' });
    const db = openDatabase(said.file);
    try {
      const row = () => db.orm.select().from(schema.searchRun).get();
      expect(row()).toMatchObject({ status: 'running', cancelRequestedAt: said.at, endedAt: null });
      const next = createSearchService({
        db,
        now: Date.now,
        market: () => CA,
        fetcher: { get: () => Promise.reject(new Error('no network in tests')) },
      });
      expect(next.recover()).toBe(1);
      // It died before its record was in the log: nothing is said of its shops.
      expect(row()).toMatchObject({
        status: 'failed',
        result: { kind: 'failed', code: 'interrupted' },
        cancelRequestedAt: said.at,
        coverage: { sources: [] },
      });
    } finally {
      db.close();
      rmSync(said.dir, { recursive: true, force: true });
    }
  }, 30_000);

  /** A search as a process that died left it, cancelled or not, with these rows in its log. */
  function left(cancelRequestedAt: string | null, ...payloads: string[]): number {
    const at = w.clock.iso;
    const run = { profileId: PROFILE, mode: 'fast', status: 'running', input: 'Widget' } as const;
    const id = w.db.orm
      .insert(schema.searchRun)
      .values({
        ...{ ...run, ...CA, budget: {}, createdAt: at, cancelRequestedAt },
        ...{ intent: null, coverage: null, result: null, runId: null, endedAt: null },
      })
      .returning({ id: schema.searchRun.id })
      .get().id;
    // The table refuses what is no JSON: a damaged file holds it all the same.
    w.exec('PRAGMA ignore_check_constraints = ON');
    payloads.forEach((payload, i) => {
      w.db.orm.run(sql`insert into search_event
        (search_run_id, profile_id, seq, event, payload_json, created_at)
        values (${id}, ${PROFILE}, ${i + 1}, 'block', ${payload}, ${at})`);
    });
    w.exec('PRAGMA ignore_check_constraints = OFF');
    return id;
  }
  const block = (coverage: unknown) =>
    JSON.stringify({ blockId: 1, block: { type: 'coverage', coverage } });
  const record = (host: string) => ({
    sources: [
      {
        ...{ kind: 'store', host, storeId: null, enabled: true, ...OPEN, stopped: true },
        ...{ walled: false, foundUnverified: 0, verified: 0 },
      },
    ],
  });

  it('two searches died in a cancel: each takes the record of its own log', () => {
    w = new World();
    const at = w.clock.iso;
    const ids = ['a', 'b'].map((h) => left(at, block(record(`${h}.example.ca`))));
    const none = left(at);
    expect(w.build().recover()).toBe(3);
    expect(ids.map((id) => w.run(id)?.coverage)).toEqual(
      ['a', 'b'].map((h) => record(`${h}.example.ca`)),
    );
    expect(w.run(none)?.coverage).toEqual({ sources: [] });
  });

  const DAMAGED = [
    ['is no JSON', '{"blockId":1,"block":{"type":"cov'],
    ['is a record this version does not know', block({ sources: [{ kind: 'store' }] })],
    ['holds no record in its place', block('none')],
  ] as const;
  it.each(DAMAGED)('a log that %s is no record, and stops the end of no search', (_, damaged) => {
    w = new World();
    const at = w.clock.iso;
    const whole = [record('a.example.ca'), record('c.example.ca')];
    const ids = [left(at, block(whole[0])), left(at, damaged), left(at, block(whole[1]))];
    expect(w.build().recover()).toBe(3);
    const rows = ids.map((id) => w.run(id));
    for (const row of rows) expect(row).toMatchObject({ status: 'failed', cancelRequestedAt: at });
    expect(rows.map((row) => row?.coverage)).toEqual([whole[0], { sources: [] }, whole[1]]);
    expect(w.logs).toEqual([]);
  });
  it.each(DAMAGED)('nor where nobody cancelled: a log that %s (P2-W4e)', (_, damaged) => {
    w = new World();
    const rest = { modelSteps: [{ step: 'judge', ended: 'cut' }], sourcesLeftOut: 2 };
    const a = record('a.example.ca').sources.map(({ stopped: _, ...s }) => ({
      ...s,
      timedOut: true,
    }));
    const ids = [
      left(null, damaged),
      left(null, block({ ...record('a.example.ca'), ...rest })),
      left(w.clock.iso, block(record('b.example.ca'))),
    ];
    expect(w.build().recover()).toBe(3);
    const rows = ids.map((id) => w.run(id));
    for (const row of rows) expect(row).toMatchObject({ status: 'failed' });
    expect(rows.map((row) => row?.coverage)).toEqual([
      { sources: [] },
      { sources: a, ...rest },
      record('b.example.ca'),
    ]);
    expect(w.logs).toEqual([]);
  });

  it('the clock is behind at the next start: the end is not before the cancel', async () => {
    const { id, at } = await cancelled(NEVER_ENDS);
    await w.advance(SEC);
    w.clock.ms -= 3_600 * SEC;
    expect(w.build().recover()).toBe(1);
    expect(w.run(id)).toMatchObject({ status: 'failed', cancelRequestedAt: at, endedAt: at });
  });
});

describe('when a cancel was asked for is stored at once (P2-W4d)', () => {
  let w: World;
  afterEach(() => w.dispose());

  /** A search whose one page is being read, at 2 s. */
  async function running(extra: Parameters<World['build']>[0] = {}) {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('slow')) } });
    w.reads.set(page('slow'), [{ hang: true, read: {} }]);
    const svc = w.build(extra);
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.advance(2 * SEC);
    expect(w.requests).not.toEqual([]);
    return { svc, id: started.searchRunId };
  }
  const stored = (id: number) => w.run(id)?.cancelRequestedAt;
  const isCut = () => w.requests.every((r) => r.signal.aborted);

  it('and shown while the search still runs; a second cancel does not move it', async () => {
    const { svc, id } = await running(NEVER_ENDS);
    const at = w.clock.iso;
    svc.cancel(id, PERSON);
    expect(svc.get(id)).toMatchObject({ status: 'running', cancelRequestedAt: at, endedAt: null });
    await w.advance(SEC);
    expect(svc.cancel(id, PERSON)).toEqual({ ok: true, status: 'running' });
    expect(stored(id)).toBe(at);
  });

  it('of the search that was cancelled, not of another that runs', async () => {
    const { svc, id } = await running();
    w.reads.set(page('slow'), [{ hang: true, read: {} }]);
    const other = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!other.ok) throw new Error('not started');
    await w.advance(SEC);
    svc.cancel(other.searchRunId, PERSON);
    expect(stored(other.searchRunId)).toBe(w.clock.iso);
    expect(w.run(id)).toMatchObject({ status: 'running', cancelRequestedAt: null });
  });

  it('only where a person asked: a cancel that does not say so is stored with the end', async () => {
    const { svc, id } = await running(NEVER_ENDS);
    const at = w.clock.iso;
    expect(svc.cancel(id)).toEqual({ ok: true, status: 'running' });
    expect(isCut()).toBe(true);
    await w.advance(SEC);
    expect(stored(id)).toBeNull();
    // A person asks too: what is stored is when the search was first asked to stop, as at its end.
    svc.cancel(id, PERSON);
    expect(stored(id)).toBe(at);
  });

  it('after the work was stopped, not before', async () => {
    const { svc, id } = await running();
    const seen: boolean[] = [];
    (
      w.db.orm as unknown as { $client: { function(n: string, f: () => number): void } }
    ).$client.function('at_store', () => {
      seen.push(isCut());
      return 0;
    });
    w.exec(`CREATE TEMP TRIGGER at_store BEFORE UPDATE OF cancel_requested_at ON search_run
      BEGIN SELECT at_store(); END`);
    svc.cancel(id, PERSON);
    expect(seen).toEqual([true]);
  });

  it('a locked database: the cancel does not wait for it, and its time comes with the end', async () => {
    const { svc, id } = await running();
    const at = w.clock.iso;
    const other = openDatabase(w.tmp.file);
    try {
      other.exec('BEGIN IMMEDIATE');
      const took = [1, 2, 3].map(() => {
        const t0 = performance.now();
        expect(svc.cancel(id, PERSON)).toEqual({ ok: true, status: 'running' });
        return performance.now() - t0;
      });
      // Any wait for the lock would be in each of them; a slow moment of the machine is not.
      expect(Math.min(...took)).toBeLessThan(100);
      expect(isCut()).toBe(true);
      expect(stored(id)).toBeNull();
      other.exec('ROLLBACK');
    } finally {
      other.close();
    }
    expect(w.db.orm.get(sql`pragma busy_timeout`)).toEqual({ timeout: 5_000 });
    await w.finish(id);
    expect(w.run(id)).toMatchObject({ status: 'cancelled', cancelRequestedAt: at, endedAt: at });
  });

  it('a second cancel stores the time of the first, where that one met a lock', async () => {
    const { svc, id } = await running(NEVER_ENDS);
    const at = w.clock.iso;
    const other = openDatabase(w.tmp.file);
    other.exec('BEGIN IMMEDIATE');
    svc.cancel(id, PERSON);
    other.exec('ROLLBACK');
    other.close();
    await w.advance(SEC);
    expect(stored(id)).toBeNull();
    svc.cancel(id, PERSON);
    expect(stored(id)).toBe(at);
  });

  it('a database that refuses every write: the cancel answers and stops the work as ever', async () => {
    const { svc, id } = await running();
    const at = w.clock.iso;
    w.readOnly(true);
    expect(svc.cancel(id, PERSON)).toEqual({ ok: true, status: 'running' });
    expect(isCut()).toBe(true);
    await w.advance(50);
    expect(w.run(id)).toMatchObject({ status: 'running', cancelRequestedAt: null });
    w.readOnly(false);
    await w.finish(id);
    expect(w.run(id)).toMatchObject({ status: 'cancelled', cancelRequestedAt: at, endedAt: at });
  });

  it('not for a cancel after the end was decided, written or not', async () => {
    w = new World();
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    const id = started.searchRunId;
    w.readOnly(true);
    await w.advance(50);
    w.readOnly(false);
    // Decided and not written yet, and the database would take a write again.
    expect(svc.cancel(id, PERSON)).toEqual({ ok: false, status: 'completed' });
    expect(w.run(id)).toMatchObject({ status: 'running', cancelRequestedAt: null });
    await w.finish(id);
    svc.cancel(id, PERSON);
    expect(w.run(id)).toMatchObject({ status: 'completed', cancelRequestedAt: null });
  });

  it('a search that waited, or was just started: with its end, which is in the same turn', async () => {
    const { svc } = await running({ limits: { maxSearches: 1 } });
    const waits = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!waits.ok) throw new Error('not started');
    expect(svc.cancel(waits.searchRunId, PERSON)).toEqual({ ok: true, status: 'cancelled' });
    const ended = { status: 'cancelled', cancelRequestedAt: w.clock.iso, endedAt: w.clock.iso };
    expect(w.run(waits.searchRunId)).toMatchObject(ended);
    const other = w.build();
    const fresh = other.start({ input: 'Widget Pro', origin: 'user' });
    if (!fresh.ok) throw new Error('not started');
    expect(other.cancel(fresh.searchRunId, PERSON)).toEqual({ ok: true, status: 'cancelled' });
    await Promise.resolve();
    expect(w.run(fresh.searchRunId)).toMatchObject(ended);
  });

  describe('a shutdown is nobody’s cancel', () => {
    it('it stores nothing before the end, nor does a cancel that comes during it', async () => {
      const { svc, id } = await running(NEVER_ENDS);
      void svc.stop();
      await w.advance(SEC);
      expect(isCut()).toBe(true);
      expect(svc.cancel(id, PERSON)).toEqual({ ok: true, status: 'running' });
      expect(stored(id)).toBeNull();
      // Killed there: no cancel is told of, in the run or in its record.
      expect(w.build().recover()).toBe(1);
      expect(w.run(id)).toMatchObject({ status: 'failed', cancelRequestedAt: null });
      const shops = w.coverage(id).filter((s) => s.kind === 'store');
      expect(shops).toMatchObject([{ ...OPEN, timedOut: true }]);
      expect(shops[0]).not.toHaveProperty('stopped');
    });

    it('one that ends its searches stores what it did before: cancelled, with its time', async () => {
      const { svc, id } = await running();
      const at = w.clock.iso;
      const stopping = svc.stop();
      expect(stored(id)).toBeNull();
      await w.advance(SEC);
      await stopping;
      expect(w.run(id)).toMatchObject({ status: 'cancelled', cancelRequestedAt: at });
    });
  });
});

describe('a crash before the shops are accounted for', () => {
  let w: World;
  afterEach(() => w.dispose());

  it('a shop that had answered by then is completed, and not timed out', async () => {
    w = new World();
    w.reads.set(page('pasted'), [{ read: { title: 'Widget Pro', sticker: 4_999 } }]);
    // The handling of the directory's failure itself throws: outside every arm, after the first read.
    const svc = w.build({
      directory: {
        stores: () => {
          throw new Error('scripted');
        },
        search: () => new Promise(() => {}),
      },
      log: ({ event }) => {
        if (event === 'directory_failed') throw new Error('log sink failed');
      },
    });
    const started = svc.start({ input: page('pasted'), origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    expect(w.run(started.searchRunId)?.status).toBe('failed');
    const [shop] = w.coverage(started.searchRunId).filter((s) => s.kind === 'store');
    expect(shop).toMatchObject({ completed: true, timedOut: false, verified: 1 });
  });

  it('a web search and a shop’s own search still under way are in the record, as timed out', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { hang: true, outcome: {} });
    w.webAnswers.set('Widget Pro Canada', { hang: true, outcome: {} });
    w.directoryStores = [{ storeId: 50, host: 'looking.example.ca', marketPrefix: '' }];
    w.directoryAnswers.set('looking.example.ca', { hang: true, report: { state: 'skipped' } });
    // The handling of the Catalog's failure throws, a second after the others were asked.
    const real = w.catalog();
    const search = async () => {
      await w.wait({ delayMs: SEC });
      throw new Error('broken');
    };
    const source = { search } as unknown as typeof real.source;
    const svc = w.build({
      catalog: { source, issuer: real.issuer },
      log: ({ event }) => {
        if (event === 'catalog_failed') throw new Error('log sink failed');
      },
    });
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    const row = w.run(started.searchRunId);
    expect(row).toMatchObject({ status: 'failed', cancelRequestedAt: null });
    expect(row?.result).toMatchObject({ code: 'crashed' });
    const sources = w.coverage(started.searchRunId);
    for (const kind of ['web_search', 'store']) {
      const open = sources.filter((s) => s.kind === kind);
      expect(open, kind).toMatchObject([{ ...OPEN, timedOut: true }]);
      expect(open[0], kind).not.toHaveProperty('stopped');
    }
  });
});
