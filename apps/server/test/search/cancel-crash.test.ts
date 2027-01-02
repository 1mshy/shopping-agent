// P2-W4a: a search that crashes, or whose process dies, in the middle of a cancel. It ends `failed`
// once, never as cancelled: what a cancelled search stores (its ranked partial result) is not there.
import { foldStream } from '@agentic-dasher/shared';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelSteps } from '../../src/search/types.ts';
import { hits, SEC, World } from './harness.ts';

const ENGINE = 'searxng:duckduckgo';
const page = (host: string) => `https://${host}.example.ca/products/widget-pro`;
const OPEN = { attempted: true, completed: false, timedOut: false };

describe('a crash during a cancel', () => {
  let w: World;
  afterEach(() => w.dispose());

  const of = (id: number, host: string) =>
    w.coverage(id).find((s) => s.host === `${host}.example.ca`);

  /** A search with one shop read, one that refused and one still being read, cancelled at 2 s. */
  async function cancelled(extra: Parameters<World['build']>[0]) {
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
    const at = w.clock.iso;
    expect(svc.cancel(started.searchRunId)).toEqual({ ok: true, status: 'running' });
    return { svc, id: started.searchRunId, at };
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
    expect(svc.cancel(id)).toEqual({ ok: false, status: 'failed' });
    expect(svc.recover()).toBe(0);
    expect(w.run(id)).toEqual(row);
  });

  it('the process dies before the end is stored: the next start ends it failed, once', async () => {
    // The cancel waits for the model run's own end, which never comes: the process dies there.
    const { id } = await cancelled({ modelsFor: () => ({ end: () => new Promise(() => {}) }) });
    await w.advance(SEC);
    // The cancel is known to the process alone until the end is stored.
    expect(w.run(id)).toMatchObject({ status: 'running', endedAt: null, cancelRequestedAt: null });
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
    expect(folded.ok && folded.end?.status).toBe('failed');
    expect(next.cancel(id)).toEqual({ ok: false, status: 'failed' });
    expect(next.recover()).toBe(0);
    expect(w.run(id)).toEqual(row);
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
