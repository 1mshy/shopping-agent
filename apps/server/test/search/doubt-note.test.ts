// The board's two sentences about a price set apart (S§5.5, P2-J2-f1), held against the ranking
// itself: the note says that a model doubted what the price was compared with only where that is so,
// and the "no lowest price" sentence names a price exactly where an offer misses nothing else. Mixes
// are drawn from a fixed seed. No network.
import { type RankListing, rankResult, type SearchResult } from '@agentic-dasher/core';
import { SearchIntent } from '@agentic-dasher/shared';
import { expect, it } from 'vitest';
import { buildBoard } from '../../../web/src/search/board.ts';
import { EMPTY_LIVE } from '../../../web/src/search/live.ts';

const INTENT = SearchIntent.parse({
  ...{ kind: 'exact', name: 'Acme NV900 SSD', brand: null, model: null, mpn: null, gtin: null },
  ...{ mustHave: [], substitutes: [], conditions: ['new'], packQuantity: null, budget: null },
  ...{ currency: 'CAD', location: { country: 'CA', postalCode: null }, fulfilment: ['delivery'] },
});

/** A linear congruential generator: the same mixes in every run. */
function generator(seed: number) {
  let state = seed;
  return <T>(of: readonly T[]): T => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return of[Math.floor((state / 2 ** 32) * of.length)] as T;
  };
}

function mix(pick: ReturnType<typeof generator>, titles: boolean): RankListing[] {
  return Array.from({ length: pick([2, 3, 4, 5, 6]) }, (_, i) => {
    const kind = pick(['exact', 'exact', 'doubt', 'doubt', 'open', 'variant'] as const);
    const relation = kind === 'exact' || kind === 'variant' ? kind : 'unknown';
    return {
      ...{ listingId: i + 1, storeId: pick([1, 2, 3, 4, 5]), host: `s${i}.example.ca` },
      channel: 'retail',
      trustTier: pick(['known', 'known', 'known', 'unverified', 'caution', 'blocked'] as const),
      condition: pick(['new', 'new', 'unknown', 'refurbished'] as const),
      ...(titles && { titleCondition: pick([null, null, 'refurbished', 'used'] as const) }),
      verdict: { relation, decidedBy: 'model' },
      codeRelation: kind === 'open' ? 'unknown' : 'exact',
      observation: {
        ...{ id: i + 1, observedAt: '2026-12-08T10:00:00.000Z', currency: 'CAD', landed: null },
        effective: pick([1_000, 2_000, 3_000, 4_500, 10_000, 10_100]),
        availability: pick(['in', 'in', 'unknown', 'out'] as const),
      },
    } as RankListing;
  });
}

function rank(listings: readonly RankListing[]): SearchResult {
  const ranked = rankResult({ intent: INTENT, listings });
  if (!ranked.ok) throw new Error(ranked.refusal.detail);
  return ranked.value;
}
const rowsOf = ({ groups, apart }: SearchResult) => [
  ...groups.exact,
  ...groups.substitute,
  ...groups.used,
  ...apart,
];
const boardOf = (result: SearchResult) =>
  buildBoard({
    ...{ live: EMPTY_LIVE, nowMs: 0, time: (iso: string) => iso },
    run: {
      result: { kind: 'ranked', rulesOnly: false, clarify: null, result },
    } as never,
  });

/** What the comparison was made with, by ranking again without the offers in doubt. */
function truth(listings: readonly RankListing[], listingId: number, result: SearchResult) {
  const now = rowsOf(result).find((r) => r.listingId === listingId)?.outlier;
  const inDoubt = (l: RankListing) =>
    l.verdict?.relation === 'unknown' && l.codeRelation === 'exact';
  const without = listings.flatMap((l): RankListing[] => {
    if (l.listingId === listingId) {
      return [{ ...l, verdict: { relation: 'exact', decidedBy: 'model' } }];
    }
    return inDoubt(l) ? [] : [l];
  });
  const alone = rowsOf(rank(without)).find((r) => r.listingId === listingId)?.outlier ?? null;
  if (now === null || now === undefined) throw new Error('no comparison');
  // No offer without a doubt was in that comparison.
  if (alone === null || alone.weak !== now.weak) return now.poolStores === 1 ? 'one' : 'all';
  return alone.poolStores < now.poolStores ? 'some' : 'none';
}

function said(note: string | null | undefined) {
  if (note === null || note === undefined) throw new Error('no note');
  if (note.includes('about that offer')) return 'one';
  if (note.includes('about some of those offers')) return 'some';
  return note.includes('about those offers') ? 'all' : 'none';
}

/** Every note of the mixes, as `truth: said`, counted. */
function notes(seed: number, titles: boolean) {
  const pick = generator(seed);
  const counts = new Map<string, number>();
  for (let k = 0; k < 6_000; k++) {
    const listings = mix(pick, titles);
    const result = rank(listings);
    const board = boardOf(result);
    const shown = [...board.groups.flatMap((g) => g.rows), ...board.apart];
    for (const { listingId, outlier } of rowsOf(result)) {
      if (outlier?.outlier !== true) continue;
      const note = shown.find((r) => r.listingId === listingId)?.outlier;
      const key = `${truth(listings, listingId, result)}: ${said(note)}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
}

it('says which of the stores compared with had only an offer in doubt', () => {
  const counts = notes(5, false);
  expect([...counts.keys()].sort()).toEqual(['all: all', 'none: none', 'one: one', 'some: some']);
  expect(Math.min(...counts.values())).toBeGreaterThan(10);
});

// By the titles' conditions a pool can be another than the board can tell: it may leave a doubt out
// or say `some` for `all`, and it never tells of one that was not there.
it('tells of no doubt that was not there, whatever condition the titles name', () => {
  const counts = notes(7, true);
  const right = ['all: all', 'none: none', 'one: one', 'some: some'];
  const less = ['all: some', 'one: none', 'some: none'];
  expect([...counts.keys()].sort()).toEqual([...right, ...less].sort());
  expect(counts.get('one: one')).toBeGreaterThan(100);
});

it('names a price where nothing leads exactly when an offer misses nothing else', () => {
  const pick = generator(11);
  const seen = new Set<number>();
  for (let k = 0; k < 6_000; k++) {
    const result = rank(mix(pick, k % 2 === 0));
    if (result.headline !== null) continue;
    const n = rowsOf(result).filter((r) => r.exclusions.join() === 'outlier').length;
    const text = boardOf(result).noHeadline?.text ?? '';
    const told = /budget\.(?: (One|\d+) offers? ha(?:s|ve) all of that)?/.exec(text)?.[1];
    expect(told).toBe(n === 0 ? undefined : n === 1 ? 'One' : String(n));
    seen.add(n);
  }
  expect([...seen].sort()).toEqual([0, 1, 2]);
});
