// An independent naive reference for the coverage fold (review round 2 of PR 70, after the
// reviewer's check): it recomputes acceptance and the record from the log alone, and every state
// the fold ever returned, on any line of feeding, must read the record of its own log.
import { CoverageRecord } from '@agentic-dasher/shared';
import { expect, it } from 'vitest';
import {
  buildCoverage,
  CANDIDATE_DROP_REASONS,
  type CoverageEvent,
  type CoverageSourceRef,
  type CoverageState,
  coverageRecord,
  feedCoverage,
  startCoverage,
} from '../../src/index.ts';
import { generator, pick } from './fixtures.ts';

const SOURCES: CoverageSourceRef[] = [
  { kind: 'catalog' },
  { kind: 'web_search', engine: 'brave' },
  { kind: 'web_search', engine: 'google' },
  { kind: 'store', host: 'a.example.com' },
  { kind: 'store', host: 'a.example.com', storeId: 1 },
  { kind: 'store', host: 'a.example.com', storeId: 2 },
  { kind: 'store', host: 'b.example.com', storeId: 3 },
  { kind: 'marketplace', adapterId: 'ebay' },
];
const TYPES = [
  'source_enabled',
  'source_enabled',
  'source_attempted',
  'source_attempted',
  'source_completed',
  'source_walled',
  'source_timed_out',
  'source_stopped',
  'listing_unpriced',
  'listing_unpriced',
  'listing_verified',
  'listing_verified',
  'hit_dropped',
  'hit_dropped',
  'run_cut',
] as const;

function randomEvent(rand: (n: number) => number): CoverageEvent {
  const type = pick(rand, TYPES);
  if (type === 'run_cut') {
    const by = rand(6);
    if (by === 0) return { type };
    if (by === 1) return { type, by: 'cancel' };
    return { type: 'source_enabled', source: pick(rand, SOURCES) };
  }
  if (type === 'hit_dropped') {
    return {
      type,
      source: pick(rand, SOURCES.slice(1, 3)) as Extract<CoverageSourceRef, { kind: 'web_search' }>,
      hit: rand(3),
      reason: pick(rand, CANDIDATE_DROP_REASONS.slice(0, 3)),
    };
  }
  if (type === 'listing_unpriced' || type === 'listing_verified') {
    return { type, source: pick(rand, SOURCES), listingKey: `k${rand(4)}` };
  }
  return { type, source: pick(rand, SOURCES) };
}

const keyOf = (r: CoverageSourceRef) =>
  r.kind === 'catalog'
    ? 'catalog'
    : r.kind === 'web_search'
      ? `web_search:${r.engine}`
      : r.kind === 'store'
        ? `store:${r.host}`
        : `marketplace:${r.adapterId}`;

/** The record and the refused indices of a log, recomputed from scratch. */
function naive(events: readonly CoverageEvent[]): { record: CoverageRecord; refused: number[] } {
  type S = {
    ref: CoverageSourceRef;
    storeId: number | null;
    att: boolean;
    comp: boolean;
    wall: boolean;
    to: boolean;
    stop: boolean;
    keys: Map<string, boolean>;
    hits: Map<number, string>;
  };
  const src = new Map<string, S>();
  let cut: 'deadline' | 'cancel' | null = null;
  const refused: number[] = [];
  events.forEach((e, i) => {
    if (e.type === 'run_cut') {
      cut ??= e.by ?? 'deadline';
      return;
    }
    const k = keyOf(e.source);
    if (cut !== null) {
      refused.push(i);
      return;
    }
    const s = src.get(k);
    if (s === undefined && e.type !== 'source_enabled') {
      refused.push(i);
      return;
    }
    const sid = e.source.kind === 'store' ? (e.source.storeId ?? null) : null;
    if (s && sid !== null && s.storeId !== null && s.storeId !== sid) {
      refused.push(i);
      return;
    }
    if (s && e.type !== 'source_enabled' && e.type !== 'source_attempted' && !s.att) {
      refused.push(i);
      return;
    }
    if (e.type === 'hit_dropped') {
      const was = s?.hits.get(e.hit);
      if (was !== undefined && was !== e.reason) {
        refused.push(i);
        return;
      }
    }
    const t: S = s ?? {
      ref: e.source,
      storeId: null,
      att: false,
      comp: false,
      wall: false,
      to: false,
      stop: false,
      keys: new Map(),
      hits: new Map(),
    };
    src.set(k, t);
    if (sid !== null && t.storeId === null) t.storeId = sid;
    if (e.type === 'source_attempted') t.att = true;
    if (e.type === 'source_completed') t.comp = true;
    if (e.type === 'source_walled') t.wall = true;
    if (e.type === 'source_timed_out') t.to = true;
    if (e.type === 'source_stopped') t.stop = true;
    if (e.type === 'listing_unpriced' || e.type === 'listing_verified') {
      t.keys.set(
        e.listingKey,
        (t.keys.get(e.listingKey) ?? false) || e.type === 'listing_verified',
      );
    }
    if (e.type === 'hit_dropped' && !t.hits.has(e.hit)) t.hits.set(e.hit, e.reason);
  });
  const order = ['catalog', 'web_search', 'store', 'marketplace'];
  const entries = [...src.entries()].sort(
    ([a, x], [b, y]) =>
      order.indexOf(x.ref.kind) - order.indexOf(y.ref.kind) || (a < b ? -1 : a > b ? 1 : 0),
  );
  const sources = entries.map(([, s]) => {
    const verified = [...s.keys.values()].filter(Boolean).length;
    const acc = {
      enabled: true,
      attempted: s.att,
      completed: s.comp,
      walled: s.wall,
      timedOut: s.att && !s.comp && (s.to || cut === 'deadline'),
      ...(s.att && !s.comp && s.stop ? { stopped: true } : {}),
      foundUnverified: s.keys.size - verified,
      verified,
    };
    const r = s.ref;
    if (r.kind === 'catalog') return { kind: 'catalog', ...acc };
    if (r.kind === 'marketplace') return { kind: 'marketplace', adapterId: r.adapterId, ...acc };
    if (r.kind === 'store') return { kind: 'store', host: r.host, storeId: s.storeId, ...acc };
    if (s.hits.size === 0) return { kind: 'web_search', engine: r.engine, ...acc };
    const drops = Object.fromEntries(CANDIDATE_DROP_REASONS.map((x) => [x, 0])) as Record<
      string,
      number
    >;
    for (const reason of s.hits.values()) drops[reason] = (drops[reason] ?? 0) + 1;
    return { kind: 'web_search', engine: r.engine, ...acc, droppedHits: drops };
  });
  return { record: { sources } as CoverageRecord, refused };
}

/** The accepted events of a log, by the reference. */
function accepted(log: readonly CoverageEvent[]): CoverageEvent[] {
  const refused = new Set(naive(log).refused);
  return log.filter((_, i) => !refused.has(i));
}

it('folds linear logs as the naive reference does, valid against the schema', () => {
  for (let seed = 1; seed <= 3_000; seed++) {
    const rand = generator(seed);
    const events = Array.from({ length: 1 + rand(40) }, () => randomEvent(rand));
    const got = buildCoverage(events);
    const ref = naive(events);
    expect(
      got.refused.map((r) => r.index),
      `seed ${seed}`,
    ).toEqual(ref.refused);
    expect(got.record, `seed ${seed}`).toEqual(ref.record);
    expect(CoverageRecord.safeParse(got.record).success).toBe(true);
  }
});

it('gives every state it ever returned, on any line of feeding, the record of its own log', () => {
  let fed = 0;
  for (let seed = 1; seed <= 1_500; seed++) {
    const rand = generator(seed * 7919);
    const states: { state: CoverageState; log: CoverageEvent[] }[] = [
      { state: startCoverage(), log: [] },
    ];
    for (let step = 0; step < 80; step++) {
      // Mostly feed an older state, so lines of feeding branch and interleave.
      const from =
        rand(3) === 0
          ? (states.at(-1) as (typeof states)[number])
          : (states[rand(states.length)] as (typeof states)[number]);
      const e = randomEvent(rand);
      const result = feedCoverage(from.state, e);
      const log = [...from.log, e];
      expect(result.ok, `seed ${seed} step ${step}`).toBe(
        !naive(log).refused.includes(log.length - 1),
      );
      if (result.ok) {
        states.push({ state: result.state, log });
        fed++;
      }
      if (rand(5) === 0) {
        const probe = states[rand(states.length)] as (typeof states)[number];
        expect(coverageRecord(probe.state), `seed ${seed} step ${step}`).toEqual(
          naive(accepted(probe.log)).record,
        );
      }
    }
    for (const s of states) {
      expect(coverageRecord(s.state), `seed ${seed} final`).toEqual(naive(accepted(s.log)).record);
    }
  }
  expect(fed).toBeGreaterThan(20_000);
  // 1,500 logs, each judged again from its start at every step: 5.04 s on CI once, over the usual limit.
}, 30_000);
