// A page that states "used" with no grade (owner, 2026-12-28) in a search result: no headline of a search
// for new, one of a search for used, and never beside a title that says a word the search did not ask for.
import type { Condition } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import {
  type RankIntent,
  type RankListing,
  type ResultRow,
  rankResult,
  type SearchResult,
  type TitleCondition,
} from '../../src/index.ts';
import { INTENT, listing } from './fixtures.ts';
import { allRows, randomRun } from './runs.ts';

const USED: Condition[] = ['used_like_new', 'used_good', 'used_fair'];

function rank(listings: readonly RankListing[], conditions: Condition[]): SearchResult {
  const r = rankResult({ intent: { ...INTENT, conditions }, listings });
  if (!r.ok) throw new Error(r.refusal.detail);
  return r.value;
}
const rowOf = (r: SearchResult, l: RankListing) =>
  allRows(r).find((x) => x.listingId === l.listingId) as ResultRow;
const used = (price: number, titleCondition: TitleCondition | null = null) =>
  listing(price, { condition: 'used', titleCondition });

describe('a page that states used', () => {
  const cheap = used(44_999);
  const fresh = listing(49_999);

  it('is no headline of a search for new, and stands in the used group', () => {
    const r = rank([cheap, fresh], ['new']);
    expect(r.headline?.listingId).toBe(fresh.listingId);
    expect(rowOf(r, cheap)).toMatchObject({
      group: 'used',
      apart: null,
      condition: 'used',
      exclusions: ['condition_not_asked'],
    });
    expect(rank([cheap], ['new']).headline).toBeNull();
    expect(rank([cheap], ['refurbished', 'open_box', 'for_parts']).headline).toBeNull();
  });

  it.each([[USED], ...USED.map((c) => [[c]]), [['used'] as Condition[]]])(
    'can be the headline of a search for %j',
    (asked) => {
      const r = rank([cheap, fresh], asked);
      expect(r.headline).toMatchObject({ listingId: cheap.listingId, condition: 'used' });
      expect(rowOf(r, cheap).exclusions).toEqual([]);
    },
  );

  it.each<[TitleCondition, Condition[]]>([
    ['open_box', USED],
    ['refurbished', USED],
    ['for_parts', USED],
    ['open_box', ['open_box']],
    ['for_parts', ['new']],
  ])('its title says %s: no headline of a search for %j', (title, asked) => {
    const l = used(44_999, title);
    expect(rowOf(rank([l], asked), l).exclusions).toEqual(['condition_not_asked']);
  });

  it('and one where both words are asked for, or the title says used as well', () => {
    const l = used(44_999, 'open_box');
    expect(rank([l], ['open_box', ...USED]).headline?.listingId).toBe(l.listingId);
    const twice = used(44_999, 'used');
    expect(rank([twice], USED).headline?.listingId).toBe(twice.listingId);
  });

  it('is judged among used prices, not among new ones, and by its title where that says more', () => {
    const [low, high] = [used(20_000), used(49_999)];
    expect(rowOf(rank([low, high], USED), low).exclusions).toEqual(['outlier']);
    expect(rowOf(rank([low, fresh, listing(50_999)], USED), low).outlier).toBeNull();
    // Two titles that say used on pages that state nothing are in the same set.
    const titled = listing(49_999, { condition: 'unknown', titleCondition: 'used' });
    expect(rowOf(rank([low, titled], ['new', ...USED]), low).exclusions).toEqual(['outlier']);
    const box = used(20_000, 'open_box');
    const boxes = listing(49_999, { condition: 'open_box' });
    expect(rowOf(rank([box, boxes], ['open_box', ...USED]), box).exclusions).toEqual(['outlier']);
  });

  it('over random runs ranks as a used one with a grade does, in every field', () => {
    let changed = 0;
    let headlines = 0;
    // The runs ask for `used_good`, or for no used goods at all, so the two are asked for alike.
    for (let seed = 1; seed <= 8_000; seed++) {
      const run = randomRun(seed);
      const as = (condition: Condition) => ({
        ...run,
        intent: run.intent as RankIntent,
        listings: run.listings.map((l) => (l.condition === 'used_good' ? { ...l, condition } : l)),
      });
      const graded = rankResult(as('used_good'));
      const plain = rankResult(as('used'));
      const same = JSON.stringify(plain).replaceAll(
        '"condition":"used"',
        '"condition":"used_good"',
      );
      expect(JSON.parse(same), `seed ${seed}`).toEqual(JSON.parse(JSON.stringify(graded)));
      if (run.listings.some((l) => l.condition === 'used_good')) changed++;
      if (plain.ok && plain.value.headline?.condition === 'used') headlines++;
    }
    expect(changed).toBeGreaterThan(500);
    expect(headlines).toBeGreaterThan(20);
  });
});
