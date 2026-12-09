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

  it('marks every attempted source not completed as timed out when the run is cut', () => {
    const { record } = buildCoverage([
      ev('source_enabled', engine('brave')),
      ev('source_enabled', engine('bing')),
      ev('source_enabled', store('a.example.ca')),
      ev('source_attempted', engine('brave')),
      ev('source_attempted', engine('bing')),
      ev('source_completed', engine('bing')),
      ev('source_attempted', store('a.example.ca')),
      listingEv(true, store('a.example.ca'), 'url:https://a.example.ca/p/1'),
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
    ]);
    // A cancelled run ends with its partial record (S§6).
    const end = { event: 'end', seq: 9, status: 'cancelled', coverage: record };
    expect(StreamEvent.safeParse(end).success).toBe(true);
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

  it('refuses one listing key under two sources', () => {
    const { record, refused } = buildCoverage([
      ev('source_enabled', store('a.example.ca')),
      ev('source_attempted', store('a.example.ca')),
      ev('source_enabled', catalog),
      ev('source_attempted', catalog),
      listingEv(true, store('a.example.ca'), 'url:https://a.example.ca/p'),
      listingEv(false, catalog, 'url:https://a.example.ca/p'),
    ]);
    expect(refused.map((r) => r.refusal.code)).toEqual(['listing_key_conflict']);
    expect(record.sources.map((s) => s.verified + s.foundUnverified)).toEqual([0, 1]);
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
      chain.push(listingEv(rand(2) === 0, source, `key:${tag}:${rand(4)}`));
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
    const end = rand(4);
    if (end === 0) chain.push(ev('source_completed', source));
    if (end === 1) chain.push(ev('source_timed_out', source));
    if (end === 2) chain.push(ev('source_timed_out', source), ev('source_completed', source));
  }
  return { sources, cut: rand(2) === 0 };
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
