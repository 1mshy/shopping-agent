// Point 5 of P2-6a2: one deadline (40 s) and one AbortSignal reach every fan-out arm and every
// read; an arm that hangs and ignores the signal cannot hold the run past the deadline; a read's
// result reaches the coverage record before the run is cut; a cancelled or timed-out run ranks and
// saves what it has; no request starts after a cancel. Then the same over random interleavings.
import { schema } from '@agentic-dasher/db';
import { type Fetcher, TIMEOUT_CODE } from '@agentic-dasher/fetch';
import { type FetchOutcome, foldStream } from '@agentic-dasher/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { hits, SEC, World } from './harness.ts';

const ENGINE = 'searxng:duckduckgo';
const page = (host: string) => `https://${host}.example.ca/products/widget-pro`;

const TIMED_OUT = { kind: 'network_error', rung: 'http', code: TIMEOUT_CODE } as const;
const NO_TURN = { kind: 'refused_by_policy', rung: 'http', reason: 'host_limit' } as const;

type Sources = { sources: Record<string, unknown>[] };

describe('the shared deadline and cancel (S§5.6)', () => {
  let w: World;
  afterEach(() => w.dispose());

  it('passes one signal and one deadline to every arm and every read', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('a'), page('b')) } });
    w.directoryStores = [{ storeId: 99, host: 'dir.example.ca', marketPrefix: '' }];
    w.directoryAnswers.set('dir.example.ca', {
      report: { state: 'answered', urls: [page('dir')] },
    });
    w.catalogLeads([{ url: `${page('lead')}?_gsid=1` }]);
    const svc = w.build({ catalog: w.catalog() });
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    const deadline = Date.parse('2026-12-08T10:00:00.000Z') + 40 * SEC;
    // One signal everywhere; the Catalog source ties its own request's signal to it.
    const own = w.requests.filter((r) => r.url !== 'catalog');
    expect(new Set(own.map((r) => r.signal)).size).toBe(1);
    expect(own[0]?.signal.aborted).toBe(true);
    // The web search and the Catalog are given the deadline less a margin for their own report.
    for (const r of w.requests) expect(r.deadline).toBeLessThanOrEqual(deadline);
    const reads = w.requests.filter((r) => r.url.startsWith('https://'));
    expect(reads.length).toBe(4);
    for (const r of reads) expect(r.deadline).toBe(deadline);
  });

  it("a cancel reaches the Catalog's request through the run's signal", async () => {
    w = new World();
    w.catalogLeads([{ url: `${page('lead')}?_gsid=1` }]);
    w.catalogTiming = { hang: true };
    const svc = w.build({ catalog: w.catalog() });
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.advance(SEC);
    const sent = w.catalogSent[0];
    expect(sent?.signal.aborted).toBe(false);
    svc.cancel(started.searchRunId);
    await w.finish(started.searchRunId);
    expect(sent?.signal.aborted).toBe(true);
    expect(w.run(started.searchRunId)?.status).toBe('cancelled');
    expect(w.coverage(started.searchRunId).find((s) => s.kind === 'catalog')).toMatchObject({
      attempted: true,
      completed: false,
      timedOut: false,
      stopped: true,
    });
  });

  // P2-W3b: a cancel said of every shop it cut that it was checked and that it had timed out.
  describe('a cancel tells what was read from what it stopped', () => {
    const DONE = { attempted: true, completed: true, timedOut: false };
    const OPEN = { attempted: true, completed: false, timedOut: false };
    /** A search with every kind of end, cut at 10 s by a cancel or at 40 s by the deadline. */
    async function searched(by: 'cancel' | 'deadline') {
      w = new World();
      const hosts = ['priced', 'silent', 'refused', 'late', 'slow', 'broke', 'heavy'];
      w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, ...hosts.map(page)) } });
      w.webAnswers.set('Widget Pro Canada', { hang: true, outcome: {} });
      w.reads.set(page('priced'), [{ read: { title: 'Widget Pro', sticker: 4_999 } }]);
      w.reads.set(page('silent'), [{ fail: 'no_price' }]);
      w.reads.set(page('refused'), [{ fail: 'wall' }]);
      w.reads.set(page('late'), [{ fail: 'timeout' }]);
      w.reads.set(page('slow'), [{ hang: true, read: {} }]);
      w.reads.set(page('broke'), [{ fail: 'network' }]);
      w.reads.set(page('heavy'), [{ fail: 'too_much_work' }]);
      w.directoryStores = ['looking', 'cached', 'failing'].map((h, i) => ({
        storeId: 50 + i,
        host: `${h}.example.ca`,
        marketPrefix: '',
      }));
      w.directoryAnswers.set('looking.example.ca', { hang: true, report: { state: 'skipped' } });
      // Asks the shop nothing, so the cut finds nothing to stop there.
      w.directoryAnswers.set('cached.example.ca', {
        hang: true,
        silent: true,
        report: { state: 'skipped' },
      });
      w.directoryAnswers.set('failing.example.ca', { report: { state: 'failed', walled: false } });
      w.catalogTiming = { hang: true };
      const svc = w.build({ catalog: w.catalog(), limits: { readsPerSearch: 7 } });
      const started = svc.start({ input: 'Widget Pro', origin: 'user' });
      if (!started.ok) throw new Error('not started');
      await w.advance(10 * SEC);
      if (by === 'cancel') svc.cancel(started.searchRunId);
      await w.finish(started.searchRunId);
      expect(w.logs).toEqual([]);
      return w.coverage(started.searchRunId);
    }
    const of = (sources: Record<string, unknown>[], host: string) =>
      sources.find((s) => s.host === `${host}.example.ca`);

    it('each shop is done, failed, or stopped, and nothing it stopped timed out', async () => {
      const sources = await searched('cancel');
      expect(of(sources, 'priced')).toMatchObject({ ...DONE, verified: 1 });
      expect(of(sources, 'silent')).toMatchObject(DONE);
      expect(of(sources, 'refused')).toMatchObject({ ...OPEN, walled: true });
      // It did time out, before the cancel.
      expect(of(sources, 'late')).toMatchObject({ ...OPEN, timedOut: true });
      expect(of(sources, 'slow')).toMatchObject({ ...OPEN, stopped: true });
      expect(of(sources, 'looking')).toMatchObject({ ...OPEN, stopped: true });
      expect(of(sources, 'cached')).toMatchObject({ attempted: false });
      const stopped = sources.filter((s) => s.stopped === true);
      expect(stopped.map((s) => s.host ?? s.engine ?? s.kind)).toEqual([
        'catalog',
        'web-search',
        'looking.example.ca',
        'slow.example.ca',
      ]);
    });

    // P2-W4a: the deadline timed out every shop that had failed by then, though it had answered.
    it('at the deadline only what was under way is timed out, and nothing is stopped', async () => {
      const sources = await searched('deadline');
      for (const host of ['slow', 'looking', 'late']) {
        expect(of(sources, host), host).toMatchObject({ ...OPEN, timedOut: true });
      }
      expect(of(sources, 'refused')).toMatchObject({ ...OPEN, walled: true });
      expect(of(sources, 'late')).toMatchObject({ readFailures: ['timed_out'] });
      expect(of(sources, 'broke')).toMatchObject({ ...OPEN, readFailures: ['network_error'] });
      expect(of(sources, 'heavy')).toMatchObject({ ...OPEN, readFailures: ['too_much_work'] });
      expect(of(sources, 'priced')).toMatchObject({ ...DONE, verified: 1 });
      expect(of(sources, 'silent')).toMatchObject(DONE);
      expect(of(sources, 'failing')).toMatchObject(OPEN);
      expect(sources.find((s) => s.kind === 'catalog')).toMatchObject({ timedOut: true });
      for (const s of sources) expect(s).not.toHaveProperty('stopped');
    });

    // P2-W4a: a shop's own search reports no cause, so the run reads it from what the shop answered.
    it.each<[string, number, FetchOutcome, boolean, { walled?: true; backOff?: true }?]>([
      ['a request that gave up early', 5 * SEC, TIMED_OUT, true],
      ['a request cut a hair before the deadline', 40 * SEC - 1, TIMED_OUT, true],
      ['a turn at the host that never came', 40 * SEC - 1, NO_TURN, true],
      ['a turn refused early', 5 * SEC, NO_TURN, false],
      ['a server error, however late', 40 * SEC - 1, { kind: 'server_error', rung: 'http' }, false],
      ['a wall, and a request cut by the time', 40 * SEC - 1, TIMED_OUT, false, { walled: true }],
      ['a host closed after a wall', 40 * SEC - 1, NO_TURN, false, { backOff: true }],
    ])('a directory shop: %s (%i ms)', async (_, at, outcome, timedOut, more = {}) => {
      const { walled = false, backOff = false } = more;
      w = new World();
      w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('slow')) } });
      w.reads.set(page('slow'), [{ hang: true, read: {} }]);
      w.directoryStores = [{ storeId: 50, host: 'dir.example.ca', marketPrefix: '' }];
      w.directoryAnswers.set('dir.example.ca', { report: { state: 'failed', walled } });
      const fetcher: Fetcher = {
        get: async (request) => {
          const seen = await w.fetcher.get(request);
          if (!request.url.startsWith('directory:')) return seen;
          await w.wait({ delayMs: at });
          return { ...seen, outcome, ...(backOff ? { closedBy: 'back_off' } : {}) };
        },
      };
      const started = w.build({ fetcher }).start({ input: 'Widget Pro', origin: 'user' });
      if (!started.ok) throw new Error('not started');
      await w.finish(started.searchRunId);
      const sources = w.coverage(started.searchRunId);
      expect(of(sources, 'dir')).toMatchObject({ ...OPEN, timedOut, walled });
      expect(of(sources, 'slow')).toMatchObject({ ...OPEN, timedOut: true });
    });

    it('a web search and a Catalog that had failed by then are not stopped', async () => {
      w = new World();
      w.directoryStores = [{ storeId: 50, host: 'looking.example.ca', marketPrefix: '' }];
      w.directoryAnswers.set('looking.example.ca', { hang: true, report: { state: 'skipped' } });
      const search = async () => {
        throw new Error('broken');
      };
      const real = w.catalog();
      const source = { search } as unknown as typeof real.source;
      const catalog = { source, issuer: real.issuer };
      const svc = w.build({ webSearch: { search }, catalog });
      const started = svc.start({ input: 'Widget Pro', origin: 'user' });
      if (!started.ok) throw new Error('not started');
      await w.advance(5 * SEC);
      svc.cancel(started.searchRunId);
      await w.finish(started.searchRunId);
      const sources = w.coverage(started.searchRunId);
      expect(of(sources, 'looking')).toMatchObject({ ...OPEN, stopped: true });
      for (const kind of ['web_search', 'catalog']) {
        const failed = sources.filter((s) => s.kind === kind);
        expect(failed, kind).toMatchObject([OPEN]);
        expect(failed[0], kind).not.toHaveProperty('stopped');
      }
    });

    it('a cancel once every shop had answered stops none of them', async () => {
      w = new World();
      w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('a')) } });
      w.reads.set(page('a'), [{ read: { title: 'Widget Pro', sticker: 4_999 } }]);
      const svc = w.build({ models: { summarise: () => new Promise(() => {}) } });
      const started = svc.start({ input: 'Widget Pro', origin: 'user' });
      if (!started.ok) throw new Error('not started');
      await w.advance(5 * SEC);
      svc.cancel(started.searchRunId);
      await w.finish(started.searchRunId);
      expect(w.run(started.searchRunId)?.status).toBe('cancelled');
      const sources = w.coverage(started.searchRunId);
      expect(of(sources, 'a')).toMatchObject(DONE);
      for (const s of sources) {
        expect(s).toMatchObject({ timedOut: false });
        expect(s).not.toHaveProperty('stopped');
      }
    });
  });

  it('ends at the deadline when an arm hangs and ignores the signal, with what it read', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('a')) } });
    w.webAnswers.set('Widget Pro Canada', { hang: true, outcome: {} });
    w.reads.set(page('a'), [{ read: { title: 'Widget Pro', sticker: 4_999 } }]);
    w.directoryStores = [{ storeId: 7, host: 'slow.example.ca', marketPrefix: '' }];
    w.directoryAnswers.set('slow.example.ca', { hang: true, report: { state: 'skipped' } });
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.advance(39 * SEC);
    expect(w.run(started.searchRunId)?.status).toBe('running');
    await w.advance(2 * SEC);
    await svc.settled(started.searchRunId);
    const row = w.run(started.searchRunId);
    expect(row?.status).toBe('completed');
    const coverage = row?.coverage as Sources;
    expect(coverage.sources.find((s) => s.host === 'slow.example.ca')).toMatchObject({
      attempted: true,
      completed: false,
      timedOut: true,
    });
    expect(coverage.sources.find((s) => s.host === 'a.example.ca')).toMatchObject({
      completed: true,
      verified: 1,
    });
    expect(row?.result).toMatchObject({ kind: 'ranked' });
    expect(JSON.stringify(row?.result)).toContain('"amountMinor":4999');
  });

  it('cuts a read that hangs at the deadline and keeps the reads that finished', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('a'), page('b')) } });
    w.reads.set(page('a'), [{ delayMs: 39_900, read: { title: 'Widget Pro' } }]);
    w.reads.set(page('b'), [{ hang: true, read: { title: 'Widget Pro' } }]);
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    const coverage = w.run(started.searchRunId)?.coverage as Sources;
    expect(coverage.sources.find((s) => s.host === 'a.example.ca')).toMatchObject({ verified: 1 });
    expect(coverage.sources.find((s) => s.host === 'b.example.ca')).toMatchObject({
      attempted: true,
      timedOut: true,
      verified: 0,
    });
    expect(w.clock.ms - Date.parse('2026-12-08T10:00:00.000Z')).toBeLessThanOrEqual(42 * SEC);
  });

  it('a cancel ends the run cancelled with its partial evidence, and no request starts after it', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', {
      outcome: { hits: hits(ENGINE, page('a'), page('b'), page('c'), page('d'), page('e')) },
    });
    w.reads.set(page('a'), [{ read: { title: 'Widget Pro', sticker: 1_000 } }]);
    for (const h of ['b', 'c', 'd', 'e']) w.reads.set(page(h), [{ delayMs: 5 * SEC, read: {} }]);
    const svc = w.build({ limits: { readsPerSearch: 2 } });
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.advance(2 * SEC);
    const before = w.requests.length;
    expect(svc.cancel(started.searchRunId)).toMatchObject({ ok: true });
    await w.finish(started.searchRunId);
    expect(w.requests.slice(before)).toEqual([]);
    expect(w.requests.filter((r) => r.afterAbort)).toEqual([]);
    const row = w.run(started.searchRunId);
    expect(row?.status).toBe('cancelled');
    expect(row?.cancelRequestedAt).not.toBeNull();
    expect(JSON.stringify(row?.result)).toContain('"amountMinor":1000');
    const folded = foldStream(w.events(started.searchRunId));
    expect(folded.ok && folded.end?.status).toBe('cancelled');
  });

  it('a read already under way starts no further request after a cancel', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('a')) } });
    // The read's second request comes 5 s in, ignoring the signal; the cancel comes at 2 s.
    w.reads.set(page('a'), [{ delayMs: 5 * SEC, again: true, read: { title: 'Widget Pro' } }]);
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.advance(2 * SEC);
    svc.cancel(started.searchRunId);
    await w.finish(started.searchRunId);
    await w.advance(10 * SEC);
    expect(w.requests.map((r) => r.url)).not.toContain(`${page('a')}#page`);
    expect(w.requests.filter((r) => r.afterAbort)).toEqual([]);
  });

  it('a cancel of a run still queued ends it with no request at all', async () => {
    w = new World();
    w.webAnswers.set('first', { hang: true, outcome: {} });
    const svc = w.build({ limits: { maxSearches: 1 } });
    const first = svc.start({ input: 'first', origin: 'user' });
    const second = svc.start({ input: 'second', origin: 'user' });
    if (!first.ok || !second.ok) throw new Error('not started');
    expect(second.status).toBe('queued');
    svc.cancel(second.searchRunId);
    await w.finish(second.searchRunId);
    expect(w.run(second.searchRunId)?.status).toBe('cancelled');
    expect(w.requests.filter((r) => r.url.includes('second'))).toEqual([]);
    await w.finish(first.searchRunId);
  });
});

/** A small seeded generator (mulberry32), so a failing seed can be replayed. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

describe('random interleavings of arms, reads, failures, a cancel and the deadline', () => {
  it('never starts a request after a cancel, never loses a finished read, always ends saved', async () => {
    for (let seed = 1; seed <= 40; seed++) {
      const r = rng(seed);
      const w = new World();
      try {
        const timing = () =>
          r() < 0.1 ? { hang: true as const } : { delayMs: Math.floor(r() * 50 * SEC) };
        const hosts = Array.from({ length: 1 + Math.floor(r() * 8) }, (_, i) => `h${i}`);
        w.webAnswers.set('Widget Pro', {
          ...timing(),
          outcome: { hits: hits(ENGINE, ...hosts.map(page)) },
        });
        w.webAnswers.set('Widget Pro Canada', { ...timing(), outcome: {} });
        for (const h of hosts) {
          const kind = r();
          w.reads.set(page(h), [
            kind < 0.15
              ? { ...timing(), fail: 'wall' }
              : kind < 0.25
                ? { ...timing(), throws: true }
                : {
                    ...timing(),
                    read: { title: 'Widget Pro', sticker: 1_000 + Math.floor(r() * 9_000) },
                  },
          ]);
        }
        w.directoryStores = [{ storeId: 5, host: 'dir.example.ca', marketPrefix: '' }];
        w.directoryAnswers.set('dir.example.ca', {
          ...timing(),
          report:
            r() < 0.5
              ? { state: 'answered', urls: [page('dir')] }
              : { state: 'failed', walled: r() < 0.5 },
        });
        w.reads.set(page('dir'), [{ ...timing(), read: { title: 'Widget Pro' } }]);
        w.catalogLeads([{ url: `${page('lead')}?_gsid=x` }]);
        w.catalogTiming = timing();
        w.reads.set(page('lead'), [{ ...timing(), read: { title: 'Widget Pro' } }]);
        // Which reads finished, as the reader saw them, and when.
        const finished: { host: string; at: number }[] = [];
        const original = w.readListing;
        w.readListing = async (...args) => {
          const out = await original(...args);
          finished.push({ host: new URL(args[0].url).hostname, at: w.clock.ms });
          return out;
        };
        const svc = w.build({
          catalog: r() < 0.7 ? w.catalog() : null,
          limits: { readsPerSearch: 1 + Math.floor(r() * 4) },
        });
        const started = svc.start({ input: 'Widget Pro', origin: 'user' });
        if (!started.ok) throw new Error('not started');
        const cancelAt = r() < 0.5 ? Math.floor(r() * 45 * SEC) : null;
        let cancelledAt: number | null = null;
        if (cancelAt !== null) {
          await w.advance(cancelAt);
          cancelledAt = w.clock.ms;
          svc.cancel(started.searchRunId);
        }
        await w.finish(started.searchRunId);
        const row = w.run(started.searchRunId);
        expect(['completed', 'cancelled', 'failed'], `seed ${seed}`).toContain(row?.status);
        expect(row?.endedAt, `seed ${seed}`).not.toBeNull();
        const folded = foldStream(w.events(started.searchRunId));
        expect(folded.ok && folded.end?.status, `seed ${seed}`).toBe(row?.status);
        if (cancelledAt !== null) {
          expect(
            w.requests.filter((q) => q.at > cancelledAt || q.afterAbort),
            `seed ${seed}`,
          ).toEqual([]);
        }
        // P2-W3b: only a cancel stops a source, and a search it ended timed none out by itself.
        const sources = w.coverage(started.searchRunId);
        const marked = (key: string) => sources.filter((s) => s[key] === true);
        if (row?.status === 'cancelled') expect(marked('timedOut'), `seed ${seed}`).toEqual([]);
        else expect(marked('stopped'), `seed ${seed}`).toEqual([]);
        // Every read the pipeline got back before the cut is in the record, under its store.
        const cut = Math.min(
          cancelledAt ?? Number.POSITIVE_INFINITY,
          Date.parse('2026-12-08T10:00:40.000Z'),
        );
        const coverage = row?.coverage as Sources;
        for (const f of finished.filter((x) => x.at < cut)) {
          const store = coverage.sources.find((s) => s.host === f.host) as
            | { foundUnverified: number; verified: number }
            | undefined;
          expect(store, `seed ${seed} ${f.host}`).toBeDefined();
          expect(
            (store?.foundUnverified ?? 0) + (store?.verified ?? 0),
            `seed ${seed} ${f.host}`,
          ).toBe(1);
          // P2-W4a: such a shop's one read had ended, so the deadline timed nothing out there.
          if (f.host !== 'dir.example.ca') {
            expect(store, `seed ${seed} ${f.host}`).toMatchObject({ timedOut: false });
          }
        }
      } finally {
        w.dispose();
      }
    }
  }, 120_000);
});

describe('the final status and the cancel door (fix round 1, finding 5)', () => {
  let w: World;
  afterEach(() => w.dispose());

  it('a cancel while the judge runs ends the run cancelled', async () => {
    w = new World();
    const B = 'https://b.example.ca/products/acme-zx100-case';
    w.webAnswers.set('Acme ZX100', { outcome: { hits: hits(ENGINE, B) } });
    w.reads.set(B, [
      {
        read: {
          title: 'Case for Acme ZX100',
          identifiers: { brand: 'Acme', mpn: 'ZX100', gtin: null, sku: null, externalId: null },
          sticker: 900,
        },
      },
    ]);
    let judged = 0;
    const svc = w.build({
      models: {
        judge: () => {
          judged += 1;
          return new Promise(() => {});
        },
      },
    });
    const started = svc.start({ input: 'Acme ZX100', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    for (let i = 0; i < 20 && judged === 0; i++) await w.advance(100);
    expect(judged).toBe(1);
    svc.cancel(started.searchRunId);
    await w.finish(started.searchRunId);
    const row = w.run(started.searchRunId);
    expect(row?.status).toBe('cancelled');
    expect(row?.cancelRequestedAt).not.toBeNull();
    const folded = foldStream(w.events(started.searchRunId));
    expect(folded.ok && folded.end?.status).toBe('cancelled');
  });

  it('a cancel in the same tick as the start ends the run cancelled, having asked nothing', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('a')) } });
    w.reads.set(page('a'), [{ read: { title: 'Widget Pro', sticker: 1_000 } }]);
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    expect(svc.cancel(started.searchRunId)).toMatchObject({ ok: true });
    await w.finish(started.searchRunId);
    expect(w.requests).toEqual([]);
    expect(w.webCalls).toEqual([]);
    const row = w.run(started.searchRunId);
    expect(row?.status).toBe('cancelled');
    expect(row?.result).toEqual({ kind: 'not_started' });
  });

  it('a second cancel of a queued run answers cancelled', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { hang: true, outcome: {} });
    const svc = w.build({ limits: { maxSearches: 1 } });
    const first = svc.start({ input: 'Widget Pro', origin: 'user' });
    const second = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!first.ok || !second.ok) throw new Error('not started');
    expect(second.status).toBe('queued');
    expect(svc.cancel(second.searchRunId).status).toBe('cancelled');
    expect(svc.cancel(second.searchRunId).status).toBe('cancelled');
    await w.finish(second.searchRunId);
    expect(svc.cancel(second.searchRunId).status).toBe('cancelled');
    svc.cancel(first.searchRunId);
    await w.finish(first.searchRunId);
  });

  it('refuses a start during stop, and stop resolves only when no run is live', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { delayMs: 5 * SEC, outcome: {} });
    const svc = w.build({ limits: { maxSearches: 1 } });
    const a = svc.start({ input: 'Widget Pro', origin: 'user' });
    const b = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!a.ok || !b.ok) throw new Error('not started');
    await w.advance(SEC);
    let stopped = false;
    const stopping = svc.stop().then(() => {
      stopped = true;
    });
    expect(svc.start({ input: 'Widget Pro', origin: 'user' })).toMatchObject({
      ok: false,
      code: 'busy',
    });
    for (let i = 0; i < 20 && !stopped; i++) await w.advance(SEC);
    await stopping;
    for (const id of [a.searchRunId, b.searchRunId]) {
      expect(w.run(id)?.endedAt, `run ${id}`).not.toBeNull();
    }
    expect(w.db.orm.select().from(schema.searchRun).all()).toHaveLength(2);
  });
});

describe('the moment a run is decided (fix round 2)', () => {
  let w: World;
  afterEach(() => w.dispose());

  it('a cancel after the pipeline returned and before the first end attempt ends the run cancelled', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('a')) } });
    w.reads.set(page('a'), [{ read: { title: 'Widget Pro', sticker: 1_000 } }]);
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    // The coverage block is the pipeline's last write; its status is read just after it. A cancel
    // queued from inside that write runs after the pipeline decided `completed`, and before the
    // service first tries the end.
    const answers: unknown[] = [];
    (
      w.db.orm as unknown as { $client: { function(n: string, f: () => number): void } }
    ).$client.function('gap_hook', () => {
      queueMicrotask(() => answers.push(svc.cancel(started.searchRunId)));
      return 0;
    });
    w.exec(`CREATE TEMP TRIGGER gap AFTER INSERT ON search_event
      WHEN json_extract(NEW.payload_json, '$.block.type') = 'coverage' BEGIN SELECT gap_hook(); END`);
    await w.finish(started.searchRunId);
    expect(answers).toEqual([{ ok: true, status: 'running' }]);
    const row = w.run(started.searchRunId);
    expect(row?.status).toBe('cancelled');
    expect(row?.cancelRequestedAt).not.toBeNull();
    const folded = foldStream(w.events(started.searchRunId));
    expect(folded.ok && folded.end?.status).toBe('cancelled');
  });

  it('a cancel once the end is being written answers the decided status and records nothing', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', {
      delayMs: 2 * SEC,
      outcome: { hits: hits(ENGINE, page('a')) },
    });
    w.reads.set(page('a'), [{ read: { title: 'Widget Pro', sticker: 1_000 } }]);
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.advance(SEC);
    w.readOnly(true);
    await w.advance(5 * SEC);
    expect(svc.cancel(started.searchRunId)).toEqual({ ok: false, status: 'completed' });
    w.readOnly(false);
    await w.finish(started.searchRunId);
    const row = w.run(started.searchRunId);
    expect(row?.status).toBe('completed');
    expect(row?.cancelRequestedAt).toBeNull();
  });
});
