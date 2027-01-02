// The coverage record builder (S§2 invariant 8, S§4.2 coverage_json, S§5.6 progress stream).
import { CoverageRecord, HIT_DROP_REASONS, StreamEvent } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import {
  buildCoverage,
  CANDIDATE_DROP_REASONS,
  type CoverageEvent,
  type CoverageSourceRef,
  coverageRecord,
  feedCoverage,
  startCoverage,
} from '../../src/index.ts';
import { generator, pick, shuffle } from './fixtures.ts';

const engine = (name: string) => ({ kind: 'web_search', engine: name }) as const;
const store = (host: string, storeId: number | null = null) =>
  ({ kind: 'store', host, storeId }) as const;
const catalog = { kind: 'catalog' } as const;
const kijiji = { kind: 'marketplace', adapterId: 'kijiji' } as const;

const ev = (
  type: Exclude<
    CoverageEvent['type'],
    'listing_unpriced' | 'listing_verified' | 'hit_dropped' | 'run_cut'
  >,
  source: CoverageSourceRef,
): CoverageEvent => ({ type, source });
const listingEv = (
  verified: boolean,
  source: CoverageSourceRef,
  listingKey: string,
): CoverageEvent => ({
  type: verified ? 'listing_verified' : 'listing_unpriced',
  source,
  listingKey,
});

const ZERO_DROPS = Object.fromEntries(HIT_DROP_REASONS.map((r) => [r, 0]));

function flags(over: Partial<Record<string, unknown>> = {}) {
  return {
    enabled: true,
    attempted: true,
    completed: false,
    walled: false,
    timedOut: false,
    foundUnverified: 0,
    verified: 0,
    ...over,
  };
}

describe('buildCoverage', () => {
  it('is empty before anything is reported', () => {
    expect(coverageRecord(startCoverage())).toEqual({ sources: [] });
    expect(buildCoverage([])).toEqual({ record: { sources: [] }, refused: [] });
  });

  it('accounts for each source, in a fixed order, with counts by listing key', () => {
    const { record, refused } = buildCoverage([
      ev('source_enabled', store('b.example.ca', 7)),
      ev('source_enabled', engine('duckduckgo')),
      ev('source_enabled', catalog),
      ev('source_enabled', kijiji),
      ev('source_enabled', store('a.example.ca')),
      ev('source_attempted', catalog),
      ev('source_completed', catalog),
      ev('source_attempted', engine('duckduckgo')),
      ev('source_timed_out', engine('duckduckgo')),
      ev('source_attempted', store('b.example.ca')),
      listingEv(false, store('b.example.ca'), 'sku:b.example.ca:1'),
      listingEv(true, store('b.example.ca'), 'sku:b.example.ca:2'),
      listingEv(true, store('b.example.ca'), 'sku:b.example.ca:2'),
      listingEv(false, store('b.example.ca'), 'sku:b.example.ca:3'),
      listingEv(true, store('b.example.ca'), 'sku:b.example.ca:3'),
      ev('source_walled', store('b.example.ca')),
      ev('source_completed', store('b.example.ca')),
    ]);
    expect(refused).toEqual([]);
    expect(record).toEqual({
      sources: [
        { kind: 'catalog', ...flags({ completed: true }) },
        { kind: 'web_search', engine: 'duckduckgo', ...flags({ timedOut: true }) },
        { kind: 'store', host: 'a.example.ca', storeId: null, ...flags({ attempted: false }) },
        {
          kind: 'store',
          host: 'b.example.ca',
          storeId: 7,
          ...flags({ completed: true, walled: true, foundUnverified: 1, verified: 2 }),
        },
        { kind: 'marketplace', adapterId: 'kijiji', ...flags({ attempted: false }) },
      ],
    });
    expect(CoverageRecord.safeParse(record).success).toBe(true);
  });

  // P2-W4a: the cut itself times nothing out. A shop that answered, or failed, had ended by then.
  it('the deadline marks as timed out only what was under way, and nothing that had ended', () => {
    const { record } = buildCoverage([
      ev('source_enabled', engine('brave')),
      ev('source_enabled', engine('bing')),
      ev('source_enabled', store('a.example.ca')),
      ev('source_enabled', store('failed.example.ca')),
      ev('source_attempted', store('failed.example.ca')),
      ev('source_attempted', engine('brave')),
      ev('source_attempted', engine('bing')),
      ev('source_completed', engine('bing')),
      ev('source_attempted', store('a.example.ca')),
      listingEv(true, store('a.example.ca'), 'url:https://a.example.ca/p/1'),
      ev('source_timed_out', engine('brave')),
      ev('source_timed_out', store('a.example.ca')),
      { type: 'run_cut' },
    ]);
    expect(record.sources).toEqual([
      { kind: 'web_search', engine: 'bing', ...flags({ completed: true }) },
      { kind: 'web_search', engine: 'brave', ...flags({ timedOut: true }) },
      {
        kind: 'store',
        host: 'a.example.ca',
        storeId: null,
        ...flags({ timedOut: true, verified: 1 }),
      },
      { kind: 'store', host: 'failed.example.ca', storeId: null, ...flags() },
    ]);
    // A cancelled run ends with its partial record (S§6).
    const end = { event: 'end', seq: 9, status: 'cancelled', coverage: record };
    expect(StreamEvent.safeParse(end).success).toBe(true);
  });

  // P2-W3b: a cancel stops what was under way. It neither checked that nor timed it out.
  it('a cancel marks only what it stopped, and nothing as timed out', () => {
    const { record, refused } = buildCoverage([
      ev('source_enabled', catalog),
      ev('source_attempted', catalog),
      ev('source_stopped', catalog),
      ...['a', 'b', 'c', 'd'].flatMap((h) => [
        ev('source_enabled', store(`${h}.example.ca`)),
        ev('source_attempted', store(`${h}.example.ca`)),
      ]),
      ev('source_completed', store('a.example.ca')),
      // Failed before the cancel, and timed out before it.
      ev('source_timed_out', store('c.example.ca')),
      ev('source_stopped', store('d.example.ca')),
      listingEv(true, store('d.example.ca'), 'url:https://d.example.ca/p/1'),
      { type: 'run_cut' },
    ]);
    expect(refused).toEqual([]);
    const at = (host: string, over: object) => ({
      kind: 'store',
      host: `${host}.example.ca`,
      storeId: null,
      ...flags(over as Partial<Record<string, unknown>>),
    });
    expect(record.sources).toEqual([
      { kind: 'catalog', ...flags({ stopped: true }) },
      at('a', { completed: true }),
      at('b', {}),
      at('c', { timedOut: true }),
      at('d', { stopped: true, verified: 1 }),
    ]);
    expect(CoverageRecord.safeParse(record).success).toBe(true);
  });

  it('a source that completed was not stopped, whatever was said of it before', () => {
    const { record } = buildCoverage([
      ev('source_enabled', catalog),
      ev('source_attempted', catalog),
      ev('source_stopped', catalog),
      ev('source_completed', catalog),
    ]);
    expect(record.sources[0]).toEqual({ kind: 'catalog', ...flags({ completed: true }) });
  });

  it('lets a completion stand over a timeout of the same source', () => {
    const { record } = buildCoverage([
      ev('source_enabled', catalog),
      ev('source_attempted', catalog),
      ev('source_timed_out', catalog),
      ev('source_completed', catalog),
    ]);
    expect(record.sources[0]).toMatchObject({ completed: true, timedOut: false });
  });

  it('counts dropped hits per engine and reason, each hit once', () => {
    const drop = (hit: number, reason: (typeof CANDIDATE_DROP_REASONS)[number]): CoverageEvent => ({
      type: 'hit_dropped',
      source: engine('duckduckgo'),
      hit,
      reason,
    });
    const { record, refused } = buildCoverage([
      ev('source_enabled', engine('duckduckgo')),
      ev('source_attempted', engine('duckduckgo')),
      drop(0, 'denied_host'),
      drop(0, 'denied_host'),
      drop(3, 'not_a_product_page'),
      drop(4, 'host_cap'),
      drop(4, 'duplicate'),
    ]);
    expect(refused).toEqual([
      { index: 6, refusal: expect.objectContaining({ code: 'hit_conflict' }) },
    ]);
    expect(record.sources[0]).toEqual({
      kind: 'web_search',
      engine: 'duckduckgo',
      ...flags(),
      droppedHits: { ...ZERO_DROPS, denied_host: 1, not_a_product_page: 1, host_cap: 1 },
    });
    expect(CoverageRecord.safeParse(record).success).toBe(true);
  });

  it('keeps the shared drop reasons equal to the candidate filter’s', () => {
    expect(HIT_DROP_REASONS).toEqual(CANDIDATE_DROP_REASONS);
  });

  it('learns a store id after the first event, and refuses a second one', () => {
    const { record, refused } = buildCoverage([
      ev('source_enabled', store('a.example.ca')),
      ev('source_attempted', store('a.example.ca', 12)),
      ev('source_completed', store('a.example.ca', 13)),
    ]);
    expect(record.sources[0]).toMatchObject({ storeId: 12, completed: false });
    expect(refused.map((r) => r.refusal.code)).toEqual(['store_id_conflict']);
  });

  it('refuses events out of causal order, malformed, or after the cut, changing nothing', () => {
    const start = startCoverage();
    const refusal = (state: ReturnType<typeof startCoverage>, event: CoverageEvent) => {
      const fed = feedCoverage(state, event);
      return fed.ok ? null : fed.refusal.code;
    };
    expect(refusal(start, ev('source_attempted', catalog))).toBe('not_enabled');
    const enabled = feedCoverage(start, ev('source_enabled', catalog));
    if (!enabled.ok) throw new Error('refused');
    expect(refusal(enabled.state, ev('source_completed', catalog))).toBe('not_attempted');
    expect(refusal(enabled.state, ev('source_walled', catalog))).toBe('not_attempted');
    expect(refusal(enabled.state, ev('source_timed_out', catalog))).toBe('not_attempted');
    expect(refusal(enabled.state, ev('source_stopped', catalog))).toBe('not_attempted');
    expect(refusal(enabled.state, listingEv(true, catalog, 'k'))).toBe('not_attempted');
    expect(refusal(start, ev('source_enabled', store('Not A Host')))).toBe('invalid_event');
    expect(refusal(start, ev('source_enabled', engine('')))).toBe('invalid_event');
    expect(refusal(start, ev('source_enabled', store('a.example.ca', 0)))).toBe('invalid_event');
    expect(refusal(start, { type: 'nope' } as unknown as CoverageEvent)).toBe('invalid_event');
    const attempted = feedCoverage(enabled.state, ev('source_attempted', catalog));
    if (!attempted.ok) throw new Error('refused');
    expect(refusal(attempted.state, listingEv(true, catalog, ''))).toBe('invalid_event');
    const cut = feedCoverage(attempted.state, { type: 'run_cut' });
    if (!cut.ok) throw new Error('refused');
    expect(refusal(cut.state, ev('source_completed', catalog))).toBe('after_cut');
    expect(feedCoverage(cut.state, { type: 'run_cut' }).ok).toBe(true);
    // The states fed before are unchanged (immutable).
    expect(coverageRecord(enabled.state).sources[0]).toMatchObject({ attempted: false });
    expect(coverageRecord(start)).toEqual({ sources: [] });
  });

  it('counts a Catalog lead verified at its shop under both sources (review round 1, item 2)', () => {
    const shop = store('shop.example.ca', 5);
    const { record, refused } = buildCoverage([
      ev('source_enabled', catalog),
      ev('source_enabled', shop),
      ev('source_attempted', catalog),
      ev('source_attempted', shop),
      listingEv(false, catalog, 'k1'),
      listingEv(true, shop, 'k1'),
      listingEv(false, shop, 'k1'),
      ev('source_completed', catalog),
      ev('source_completed', shop),
    ]);
    expect(refused).toEqual([]);
    expect(record.sources.map((s) => [s.kind, s.foundUnverified, s.verified])).toEqual([
      ['catalog', 1, 0],
      ['store', 0, 1],
    ]);
  });

  it('refuses what is not an event, without throwing (item 9)', () => {
    for (const bad of [null, undefined, 'source_enabled', 7, {}, { type: 'source_enabled' }]) {
      const fed = feedCoverage(startCoverage(), bad as unknown as CoverageEvent);
      expect(fed.ok ? null : fed.refusal.code).toBe('invalid_event');
    }
    expect(buildCoverage([null as unknown as CoverageEvent]).refused).toHaveLength(1);
  });

  it('throws on reading a state that is not this fold’s, and refuses to feed it (round 2, item 9)', () => {
    const fed = feedCoverage(startCoverage(), ev('source_enabled', catalog));
    if (!fed.ok) throw new Error(fed.refusal.code);
    const copies = [
      { ...fed.state },
      Object.assign({}, fed.state),
      JSON.parse(JSON.stringify(fed.state)) as typeof fed.state,
      { version: 1 },
    ];
    for (const copy of copies) {
      expect(() => coverageRecord(copy)).toThrow(TypeError);
      const refused = feedCoverage(copy, { type: 'run_cut' });
      expect(refused.ok ? null : refused.refusal.code).toBe('not_a_state');
    }
    expect(coverageRecord(fed.state).sources).toHaveLength(1);
  });

  it('keeps every state it returned unchanged, when feeding continues from an older one', () => {
    const s0 = startCoverage();
    const fed = [ev('source_enabled', catalog), ev('source_attempted', catalog)].reduce((s, e) => {
      const f = feedCoverage(s, e);
      if (!f.ok) throw new Error(f.refusal.code);
      return f.state;
    }, s0);
    const feed = (s: typeof s0, e: CoverageEvent) => {
      const f = feedCoverage(s, e);
      if (!f.ok) throw new Error(f.refusal.code);
      return f.state;
    };
    const a = feed(fed, listingEv(true, catalog, 'a'));
    const ab = feed(a, listingEv(false, catalog, 'b'));
    const ac = feed(a, listingEv(true, catalog, 'c'));
    const acCut = feed(feed(ac, ev('source_timed_out', catalog)), { type: 'run_cut' });
    const abDone = feed(ab, ev('source_completed', catalog));
    const counts = (s: typeof s0) =>
      coverageRecord(s).sources.map((x) => [
        x.foundUnverified,
        x.verified,
        x.completed,
        x.timedOut,
      ]);
    expect(counts(s0)).toEqual([]);
    expect(counts(fed)).toEqual([[0, 0, false, false]]);
    expect(counts(a)).toEqual([[0, 1, false, false]]);
    expect(counts(ab)).toEqual([[1, 1, false, false]]);
    expect(counts(ac)).toEqual([[0, 2, false, false]]);
    expect(counts(acCut)).toEqual([[0, 2, false, true]]);
    expect(counts(abDone)).toEqual([[1, 1, true, false]]);
    // A branch fed after the cut of another stays open.
    expect(feedCoverage(ab, listingEv(true, catalog, 'd')).ok).toBe(true);
    expect(feedCoverage(acCut, listingEv(true, catalog, 'd')).ok).toBe(false);
  });

  it('feeds 20,000 listings under one source in well under a second (item 9)', () => {
    const shop = store('shop.example.ca', 5);
    let s = startCoverage();
    const t0 = Date.now();
    for (const e of [
      ev('source_enabled', shop),
      ev('source_attempted', shop),
      ...Array.from({ length: 20_000 }, (_, i) => listingEv(i % 3 === 0, shop, `k${i}`)),
    ]) {
      const f = feedCoverage(s, e);
      if (!f.ok) throw new Error(f.refusal.code);
      s = f.state;
    }
    const record = coverageRecord(s);
    expect(Date.now() - t0).toBeLessThan(500);
    expect(record.sources[0]).toMatchObject({ verified: 6_667, foundUnverified: 13_333 });
  });

  it('refuses a source beyond the 500 the record holds', () => {
    const events: CoverageEvent[] = [];
    for (let i = 0; i < 501; i++) events.push(ev('source_enabled', store(`s${i}.example.ca`)));
    const { record, refused } = buildCoverage(events);
    expect(record.sources).toHaveLength(500);
    expect(refused).toEqual([
      { index: 500, refusal: expect.objectContaining({ code: 'too_many_sources' }) },
    ]);
  });
});

// A causal event log: per source, enabled, then attempted, then its results in any order.
type Log = { readonly sources: CoverageEvent[][]; readonly cut: boolean };

const SOURCES: readonly CoverageSourceRef[] = [
  catalog,
  engine('duckduckgo'),
  engine('brave'),
  store('a.example.ca', 1),
  store('b.example.ca'),
  store('c.example.com', 3),
  kijiji,
];

function randomLog(seed: number): Log {
  const rand = generator(seed);
  const sources: CoverageEvent[][] = [];
  for (const source of SOURCES) {
    if (rand(5) === 0) continue;
    const chain: CoverageEvent[] = [ev('source_enabled', source)];
    sources.push(chain);
    if (rand(4) === 0) continue;
    chain.push(ev('source_attempted', source));
    const tag =
      source.kind === 'store'
        ? source.host
        : source.kind === 'web_search'
          ? source.engine
          : source.kind;
    for (let i = rand(6); i > 0; i--) {
      // Some keys are reported by several sources (a lead and the shop that verified it).
      chain.push(
        listingEv(rand(2) === 0, source, `key:${rand(3) === 0 ? 'shared' : tag}:${rand(4)}`),
      );
    }
    if (source.kind === 'web_search') {
      for (let i = rand(5); i > 0; i--) {
        const hit = rand(6);
        // The reason is a function of the hit, so no two reports of one hit disagree.
        const reason = CANDIDATE_DROP_REASONS[hit % CANDIDATE_DROP_REASONS.length] ?? 'duplicate';
        chain.push({ type: 'hit_dropped', source, hit, reason });
      }
    }
    if (rand(3) === 0) chain.push(ev('source_walled', source));
    if (rand(4) === 0) chain.push(ev('source_stopped', source));
    const end = rand(4);
    if (end === 0) chain.push(ev('source_completed', source));
    if (end === 1) chain.push(ev('source_timed_out', source));
    if (end === 2) chain.push(ev('source_timed_out', source), ev('source_completed', source));
  }
  return { sources, cut: rand(3) !== 0 };
}

/** One interleaving of the log that keeps each source's enabled and attempted first. */
function interleave(log: Log, rand: (n: number) => number): CoverageEvent[] {
  const queues = log.sources.map((chain) => [
    ...chain.slice(0, 2),
    ...shuffle(rand, chain.slice(2)),
  ]);
  const out: CoverageEvent[] = [];
  for (;;) {
    const open = queues.filter((q) => q.length > 0);
    if (open.length === 0) break;
    out.push(pick(rand, open).shift() as CoverageEvent);
  }
  if (log.cut) out.push({ type: 'run_cut' });
  return out;
}

const keyOf = (s: CoverageSourceRef) =>
  s.kind === 'store'
    ? `store:${s.host}`
    : s.kind === 'web_search'
      ? `web_search:${s.engine}`
      : s.kind === 'marketplace'
        ? `marketplace:${s.adapterId}`
        : 'catalog';
const recordKey = (s: CoverageRecord['sources'][number]) =>
  s.kind === 'store'
    ? `store:${s.host}`
    : s.kind === 'web_search'
      ? `web_search:${s.engine}`
      : s.kind === 'marketplace'
        ? `marketplace:${s.adapterId}`
        : 'catalog';

describe('buildCoverage properties', () => {
  it('gives the same record for every causal order of the same events', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const log = randomLog(seed);
      const rand = generator(seed * 7 + 1);
      const first = buildCoverage(interleave(log, rand));
      expect(first.refused).toEqual([]);
      for (let k = 0; k < 4; k++) {
        expect(buildCoverage(interleave(log, rand)).record).toEqual(first.record);
      }
    }
  });

  it('has counts equal to a recount from the event log', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const events = interleave(randomLog(seed), generator(seed));
      const { record } = buildCoverage(events);
      for (const s of record.sources) {
        const mine = events.filter(
          (e): e is Extract<CoverageEvent, { listingKey: string }> =>
            'listingKey' in e && keyOf(e.source) === recordKey(s),
        );
        const verifiedKeys = new Set(
          mine.filter((e) => e.type === 'listing_verified').map((e) => e.listingKey),
        );
        const allKeys = new Set(mine.map((e) => e.listingKey));
        expect(s.verified).toBe(verifiedKeys.size);
        expect(s.foundUnverified).toBe(allKeys.size - verifiedKeys.size);
        if (s.kind === 'web_search') {
          const hits = new Set(
            events
              .filter((e) => e.type === 'hit_dropped' && keyOf(e.source) === recordKey(s))
              .map((e) => (e as { hit: number }).hit),
          );
          const dropped =
            s.droppedHits === undefined
              ? 0
              : Object.values(s.droppedHits).reduce((a, b) => a + b, 0);
          expect(dropped).toBe(hits.size);
        }
      }
    }
  });

  it('is valid against the shared schema at every prefix of the log', () => {
    for (let seed = 1; seed <= 150; seed++) {
      const events = interleave(randomLog(seed), generator(seed + 99));
      let state = startCoverage();
      for (const e of events) {
        const fed = feedCoverage(state, e);
        if (!fed.ok) throw new Error(fed.refusal.code);
        state = fed.state;
        const parsed = CoverageRecord.safeParse(coverageRecord(state));
        expect(parsed.success).toBe(true);
      }
    }
  });
});
