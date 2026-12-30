// Points 7, 8 and 12 of P2-6a2: an honest coverage record (S§2.8), the invariants of S§2 on the
// search path (prices are integer minor units in their listing's currency, never converted or
// defaulted; ranking is code; unknown is a value), and the bounds on how much runs at once.
import { schema } from '@agentic-dasher/db';
import { CoverageRecord } from '@agentic-dasher/shared';
import {
  createWebSearch,
  memoryBucketStore,
  memoryQueryCache,
  memoryRediscoveryLedger,
} from '@agentic-dasher/sources';
import { afterEach, describe, expect, it } from 'vitest';
import { soundCoverage } from '../../src/search/pipeline.ts';
import { insertStore } from '../sweep/harness.ts';
import { hits, SEC, World } from './harness.ts';

const ENGINE = 'searxng:duckduckgo';
const page = (host: string) => `https://${host}.example.ca/products/widget-pro`;
type Source = Record<string, unknown>;

describe('what the schema refuses of a record (P2-V3-f1, P2-V3-f2)', () => {
  const asked = {
    enabled: true,
    attempted: true,
    completed: true,
    walled: false,
    timedOut: false,
    foundUnverified: 1,
    verified: 2,
  };
  const dropped = {
    not_a_link: 0,
    duplicate: 1,
    denied_host: 0,
    not_a_product_page: 0,
    per_host_cap: 0,
    host_cap: 0,
  };
  const offers = {
    other_currency: 1,
    no_link: 0,
    no_title: 0,
    duplicate: 0,
    over_cap: 0,
    malformed: 0,
    not_a_link: 0,
    per_host_cap: 0,
  };
  const answer = { asked: 20, products: 4, total: 20, offers: 4, dropped: offers, handedOn: 3 };
  const catalog = { kind: 'catalog', ...asked } as const;
  const web = { kind: 'web_search', engine: 'duckduckgo', ...asked } as const;
  const open = {
    kind: 'store',
    host: 'a.example.ca',
    storeId: 1,
    ...asked,
    completed: false,
  } as const;
  const shut = { ...open, host: 'b.example.ca', completed: true } as const;
  const whole: CoverageRecord = {
    sources: [
      { ...catalog, answer },
      { ...web, droppedHits: dropped },
      { ...open, readFailures: ['empty'] },
      shut,
    ],
    modelSteps: [{ step: 'judge', ended: 'cut' }],
  };
  const sound = (record: CoverageRecord) => {
    const parts: string[] = [];
    const kept = soundCoverage(record, (part) => parts.push(part));
    return { kept, parts };
  };

  it('leaves a record the schema takes as it is', () => {
    expect(sound(whole)).toStrictEqual({ kept: whole, parts: [] });
    expect(sound({ sources: [shut] })).toEqual({ kept: { sources: [shut] }, parts: [] });
    expect(sound({ sources: [] })).toEqual({ kept: { sources: [] }, parts: [] });
  });

  it('leaves out that part alone, says which, and the schema takes the rest', () => {
    const [ofCatalog, ofWeb, ofOpen, ofShut] = whole.sources as [never, never, never, never];
    const lost = { step: 'judge', ended: 'cut' } as const;
    const cases: [string, CoverageRecord, CoverageRecord][] = [
      [
        'answer',
        { ...whole, sources: [{ ...catalog, answer: { ...answer, handedOn: 4 } }, ofWeb, ofOpen] },
        { ...whole, sources: [catalog, ofWeb, ofOpen] },
      ],
      [
        'droppedHits',
        {
          ...whole,
          sources: [ofCatalog, { ...web, droppedHits: { ...dropped, host_cap: -1 } }, ofOpen],
        },
        { ...whole, sources: [ofCatalog, web, ofOpen] },
      ],
      [
        // A store that completed has no failed read.
        'readFailures',
        { ...whole, sources: [ofCatalog, { ...shut, readFailures: ['empty'] }, ofOpen] },
        { ...whole, sources: [ofCatalog, ofShut, ofOpen] },
      ],
      ['modelSteps', { ...whole, modelSteps: [lost, lost] }, { sources: whole.sources }],
    ];
    for (const [part, refused, left] of cases) {
      expect(CoverageRecord.safeParse(refused).success, part).toBe(false);
      expect(sound(refused), part).toStrictEqual({ kept: left, parts: [part] });
      expect(CoverageRecord.safeParse(left).success, part).toBe(true);
    }
  });

  it('leaves out a source with a required field refused, says how many, and blames no part', () => {
    const [ofCatalog, ofWeb, ofOpen, ofShut] = whole.sources as [never, never, never, never];
    const minus = { foundUnverified: -1 };
    const cases: [string, CoverageRecord['sources'], CoverageRecord['sources']][] = [
      ['a store', [ofCatalog, ofWeb, ofOpen, { ...shut, ...minus }], [ofCatalog, ofWeb, ofOpen]],
      // Its optional part is sound, and is not named.
      ['beside a sound part', [{ ...catalog, answer, ...minus }, ofWeb, ofShut], [ofWeb, ofShut]],
      [
        'beside a refused part',
        [{ ...catalog, answer: { ...answer, handedOn: 4 }, ...minus }, ofWeb, ofShut],
        [ofWeb, ofShut],
      ],
      ['of no kind', [{ ...shut, kind: 'shop' } as never, ofShut], [ofShut]],
      ['named twice', [ofCatalog, ofShut, { ...shut, verified: 0 }], [ofCatalog, ofShut]],
    ];
    for (const [name, sources, left] of cases) {
      const refused = { ...whole, sources };
      expect(CoverageRecord.safeParse(refused).success, name).toBe(false);
      const kept = { ...whole, sources: left, sourcesLeftOut: 1 };
      expect(sound(refused), name).toStrictEqual({ kept, parts: [] });
      expect(CoverageRecord.safeParse(kept).success, name).toBe(true);
    }
    const none = sound({
      sources: [
        { ...shut, ...minus },
        { ...open, ...minus },
      ],
    });
    expect(none).toStrictEqual({ kept: { sources: [], sourcesLeftOut: 2 }, parts: [] });
  });

  it('leaves out engines, the last first, when there are more sources than it holds', () => {
    const engines = Array.from({ length: 498 }, (_, i) => ({ ...web, engine: `e${i}` }));
    const others = [open, shut, { kind: 'marketplace', adapterId: 'kijiji', ...asked } as const];
    const { kept, parts } = sound({ sources: [catalog, ...engines, ...others] });
    expect(kept).toStrictEqual({
      sources: [catalog, ...engines.slice(0, 496), ...others],
      sourcesLeftOut: 2,
    });
    expect(parts).toEqual([]);
    expect(CoverageRecord.safeParse(kept).success).toBe(true);
  });
});

describe('a search whose web answers name very many engines (P2-V3-f2)', () => {
  let w: World;
  afterEach(() => w.dispose());
  const names = (n: number, of: string) => Array.from({ length: n }, (_, i) => `${of}${i}`);

  it.each([486, 495])('ends, with every shop in its record, at %i of them', async (n) => {
    w = new World();
    const engines = ['duckduckgo', ...names(n - 1, 'e')].map((e) => ({
      ...{ engine: `searxng:${e}`, provider: 'searxng', status: 'answered' as const },
      ...{ reason: null, hits: 1, backoffUntil: null },
    }));
    w.webAnswers.set('Widget Pro', {
      outcome: { hits: hits(ENGINE, page('a'), page('b')), engines },
    });
    const svc = w.build({ catalog: null });
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    const id = started.searchRunId;
    await w.finish(id);
    expect(w.run(id)?.status).toBe('completed');
    const record = CoverageRecord.parse(w.run(id)?.coverage);
    // Beside the engines: the Catalog, two shops, seven marketplaces.
    const over = Math.max(0, n + 10 - 500);
    expect(record.sources).toHaveLength(n + 10 - over);
    expect(record.sources.filter((s) => s.kind === 'store')).toHaveLength(2);
    expect(record.sources.filter((s) => s.kind === 'marketplace')).toHaveLength(7);
    expect(record.sourcesLeftOut).toBe(over || undefined);
    expect(w.logs.filter((l) => l.event.startsWith('coverage_'))).toEqual(
      over === 0
        ? []
        : [{ level: 'error', event: 'coverage_sources_left_out', searchRunId: id, count: over }],
    );
  });

  it('leaves out no shop when every arm gives as many as it can', async () => {
    w = new World();
    const shops = { web: names(40, 'web'), lead: names(100, 'lead'), known: names(15, 'known') };
    w.catalogLeads(shops.lead.map((h) => ({ url: page(h) })));
    w.directoryStores = shops.known.map((h, i) => ({
      ...{ storeId: i + 1, host: `${h}.example.ca`, marketPrefix: '' },
    }));
    for (const h of shops.known) {
      const urls = [page(`${h}-x`), page(`${h}-y`)];
      w.directoryAnswers.set(`${h}.example.ca`, { report: { state: 'answered', urls } });
    }
    let asked = 0;
    const webSearch = createWebSearch({
      providers: [
        {
          id: 'searxng-external',
          engines: ['duckduckgo'],
          // Each of the two queries is answered by 5,000 engines of its own.
          query: async () => {
            const own = names(5_000, `q${asked++}-`);
            const hit = (h: string, i: number) => ({
              ...{ url: page(h), title: 'Widget Pro', snippet: '', engine: own[4_999 - i] ?? '' },
            });
            return {
              ok: true,
              hits: shops.web.map(hit),
              engines: own.map((engine) => ({ engine, status: 'answered' as const, hits: 1 })),
            };
          },
        },
      ],
      buckets: memoryBucketStore(),
      cache: memoryQueryCache(),
      rediscovery: memoryRediscoveryLedger(),
      now: w.clock.now,
    });
    const svc = w.build({ catalog: w.catalog(), directory: w.directory, webSearch });
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    expect(asked).toBe(2);
    const record = CoverageRecord.parse(w.run(started.searchRunId)?.coverage);
    const of = (kind: string) => record.sources.filter((s) => s.kind === kind).length;
    // The web's 25 shops, 100 leads, and 15 known shops whose results are at two more each.
    expect(of('store')).toBe(25 + 100 + 15 * 3);
    expect(of('web_search')).toBe(2 * 50 + 1);
    expect(record.sourcesLeftOut).toBeUndefined();
    expect(w.logs.filter((l) => /^coverage_|^hits_/.test(l.event))).toEqual([]);
  });
});

describe('the coverage record (S§2.8)', () => {
  let w: World;
  afterEach(() => w.dispose());

  it('names every source asked, skipped, failed, timed out or throttled, with its state', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', {
      outcome: {
        hits: hits(ENGINE, page('walled'), page('fine')),
        engines: [
          {
            engine: 'searxng:duckduckgo',
            provider: 'searxng',
            status: 'answered',
            reason: null,
            hits: 2,
            backoffUntil: null,
          },
          {
            engine: 'searxng:brave',
            provider: 'searxng',
            status: 'throttled',
            reason: 'captcha',
            hits: 0,
            backoffUntil: null,
          },
        ],
      },
    });
    w.webAnswers.set('Widget Pro Canada', {
      outcome: {
        status: 'no_answer',
        engines: [
          {
            engine: 'searxng:duckduckgo',
            provider: 'searxng',
            status: 'skipped_no_tokens',
            reason: null,
            hits: 0,
            backoffUntil: null,
          },
          {
            engine: 'searxng:mojeek',
            provider: 'searxng',
            status: 'timed_out',
            reason: 'deadline',
            hits: 0,
            backoffUntil: null,
          },
        ],
      },
    });
    w.reads.set(page('walled'), [{ fail: 'wall' }]);
    w.reads.set(page('fine'), [{ read: { title: 'Widget Pro' } }]);
    w.directoryStores = [
      { storeId: 1, host: 'skip.example.ca', marketPrefix: '' },
      { storeId: 2, host: 'down.example.ca', marketPrefix: '' },
    ];
    w.directoryAnswers.set('skip.example.ca', { report: { state: 'skipped' } });
    w.directoryAnswers.set('down.example.ca', { report: { state: 'failed', walled: false } });
    const catalog = w.catalog(); // its door answers a server error
    const svc = w.build({ catalog });
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    const sources = w.coverage(started.searchRunId);
    const by = (pred: (s: Source) => boolean) => sources.find(pred);
    expect(by((s) => s.kind === 'catalog')).toMatchObject({
      enabled: true,
      attempted: true,
      completed: false,
    });
    expect(by((s) => s.engine === 'searxng-duckduckgo')).toMatchObject({
      attempted: true,
      completed: true,
    });
    expect(by((s) => s.engine === 'searxng-brave')).toMatchObject({
      attempted: true,
      walled: true,
      completed: false,
    });
    expect(by((s) => s.engine === 'searxng-mojeek')).toMatchObject({
      attempted: true,
      timedOut: true,
    });
    // Fix round 1: a shop whose search was skipped (no route, not a shop) was not asked.
    expect(by((s) => s.host === 'skip.example.ca')).toMatchObject({
      enabled: true,
      attempted: false,
      completed: false,
      verified: 0,
    });
    expect(by((s) => s.host === 'down.example.ca')).toMatchObject({
      attempted: true,
      completed: false,
    });
    expect(by((s) => s.host === 'walled.example.ca')).toMatchObject({
      walled: true,
      verified: 0,
      foundUnverified: 1,
    });
    expect(by((s) => s.host === 'fine.example.ca')).toMatchObject({ completed: true, verified: 1 });
    // Marketplaces: not asked, not built.
    const markets = sources.filter((s) => s.kind === 'marketplace');
    expect(markets.length).toBeGreaterThan(0);
    for (const m of markets) expect(m).toMatchObject({ enabled: false, attempted: false });
  });

  it('surfaces a web search that never reported as an engine entry that timed out', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { hang: true, outcome: {} });
    w.webAnswers.set('Widget Pro Canada', { hang: true, outcome: {} });
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    const sources = w.coverage(started.searchRunId);
    expect(sources.filter((s) => s.kind === 'web_search')).toEqual([
      expect.objectContaining({
        engine: 'web-search',
        attempted: true,
        completed: false,
        timedOut: true,
      }),
    ]);
  });

  it('counts nothing verified that was not read at the shop in this run', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('a'), page('b')) } });
    w.reads.set(page('a'), [{ read: { title: 'Widget Pro', sticker: null, availability: 'in' } }]);
    w.reads.set(page('b'), [{ fail: 'no_price' }]);
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    const sources = w.coverage(started.searchRunId);
    for (const s of sources) expect(s.verified).toBe(0);
    expect(sources.find((s) => s.engine === 'searxng-duckduckgo')).toMatchObject({
      foundUnverified: 2,
    });
  });
});

describe('the invariants on the search path (S§2)', () => {
  let w: World;
  afterEach(() => w.dispose());

  async function run(reads: Record<string, Parameters<World['reads']['set']>[1]>) {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, ...Object.keys(reads)) } });
    for (const [url, steps] of Object.entries(reads)) w.reads.set(url, steps);
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    return started.searchRunId;
  }

  it('keeps a price in its listing currency, as integer minor units, never converted', async () => {
    const id = await run({
      [page('usd')]: [{ read: { title: 'Widget Pro', currency: 'USD', sticker: 4_000 } }],
      [page('cad')]: [{ read: { title: 'Widget Pro', currency: 'CAD', sticker: 5_000 } }],
    });
    const obs = w.db.orm.select().from(schema.priceObservation).all();
    expect(obs.map((o) => [o.currency, o.sticker]).sort()).toEqual([
      ['CAD', 5_000],
      ['USD', 4_000],
    ]);
    const result = w.run(id)?.result as {
      result: { headline: { price: unknown }; apart: { apart: string; price: unknown }[] };
    };
    expect(result.result.headline.price).toEqual({ amountMinor: 5_000, currency: 'CAD' });
    expect(result.result.apart).toEqual([
      expect.objectContaining({
        apart: 'other_currency',
        price: { amountMinor: 4_000, currency: 'USD' },
      }),
    ]);
  });

  it('stores a read of unknown currency with no amount and never shows it as priced', async () => {
    const id = await run({
      [page('unk')]: [
        {
          read: {
            title: 'Widget Pro',
            currency: 'unknown',
            sticker: null,
            candidates: [{ method: 'json_ld', confidence: 0.5, value: '12,99' }],
          },
        },
      ],
    });
    const obs = w.db.orm.select().from(schema.priceObservation).all();
    expect(obs).toHaveLength(1);
    expect(obs[0]).toMatchObject({ currency: 'unknown', sticker: null, effective: null });
    const events = w.rawEvents(id);
    expect(events).not.toContain('"state":"priced"');
  });

  it('keeps unknown stock unknown', async () => {
    await run({
      [page('stock')]: [{ read: { title: 'Widget Pro', availability: 'unknown', sticker: 3_000 } }],
    });
    const obs = w.db.orm.select().from(schema.priceObservation).all();
    expect(obs[0]?.availability).toBe('unknown');
  });

  it('ranks in code: the same reads finishing in another order give the same result', async () => {
    const reads = (delays: number[]) =>
      Object.fromEntries(
        ['a', 'b', 'c'].map((h, i) => [
          page(h),
          [
            {
              delayMs: (delays[i] ?? 0) * SEC,
              read: { title: 'Widget Pro', sticker: 1_000 + 100 * i },
            },
          ],
        ]),
      );
    // Row ids and read times follow the order reads finished in; what is ranked must not.
    const shape = (id: number) => {
      const stored = w.run(id)?.result as {
        result: {
          headline: { price: unknown } | null;
          groups: Record<string, { host: string; price: unknown; section: string }[]>;
        };
      };
      return {
        headline: stored.result.headline?.price,
        groups: Object.entries(stored.result.groups).map(([g, rows]) => [
          g,
          rows.map((r) => [r.host, r.price, r.section]),
        ]),
      };
    };
    const one = shape(await run(reads([1, 2, 3])));
    w.dispose();
    const two = shape(await run(reads([3, 1, 2])));
    expect(two).toEqual(one);
    expect(one.headline).toEqual({ amountMinor: 1_000, currency: 'CAD' });
  });
});

describe('how much runs at once', () => {
  let w: World;
  afterEach(() => w.dispose());

  it('runs at most maxSearches searches; a further one waits queued and sends nothing', async () => {
    w = new World();
    for (const q of ['one', 'two']) w.webAnswers.set(q, { delayMs: 10 * SEC, outcome: {} });
    const svc = w.build({ limits: { maxSearches: 2 } });
    const ids = ['one', 'two', 'three'].map((input) => {
      const s = svc.start({ input, origin: 'user' });
      if (!s.ok) throw new Error('not started');
      return s;
    });
    expect(ids.map((s) => s.status)).toEqual(['running', 'running', 'queued']);
    await w.advance(5 * SEC);
    expect(w.webCalls.map((c) => c.query)).not.toContain('three');
    expect(w.run(ids[2]?.searchRunId as number)?.status).toBe('queued');
    for (const s of ids) await w.finish(s.searchRunId);
    expect(w.webCalls.map((c) => c.query)).toContain('three');
    for (const s of ids) expect(w.run(s.searchRunId)?.status).toBe('completed');
  });

  it('has at most readsPerSearch reads of one run in flight', async () => {
    w = new World();
    const urls = Array.from({ length: 9 }, (_, i) => page(`r${i}`));
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, ...urls) } });
    for (const u of urls) w.reads.set(u, [{ delayMs: 2 * SEC, read: { title: 'Widget Pro' } }]);
    const svc = w.build({ limits: { readsPerSearch: 3 } });
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    expect(w.readCalls).toHaveLength(9);
    expect(w.maxInFlightReads).toBe(3);
  });
});

describe('what the record calls completed (fix round 1, finding 4)', () => {
  let w: World;
  afterEach(() => w.dispose());

  async function one(
    step: Parameters<World['reads']['set']>[1][number],
    setUp: (w: World) => void = () => {},
  ) {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('s')) } });
    w.reads.set(page('s'), [step]);
    setUp(w);
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    return w.coverage(started.searchRunId);
  }
  const store = (sources: Source[], host = 's.example.ca') => sources.find((s) => s.host === host);

  it('a read that failed on the network: attempted, not completed', async () => {
    expect(store(await one({ fail: 'network' }))).toMatchObject({
      attempted: true,
      completed: false,
      timedOut: false,
      foundUnverified: 1,
    });
  });

  it('a read that timed out: timed out, not completed', async () => {
    expect(store(await one({ fail: 'timeout' }))).toMatchObject({
      attempted: true,
      completed: false,
      timedOut: true,
    });
  });

  it('a walled read: walled, not completed', async () => {
    expect(store(await one({ fail: 'wall' }))).toMatchObject({
      attempted: true,
      walled: true,
      completed: false,
    });
  });

  it('a page that answered with no usable price: completed', async () => {
    expect(store(await one({ fail: 'no_price' }))).toMatchObject({
      attempted: true,
      completed: true,
      verified: 0,
      foundUnverified: 1,
    });
  });

  it('a read that ended in an observation: completed', async () => {
    expect(store(await one({ read: { title: 'Widget Pro', sticker: 1_000 } }))).toMatchObject({
      completed: true,
      verified: 1,
    });
  });

  it('a reader that threw: attempted, not completed', async () => {
    expect(store(await one({ throws: true }))).toMatchObject({
      attempted: true,
      completed: false,
    });
  });

  it('a directory shop whose search was skipped, where a read was made: attempted', async () => {
    const sources = await one({ read: { title: 'Widget Pro', sticker: 1_000 } }, (w) => {
      // The directory's stores are rows: the read finds the same store.
      const storeId = insertStore(w.db, { host: 's.example.ca' });
      w.directoryStores = [{ storeId, host: 's.example.ca', marketPrefix: '' }];
      w.directoryAnswers.set('s.example.ca', { report: { state: 'skipped' } });
    });
    expect(store(sources)).toMatchObject({ attempted: true, completed: true, verified: 1 });
  });

  it('a directory shop whose search answered and whose reads observed: completed', async () => {
    w = new World();
    w.directoryStores = [{ storeId: 4, host: 'dir.example.ca', marketPrefix: '' }];
    w.directoryAnswers.set('dir.example.ca', {
      report: { state: 'answered', urls: [page('dir')] },
    });
    w.reads.set(page('dir'), [{ read: { title: 'Widget Pro', sticker: 1_000 } }]);
    const svc = w.build({ webSearch: null });
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    expect(store(w.coverage(started.searchRunId), 'dir.example.ca')).toMatchObject({
      attempted: true,
      completed: true,
      verified: 1,
    });
  });

  it('a directory search that threw: attempted, not completed, logged with a code', async () => {
    w = new World();
    w.directoryStores = [{ storeId: 4, host: 'dir.example.ca', marketPrefix: '' }];
    const svc = w.build({
      webSearch: null,
      directory: {
        stores: () => w.directoryStores,
        search: async () => {
          throw new TypeError('https://dir.example.ca/products/x broke');
        },
      },
    });
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    expect(store(w.coverage(started.searchRunId), 'dir.example.ca')).toMatchObject({
      attempted: true,
      completed: false,
    });
    expect(w.logs).toContainEqual(
      expect.objectContaining({ event: 'store_search_failed', error: 'TypeError' }),
    );
  });

  it('drops hits credited to an engine with no report in the same answer, and logs them', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', {
      outcome: { hits: [...hits('searxng:bing', page('b')), ...hits(ENGINE, page('d'))] },
    });
    w.reads.set(page('d'), [{ read: { title: 'Widget Pro', sticker: 1_000 } }]);
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    expect(w.readCalls).toEqual([page('d')]);
    const engines = w.coverage(started.searchRunId).filter((s) => s.kind === 'web_search');
    expect(engines.map((s) => s.engine)).toEqual(['searxng-duckduckgo']);
    expect(w.logs).toContainEqual(
      expect.objectContaining({ event: 'hits_unreported_engine', hits: 1 }),
    );
  });
});

describe('an arm that throws (fix round 1, finding 7)', () => {
  let w: World;
  afterEach(() => w.dispose());

  it('a web search that throws: the run goes on, the source attempted and not completed', async () => {
    w = new World();
    w.directoryStores = [{ storeId: 5, host: 'd.example.ca', marketPrefix: '' }];
    w.directoryAnswers.set('d.example.ca', {
      delayMs: 3 * SEC,
      report: { state: 'answered', urls: [page('d')] },
    });
    w.reads.set(page('d'), [{ read: { title: 'Widget Pro', sticker: 4_999 } }]);
    const svc = w.build({
      webSearch: {
        search: async () => {
          throw new Error('provider blew up at https://searx.example/search?q=x');
        },
      },
    });
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    const row = w.run(started.searchRunId);
    expect(row?.status).toBe('completed');
    expect(JSON.stringify(row?.result)).toContain('"amountMinor":4999');
    const web = w.coverage(started.searchRunId).filter((s) => s.kind === 'web_search');
    expect(web).toEqual([
      expect.objectContaining({
        engine: 'web-search',
        attempted: true,
        completed: false,
        timedOut: false,
      }),
    ]);
    expect(w.logs.filter((r) => r.event === 'web_search_failed')).toHaveLength(2);
    expect(w.logs.find((r) => r.event === 'web_search_failed')).toMatchObject({ error: 'Error' });
  });

  it('a Catalog source that throws: the run goes on, the Catalog attempted and not completed', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('a')) } });
    w.reads.set(page('a'), [{ read: { title: 'Widget Pro', sticker: 4_999 } }]);
    const real = w.catalog();
    const source = {
      search: async () => {
        throw new RangeError('catalog exploded');
      },
    } as unknown as typeof real.source;
    const svc = w.build({ catalog: { source, issuer: real.issuer } });
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    expect(w.run(started.searchRunId)?.status).toBe('completed');
    expect(w.coverage(started.searchRunId).find((s) => s.kind === 'catalog')).toMatchObject({
      enabled: true,
      attempted: true,
      completed: false,
    });
    expect(w.logs).toContainEqual(
      expect.objectContaining({ event: 'catalog_failed', error: 'RangeError' }),
    );
  });
});

describe('one host is one store source (fix round 2, M2 and a surviving mutant)', () => {
  let w: World;
  afterEach(() => w.dispose());

  it('two market prefixes of one host: one source, the first store id, both listings, no refusal', async () => {
    w = new World();
    const a = 'https://s.example.ca/products/widget-pro';
    const b = 'https://s.example.ca/en-ca/products/widget-pro-2';
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, a, b) } });
    w.reads.set(a, [{ read: { title: 'Widget Pro', sticker: 5_000 } }]);
    w.reads.set(b, [{ delayMs: SEC, read: { title: 'Widget Pro', sticker: 6_000 } }]);
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    const stores = w.db.orm.select().from(schema.store).all();
    expect(stores.map((s) => s.marketPrefix).sort()).toEqual(['', '/en-ca']);
    const first = stores.find((s) => s.marketPrefix === '')?.id;
    const sources = w.coverage(started.searchRunId).filter((s) => s.host === 's.example.ca');
    expect(sources).toEqual([
      expect.objectContaining({ storeId: first, attempted: true, completed: true, verified: 2 }),
    ]);
    expect(
      w.coverage(started.searchRunId).find((s) => s.engine === 'searxng-duckduckgo'),
    ).toMatchObject({
      verified: 2,
    });
    expect(w.logs.filter((r) => r.event === 'coverage_refused')).toEqual([]);
  });

  it('one host with one read that answered and one that failed: not completed', async () => {
    w = new World();
    const a = 'https://s.example.ca/products/widget-pro';
    const b = 'https://s.example.ca/products/widget-pro-black';
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, a, b) } });
    w.reads.set(a, [{ read: { title: 'Widget Pro', sticker: 5_000 } }]);
    w.reads.set(b, [{ delayMs: SEC, fail: 'network' }]);
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    expect(w.coverage(started.searchRunId).find((s) => s.host === 's.example.ca')).toMatchObject({
      attempted: true,
      completed: false,
      verified: 1,
      foundUnverified: 1,
    });
  });
});

describe('a malformed answer is the arm’s failure, not the run’s (fix round 2)', () => {
  let w: World;
  afterEach(() => w.dispose());

  it('a web search answer with no engines list: the run completes, the source attempted', async () => {
    w = new World();
    w.directoryStores = [{ storeId: 5, host: 'd.example.ca', marketPrefix: '' }];
    w.directoryAnswers.set('d.example.ca', { report: { state: 'answered', urls: [page('d')] } });
    w.reads.set(page('d'), [{ read: { title: 'Widget Pro', sticker: 4_999 } }]);
    const svc = w.build({
      webSearch: {
        search: async () => ({ hits: [{ url: 7 }], engines: null }) as never,
      },
    });
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    expect(w.run(started.searchRunId)?.status).toBe('completed');
    expect(JSON.stringify(w.run(started.searchRunId)?.result)).toContain('"amountMinor":4999');
    expect(w.coverage(started.searchRunId).filter((s) => s.kind === 'web_search')).toEqual([
      expect.objectContaining({ engine: 'web-search', attempted: true, completed: false }),
    ]);
    expect(w.logs.some((r) => r.event === 'web_search_failed')).toBe(true);
  });

  it('a Catalog answer with no coverage: the run completes, the Catalog attempted', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('a')) } });
    w.reads.set(page('a'), [{ read: { title: 'Widget Pro', sticker: 4_999 } }]);
    const real = w.catalog();
    const source = {
      search: async () => ({ kind: 'leads', leads: null }),
    } as unknown as typeof real.source;
    const svc = w.build({ catalog: { source, issuer: real.issuer } });
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    expect(w.run(started.searchRunId)?.status).toBe('completed');
    expect(w.coverage(started.searchRunId).find((s) => s.kind === 'catalog')).toMatchObject({
      attempted: true,
      completed: false,
    });
    expect(w.logs.some((r) => r.event === 'catalog_failed')).toBe(true);
  });
});

describe('attempted is about requests made in this run (fix round 2, M3)', () => {
  let w: World;
  afterEach(() => w.dispose());

  it('a shop whose search the cut finds still running: attempted only when it asked something', async () => {
    w = new World();
    w.directoryStores = [
      { storeId: 7, host: 'asked.example.ca', marketPrefix: '' },
      { storeId: 8, host: 'silent.example.ca', marketPrefix: '' },
    ];
    w.directoryAnswers.set('asked.example.ca', { hang: true, report: { state: 'skipped' } });
    w.directoryAnswers.set('silent.example.ca', {
      hang: true,
      silent: true,
      report: { state: 'skipped' },
    });
    const svc = w.build({ webSearch: null });
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    const sources = w.coverage(started.searchRunId);
    expect(sources.find((s) => s.host === 'asked.example.ca')).toMatchObject({
      attempted: true,
      timedOut: true,
    });
    expect(sources.find((s) => s.host === 'silent.example.ca')).toMatchObject({
      enabled: true,
      attempted: false,
      timedOut: false,
    });
  });
});

describe('the web arm’s last pass is inside its catch (fix round 2)', () => {
  let w: World;
  afterEach(() => w.dispose());

  it('a hit the candidate filter cannot take fails the web arm, not the run', async () => {
    w = new World();
    w.directoryStores = [{ storeId: 5, host: 'd.example.ca', marketPrefix: '' }];
    w.directoryAnswers.set('d.example.ca', { report: { state: 'answered', urls: [page('d')] } });
    w.reads.set(page('d'), [{ read: { title: 'Widget Pro', sticker: 4_999 } }]);
    // A hit whose URL cannot even be read: every pass of the candidate filter throws on it.
    const [hit] = hits(ENGINE, page('x'));
    if (hit === undefined) throw new Error('no hit');
    const bad = { ...hit };
    Object.defineProperty(bad, 'url', {
      enumerable: true,
      get() {
        throw new TypeError('no URL');
      },
    });
    w.webAnswers.set('Widget Pro', { outcome: { hits: [bad] } });
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    expect(w.run(started.searchRunId)?.status).toBe('completed');
    expect(JSON.stringify(w.run(started.searchRunId)?.result)).toContain('"amountMinor":4999');
  });
});

describe('the directory arm wholly inside its catch (fix round 3)', () => {
  let w: World;
  afterEach(() => w.dispose());

  async function run(directory: Parameters<World['build']>[0]) {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('a')) } });
    w.reads.set(page('a'), [{ read: { title: 'Widget Pro', sticker: 4_999 } }]);
    const svc = w.build(directory);
    const started = svc.start({ input: 'Widget Pro', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    return started.searchRunId;
  }

  it("the directory's store list throwing is the arm's failure: the run goes on, logged with a code", async () => {
    const id = await run({
      directory: {
        stores: () => {
          throw new RangeError('disk I/O error at https://leak.example.ca/');
        },
        search: async () => ({ state: 'skipped' }),
      },
    });
    expect(w.run(id)?.status).toBe('completed');
    expect(JSON.stringify(w.run(id)?.result)).toContain('"amountMinor":4999');
    expect(w.logs).toContainEqual(
      expect.objectContaining({ event: 'directory_failed', error: 'RangeError' }),
    );
  });

  it("a malformed shop answer is that shop's failure: the run goes on", async () => {
    const id = await run({
      directory: {
        stores: () => [{ storeId: 9, host: 'd.example.ca', marketPrefix: '' }],
        search: async () => ({ state: 'answered', urls: null as unknown as string[] }),
      },
    });
    expect(w.run(id)?.status).toBe('completed');
    expect(JSON.stringify(w.run(id)?.result)).toContain('"amountMinor":4999');
    expect(w.coverage(id).find((s) => s.host === 'd.example.ca')).toMatchObject({
      attempted: true,
      completed: false,
    });
    expect(w.logs).toContainEqual(
      expect.objectContaining({ event: 'store_search_failed', storeId: 9, error: 'TypeError' }),
    );
  });

  it('a store list that is not a list is the arm’s failure too', async () => {
    const id = await run({
      directory: {
        stores: () => ({ length: 1 }) as never,
        search: async () => ({ state: 'skipped' }),
      },
    });
    expect(w.run(id)?.status).toBe('completed');
    // The other arms do not meet it: the web search's result is there.
    expect(JSON.stringify(w.run(id)?.result)).toContain('"amountMinor":4999');
    expect(w.logs).toContainEqual(expect.objectContaining({ event: 'directory_failed' }));
  });
});
