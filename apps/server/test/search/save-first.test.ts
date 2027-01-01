// Points 1, 9 and 10 of P2-6a2: the run is saved before anything else (S§2.9), a run that crashes
// or whose process died says so, the search modules' own writes (store.ts, events.ts) wait at most
// 250 ms for the lock and never hold a transaction across an await, and the progress log is one
// numbered sequence.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabase, schema } from '@agentic-dasher/db';
import { foldStream, StreamEvent } from '@agentic-dasher/shared';
import type { UserSearchStart } from '@agentic-dasher/sources';
import { afterEach, describe, expect, it } from 'vitest';
import { CA, hits, PROFILE, SEC, World } from './harness.ts';

const PAGE = 'https://shop-a.example.ca/products/widget-pro';
const LEAD =
  'https://lead-shop.example.ca/products/widget-pro?variant=1&_gsid=abc&utm_source=shopify';

describe('save first, then research (S§2.9)', () => {
  let w: World;
  afterEach(() => w.dispose());

  it('writes the search_run row before any request, and issues a ticket only after it', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits('searxng:duckduckgo', PAGE) } });
    w.reads.set(PAGE, [{ read: { title: 'Widget Pro' } }]);
    w.catalogLeads([{ url: LEAD }]);
    const catalog = w.catalog();
    const atIssue: (string | undefined)[] = [];
    const issuer = {
      issue(start: UserSearchStart) {
        atIssue.push(w.run(Number(start.searchRunId))?.status);
        return catalog.issuer.issue(start);
      },
    };
    const svc = w.build({ catalog: { source: catalog.source, issuer } });
    const started = svc.start({ input: '  Widget   Pro ', origin: 'user' });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    // Saved at once, with what was typed (as typed), the market and the time.
    const row = w.run(started.searchRunId);
    expect(row).toMatchObject({
      input: '  Widget   Pro ',
      country: 'CA',
      currency: 'CAD',
      language: 'en',
      mode: 'fast',
      createdAt: w.clock.iso,
      endedAt: null,
    });
    expect(w.requests).toHaveLength(0);
    await w.finish(started.searchRunId);
    expect(w.requests.length).toBeGreaterThan(2);
    for (const r of w.requests) expect(r.savedRuns).toBe(1);
    expect(atIssue).toEqual(['running']);
    expect(w.run(started.searchRunId)?.status).toBe('completed');
  });

  it('refuses an input it cannot read, and a search with no market, before saving anything', () => {
    w = new World();
    const svc = w.build();
    expect(svc.start({ input: '   ', origin: 'user' })).toMatchObject({
      ok: false,
      code: 'invalid_input',
    });
    const none = w.build({ market: () => null });
    expect(none.start({ input: 'Widget', origin: 'user' })).toMatchObject({
      ok: false,
      code: 'market_not_set',
    });
    expect(w.db.orm.select().from(schema.searchRun).all()).toHaveLength(0);
  });

  it('a run whose pipeline throws ends failed, saying so, with its coverage', async () => {
    w = new World();
    // A step the pipeline reads outside every arm throws (since round 3 a directory that throws
    // is that arm's failure, not the run's).
    const svc = w.build({
      models: {
        get interpret(): never {
          throw new Error('disk I/O error');
        },
      },
    });
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    const row = w.run(started.searchRunId);
    expect(row?.status).toBe('failed');
    expect(row?.endedAt).not.toBeNull();
    expect(row?.result).toMatchObject({ kind: 'failed', code: 'crashed' });
    const events = w.events(started.searchRunId);
    expect(events.at(-1)).toMatchObject({ event: 'end', status: 'failed' });
  });

  it('a run its process left open is ended failed at the next start, with an end event', () => {
    w = new World();
    const at = w.clock.iso;
    const id = w.db.orm
      .insert(schema.searchRun)
      .values({
        profileId: PROFILE,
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
        createdAt: at,
        endedAt: null,
        cancelRequestedAt: null,
      })
      .returning()
      .get().id;
    const svc = w.build();
    expect(svc.recover()).toBe(1);
    const row = w.run(id);
    expect(row).toMatchObject({
      status: 'failed',
      result: { kind: 'failed', code: 'interrupted' },
    });
    expect(row?.endedAt).not.toBeNull();
    expect(w.events(id)).toEqual([
      { event: 'end', seq: 1, status: 'failed', coverage: { sources: [] } },
    ]);
    expect(svc.recover()).toBe(0);
  });
});

describe('the event loop (S§4.4: a write waits at most 250 ms for the lock)', () => {
  let w: World;
  afterEach(() => w.dispose());

  it('refuses a start as busy within the bound when another connection holds the lock', () => {
    w = new World();
    const svc = w.build();
    const other = openDatabase(w.tmp.file);
    try {
      other.exec('BEGIN IMMEDIATE');
      const t0 = performance.now();
      const started = svc.start({ input: 'Widget Pro', origin: 'user' });
      const waited = performance.now() - t0;
      expect(started).toMatchObject({ ok: false, code: 'busy' });
      expect(waited).toBeLessThan(2_000);
      other.exec('ROLLBACK');
    } finally {
      other.close();
    }
    expect(w.db.orm.select().from(schema.searchRun).all()).toHaveLength(0);
  });

  it('never makes a request inside a transaction', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits('searxng:duckduckgo', PAGE) } });
    w.reads.set(PAGE, [{ read: { title: 'Widget Pro' } }]);
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    expect(w.requests.length).toBeGreaterThan(0);
    expect(w.requests.filter((r) => r.inTransaction)).toEqual([]);
  });

  it('keeps events whose write met a locked database, and writes them in order later', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', {
      delayMs: 2 * SEC,
      outcome: { hits: hits('searxng:duckduckgo', PAGE) },
    });
    w.reads.set(PAGE, [{ read: { title: 'Widget Pro' } }]);
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    const other = openDatabase(w.tmp.file);
    other.exec('BEGIN IMMEDIATE');
    await w.advance(3 * SEC);
    other.exec('ROLLBACK');
    other.close();
    await w.finish(started.searchRunId);
    const events = w.events(started.searchRunId);
    expect(foldStream(events).ok).toBe(true);
    expect(events.at(-1)?.event).toBe('end');
  });
});

describe('the progress log (S§5.6, S§4.2 search_event)', () => {
  let w: World;
  afterEach(() => w.dispose());

  it('numbers events from 1 by 1, each a valid StreamEvent, end last with the coverage', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', {
      outcome: {
        hits: hits('searxng:duckduckgo', PAGE, 'https://shop-b.example.ca/products/widget-pro'),
      },
    });
    w.reads.set(PAGE, [{ read: { title: 'Widget Pro' } }]);
    w.reads.set('https://shop-b.example.ca/products/widget-pro', [{ fail: 'wall' }]);
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    const events = w.events(started.searchRunId);
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
    for (const e of events) expect(StreamEvent.safeParse(e).success).toBe(true);
    const folded = foldStream(events);
    if (!folded.ok) throw new Error(folded.error);
    const types = folded.blocks.map((b) => b.type);
    expect(types[0]).toBe('plan');
    expect(types).toContain('store_read');
    expect(types).toContain('candidate');
    expect(types).toContain('verdict');
    expect(types.at(-1)).toBe('coverage');
    const reads = folded.blocks.filter((b) => b.type === 'store_read');
    expect(reads.map((b) => b.state).sort()).toEqual(['priced', 'walled']);
    expect(folded.end).toMatchObject({ status: 'completed' });
    expect(folded.end?.coverage).toEqual(w.run(started.searchRunId)?.coverage);
    expect(svc.events(started.searchRunId)).toEqual(events);
    expect(svc.events(started.searchRunId, 3)).toEqual(events.slice(3));
  });

  it('writes search_event from one module only', () => {
    const dir = join(import.meta.dirname, '../../src');
    const writers: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const path = join(d, e.name);
        if (e.isDirectory()) walk(path);
        else if (/searchEvent\b/.test(readFileSync(path, 'utf8')))
          writers.push(
            path
              .slice(dir.length + 1)
              .split('\\')
              .join('/'),
          );
      }
    };
    walk(dir);
    expect(writers).toEqual(['search/events.ts']);
  });

  it('does not depend on the market after the run is saved', async () => {
    w = new World();
    let market: typeof CA | null = CA;
    const svc = w.build({ market: () => market });
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    market = null;
    await w.finish(started.searchRunId);
    expect(w.run(started.searchRunId)?.status).toBe('completed');
  });
});
