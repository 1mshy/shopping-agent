// What a title's condition signal does to a search result (S§5.5 "Title signal"): it only
// restricts, and only a row whose page states new or nothing. Compared with rankResult as it was
// before the signal (rank.main.ts, frozen).
import type { Condition } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import {
  type RankIntent,
  type RankListing,
  type ResultRow,
  rankResult,
  type SearchResult,
  TITLE_CONDITIONS,
  type TitleCondition,
} from '../../src/index.ts';
import { generator, INTENT, listing, pick } from './fixtures.ts';
import { rankResult as rankBefore } from './rank.main.ts';
import { randomRun } from './runs.ts';

function rank(listings: readonly RankListing[], conditions: Condition[]): SearchResult {
  const r = rankResult({ intent: { ...INTENT, conditions }, listings });
  if (!r.ok) throw new Error(r.refusal.detail);
  return r.value;
}

const allRows = (r: SearchResult): ResultRow[] => [
  ...r.groups.exact,
  ...r.groups.substitute,
  ...r.groups.used,
  ...r.apart,
];

function rowOf(r: SearchResult, l: RankListing): ResultRow {
  const row = allRows(r).find((x) => x.listingId === l.listingId);
  if (row === undefined) throw new Error('the listing has no row');
  return row;
}

describe('the title signal in a search result', () => {
  // 449.99 beside 499.99: no outlier, so only the condition can decide.
  const x = listing(44_999, { condition: 'unknown', titleCondition: 'refurbished' });
  const y = listing(49_999, { condition: 'new' });

  it('A: a title that says refurbished cannot headline a search for new', () => {
    const r = rank([x, y], ['new']);
    expect(rowOf(r, x)).toMatchObject({
      group: 'used',
      apart: null,
      section: 'ranked',
      condition: 'unknown',
      titleCondition: 'refurbished',
      exclusions: ['condition_not_asked'],
    });
    expect(r.headline?.listingId).toBe(y.listingId);
    // Without the signal the same row takes the headline: the sighting this rule is for.
    const { titleCondition: _, ...silent } = x;
    expect(rank([silent, y], ['new']).headline?.listingId).toBe(x.listingId);
  });

  it('B: it may headline when refurbished was asked beside new', () => {
    const r = rank([x, y], ['new', 'refurbished']);
    expect(rowOf(r, x)).toMatchObject({ group: 'used', exclusions: [] });
    expect(r.headline).toMatchObject({ listingId: x.listingId, condition: 'unknown' });
  });

  it('C: a page that states new does not outweigh a title that says used', () => {
    const l = listing(44_999, { condition: 'new', titleCondition: 'used' });
    const r = rank([l], ['new']);
    expect(rowOf(r, l)).toMatchObject({
      group: 'used',
      apart: null,
      condition: 'new',
      exclusions: ['condition_not_asked'],
    });
    expect(r.headline).toBeNull();
  });

  it('D: a page that states another condition governs', () => {
    const l = listing(44_999, { condition: 'refurbished', titleCondition: 'used' });
    const { titleCondition: _, ...silent } = l;
    const r = rank([l], ['refurbished']);
    expect(r.headline?.listingId).toBe(l.listingId);
    const { titleCondition, ...row } = rowOf(r, l);
    expect(titleCondition).toBe('used');
    expect(row).toEqual(rowOf(rank([silent], ['refurbished']), silent));
  });

  it('E: an unstated page condition still does not headline when new was not asked', () => {
    const r = rank([x], ['refurbished']);
    expect(rowOf(r, x)).toMatchObject({ group: 'used', exclusions: ['condition_unknown'] });
    expect(r.headline).toBeNull();
  });

  it('never lifts an exclusion: a page that states new stays unasked in a search for refurbished', () => {
    const l = listing(44_999, { condition: 'new', titleCondition: 'refurbished' });
    const r = rank([l], ['refurbished']);
    expect(rowOf(r, l)).toMatchObject({ group: 'used', exclusions: ['condition_not_asked'] });
    expect(r.headline).toBeNull();
  });

  it('asks each class by its own condition, and used by any used grade', () => {
    const askedBy: Record<TitleCondition, Condition[]> = {
      for_parts: ['for_parts'],
      used: ['used_like_new', 'used_good', 'used_fair'],
      refurbished: ['refurbished'],
      open_box: ['open_box'],
    };
    const others = ['open_box', 'refurbished', 'used_like_new', 'used_good', 'used_fair'] as const;
    for (const c of TITLE_CONDITIONS) {
      const l = listing(44_999, { titleCondition: c });
      for (const asked of [...others, 'for_parts'] as const) {
        const want = askedBy[c].includes(asked) ? [] : ['condition_not_asked'];
        expect(rowOf(rank([l], ['new', asked]), l).exclusions, `${c} asked ${asked}`).toEqual(want);
      }
    }
  });

  it('puts a substitute with a signal in the used group, and keeps its other exclusions', () => {
    const l = listing(44_999, {
      titleCondition: 'open_box',
      verdict: { relation: 'variant', decidedBy: 'rules' },
    });
    expect(rowOf(rank([l], ['new']), l)).toMatchObject({
      group: 'used',
      exclusions: ['not_exact', 'condition_not_asked'],
    });
  });

  it('sets a listing with a value outside the classes apart as invalid, and does not throw', () => {
    for (const bad of ['new', 'toString', '', 7, {}, false]) {
      const l = { ...listing(44_999), titleCondition: bad } as unknown as RankListing;
      const row = rowOf(rank([l, y], ['new']), l);
      expect(row).toMatchObject({
        apart: 'invalid_listing',
        problem: 'titleCondition is outside its vocabulary',
      });
      expect(row).not.toHaveProperty('titleCondition');
    }
  });
});

describe('the title signal over random runs', () => {
  const RUNS = 2_000;
  const strip = (r: SearchResult) =>
    JSON.parse(JSON.stringify(r, (k, v) => (k === 'titleCondition' ? undefined : v)));
  function value(r: { ok: boolean; value?: unknown }): SearchResult {
    if (!r.ok) throw new Error('refused');
    return r.value as SearchResult;
  }
  const before = (run: { intent: RankIntent; listings: readonly RankListing[] }) =>
    value(rankBefore(run)) as SearchResult;

  it('F: with no signal the result is what it was, but for the field', () => {
    for (let seed = 1; seed <= RUNS; seed++) {
      const run = randomRun(seed);
      const was = before(run);
      expect(value(rankResult(run))).toEqual(was);
      const nulls = run.listings.map((l) => ({ ...l, titleCondition: null }));
      const now = value(rankResult({ ...run, listings: nulls }));
      for (const row of allRows(now)) expect(row.titleCondition).toBeNull();
      expect(strip(now)).toEqual(strip(was));
    }
  });

  it('F: a signal on a row whose page states another condition changes only its field', () => {
    let signals = 0;
    for (let seed = 1; seed <= RUNS; seed++) {
      const run = randomRun(seed);
      const rand = generator(seed ^ 0x5bd1);
      const listings = run.listings.map((l) =>
        l.condition === 'new' || l.condition === 'unknown'
          ? l
          : { ...l, titleCondition: pick(rand, TITLE_CONDITIONS) },
      );
      const now = value(rankResult({ ...run, listings }));
      const given = new Map(listings.map((l) => [l.listingId, l.titleCondition]));
      for (const row of allRows(now)) {
        expect(row.titleCondition).toBe(given.get(row.listingId));
        if (row.titleCondition !== undefined) signals++;
      }
      expect(strip(now)).toEqual(strip(before(run)));
    }
    expect(signals).toBeGreaterThan(RUNS / 2);
  });

  it('only restricts: no row qualifies, and no exclusion goes, that did without the signal', () => {
    let lost = 0;
    let kept = 0;
    for (let seed = 1; seed <= RUNS; seed++) {
      const run = randomRun(seed);
      const rand = generator(seed ^ 0x9e37);
      const listings = run.listings.map((l) =>
        rand(2) === 0 ? l : { ...l, titleCondition: pick(rand, TITLE_CONDITIONS) },
      );
      const was = new Map(allRows(before(run)).map((r) => [r.listingId, r]));
      const now = value(rankResult({ ...run, listings }));
      expect(allRows(now)).toHaveLength(was.size);
      for (const row of allRows(now)) {
        const old = was.get(row.listingId) as ResultRow;
        const added = row.exclusions.filter((e) => !old.exclusions.includes(e));
        expect(old.exclusions.filter((e) => !row.exclusions.includes(e))).toEqual([]);
        expect(added.filter((e) => e !== 'condition_not_asked')).toEqual([]);
        expect(row.outlier).toEqual(old.outlier);
        const active =
          row.titleCondition !== undefined &&
          old.apart !== 'invalid_listing' &&
          (row.condition === 'new' || row.condition === 'unknown');
        if (!active) expect(strip({ ...row } as never)).toEqual(strip(old as never));
        else if (row.apart === null) expect(row.group).toBe('used');
        if (old.exclusions.length === 0 && active) {
          if (row.exclusions.length > 0) lost++;
          else kept++;
        }
      }
    }
    // Both outcomes are reached: signals that end a row's claim, and signals that were asked.
    expect(lost).toBeGreaterThan(200);
    expect(kept).toBeGreaterThan(20);
  });
});
