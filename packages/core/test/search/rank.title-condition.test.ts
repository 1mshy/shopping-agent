// What a title's condition signal does to a search result (S§5.5 "Title signal"): it only
// restricts, and only a row whose page states new or nothing. In the outlier sets it can take a
// voucher away, never a contradiction. Compared with rankResult as it was before a signal moved a
// row out of the new rows' outlier set (rank.main.ts, frozen).
import type { Condition } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import {
  clarifyChip,
  dealPeers,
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
import { hasTie, randomRun } from './runs.ts';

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

describe('the title signal and the outlier sets', () => {
  const row = (price: number, titleCondition?: TitleCondition) =>
    listing(price, { condition: 'unknown', ...(titleCondition ? { titleCondition } : {}) });
  const fresh = (price: number) => listing(price);
  const main = (listings: readonly RankListing[], conditions: Condition[]): SearchResult => {
    const r = rankBefore({ intent: { ...INTENT, conditions }, listings });
    if (!r.ok) throw new Error(r.refusal.detail);
    return r.value;
  };

  it('a signalled row does not vouch for a cheap one whose title says nothing known', () => {
    const [signalled, silent] = [row(20_000, 'refurbished'), row(19_000)];
    const all = [signalled, silent, fresh(49_999), fresh(50_999)];
    expect(main(all, ['new']).headline?.price.amountMinor).toBe(19_000);
    const r = rank(all, ['new']);
    expect(rowOf(r, silent)).toMatchObject({ apart: 'outlier', exclusions: ['outlier'] });
    expect(r.headline?.price.amountMinor).toBe(49_999);
    expect(rowOf(r, signalled)).toMatchObject({
      group: 'used',
      exclusions: ['condition_not_asked'],
      outlier: null,
    });
  });

  it('two signalled rows of a class asked vouch for each other', () => {
    const [a, b] = [row(20_000, 'refurbished'), row(20_500, 'refurbished')];
    const r = rank([a, b, fresh(49_999), fresh(50_999)], ['new', 'refurbished']);
    for (const l of [a, b]) expect(rowOf(r, l)).toMatchObject({ group: 'used', exclusions: [] });
    expect(r.headline?.listingId).toBe(a.listingId);
  });

  it('a lone one stays the outlier it is among the new rows, though its class was asked', () => {
    const [a, b] = [row(20_000, 'refurbished'), fresh(49_999)];
    const r = rank([a, b], ['new', 'refurbished']);
    expect(rowOf(r, a)).toMatchObject({
      apart: 'outlier',
      exclusions: ['outlier'],
      outlier: { outlier: true, median: { amountMinor: 49_999 }, poolStores: 1 },
    });
    expect(r.headline?.listingId).toBe(b.listingId);
    // The cost, for the owner: a page that states refurbished there headlines.
    const stated = listing(20_000, { condition: 'refurbished' });
    expect(rank([stated, b], ['new', 'refurbished']).headline?.listingId).toBe(stated.listingId);
  });

  it('joins the set of the page condition of its class, and used no page condition’s', () => {
    for (const condition of ['refurbished', 'open_box', 'for_parts'] as const) {
      const [a, b] = [row(20_000, condition), listing(49_999, { condition })];
      expect(main([a, b], ['new', condition]).headline?.listingId).toBe(a.listingId);
      expect(rowOf(rank([a, b], ['new', condition]), a).exclusions, condition).toEqual(['outlier']);
      // And it is a voice there: the page's own row is judged by it.
      const [c, d] = [row(49_999, condition), listing(20_000, { condition })];
      expect(rowOf(rank([c, d], [condition]), d).exclusions, condition).toEqual(['outlier']);
    }
    for (const condition of ['used_like_new', 'used_good', 'used_fair', 'refurbished'] as const) {
      const [a, b] = [row(20_000, 'used'), listing(49_999, { condition })];
      const r = rank([a, b], ['new', condition, 'used_good']);
      expect([rowOf(r, a).outlier, rowOf(r, b).outlier], condition).toEqual([null, null]);
    }
    const [e, f] = [row(20_000, 'used'), row(49_999, 'used')];
    expect(rowOf(rank([e, f], ['new', 'used_good']), e).exclusions).toEqual(['outlier']);
  });

  it('a signal that does not count leaves its row in the set of its page condition', () => {
    const l = listing(20_000, { condition: 'refurbished', titleCondition: 'used' });
    const other = listing(49_999, { condition: 'refurbished' });
    expect(rowOf(rank([l, other], ['refurbished']), l).exclusions).toEqual(['outlier']);
  });

  it('a row that is an outlier in both sets keeps the figures of its class’s', () => {
    const a = row(20_000, 'refurbished');
    const r = rank([a, row(49_999, 'refurbished'), fresh(60_000)], ['new', 'refurbished']);
    expect(rowOf(r, a).outlier).toMatchObject({
      outlier: true,
      median: { amountMinor: 49_999 },
      poolStores: 1,
    });
  });

  // The rows left behind: a signalled row still contradicts them, as before (H1 of PR 95's review).
  const stated = (price: number) => listing(price, { condition: 'refurbished' });
  const out = (price: number) => listing(price, { observation: { availability: 'out' } });
  const refurb = (...prices: number[]) => prices.map((p) => row(p, 'refurbished'));
  it.each<[string, Condition, RankListing[], number | null, number[]]>([
    ['one new row', 'new', [fresh(1_999), ...refurb(29_999)], null, [1_999]],
    [
      'one new row under five',
      'new',
      [fresh(100), ...refurb(29_800, 29_900, 30_000, 30_100, 30_200)],
      null,
      [100],
    ],
    [
      'two new rows that back each other',
      'new',
      [fresh(1_999), fresh(2_100), fresh(49_999), ...refurb(30_000, 31_000)],
      49_999,
      [1_999, 2_100],
    ],
    [
      'a new row whose only new contradictor is out of stock',
      'new',
      [fresh(1_999), out(49_999), ...refurb(30_000)],
      null,
      [1_999],
    ],
    [
      'a new row under 60% of four stores, one of them signalled',
      'new',
      [fresh(5_500), fresh(10_000), fresh(10_000), ...refurb(10_000)],
      10_000,
      [5_500],
    ],
    [
      'a row whose page states the class, though a signalled one backs it there',
      'refurbished',
      [stated(8_000), stated(30_000), stated(31_000), ...refurb(8_200)],
      30_000,
      [8_000],
    ],
    ['a new row under a "like new" one', 'new', [fresh(9_000), row(30_000, 'used')], null, [9_000]],
  ])('a signal releases nothing: %s', (_, asked, all, headline, apart) => {
    for (const r of [main(all, [asked]), rank(all, [asked])]) {
      expect(r.headline?.price.amountMinor ?? null).toBe(headline);
      const outliers = r.apart.filter((x) => x.apart === 'outlier');
      expect(outliers.map((x) => x.price?.amountMinor)).toEqual(apart);
    }
  });

  it('the "cheapest of N" peers of another row can lose a cheaper one no longer vouched for', () => {
    const ids = (r: SearchResult, l: RankListing) =>
      dealPeers(r, l.listingId).map((p) => p.listingId);
    const [c, d, e] = [listing(19_000), fresh(49_999), fresh(50_999)];
    const lost = [row(20_000, 'refurbished'), c, d, e];
    expect(ids(main(lost, ['new']), d)).toEqual([c.listingId]);
    expect(ids(rank(lost, ['new']), d)).toEqual([e.listingId]);
    // Two that signalled rows contradict stay apart, so neither is a peer.
    const [a, b] = [fresh(20_000), fresh(33_000)];
    const kept = [a, b, row(200_000, 'refurbished'), row(210_000, 'refurbished')];
    for (const r of [main(kept, ['new']), rank(kept, ['new'])]) expect(ids(r, b)).toEqual([]);
  });

  it('and so can the offers the clarifying chip counts', () => {
    const sized = (price: number, size: string) => listing(price, { options: { Storage: size } });
    const all = [
      sized(19_000, '128 GB'),
      sized(40_000, '128 GB'),
      sized(60_000, '256 GB'),
      sized(61_000, '256 GB'),
      row(20_000, 'refurbished'),
    ];
    const chip = (result: SearchResult) => clarifyChip({ intent: INTENT, listings: all, result });
    const asked = [chip(main(all, ['new'])).ask, chip(rank(all, ['new'])).ask];
    expect(asked).toEqual([true, false]);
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
    value(rankBefore(run));

  /** The run with every valid read time the same (an invalid one makes its listing invalid). */
  const readAtOnce = (run: ReturnType<typeof randomRun>) => ({
    ...run,
    listings: run.listings.map((l) =>
      l.observation?.observedAt.endsWith('Z')
        ? { ...l, observation: { ...l.observation, observedAt: '2026-12-08T10:00:00.000Z' } }
        : l,
    ),
  });

  // Two passes, because P2-F7 changed the tie-break: the frozen copy gives a tie to the newer read,
  // rankResult to the row whose page states new, then to the host. So the read times as generated are
  // compared where no two rows tie; and with the reads at one time, where both go by the host and
  // then the id, every run, ties included, but those with a tie of a new row and one of another
  // condition (rank.ties.test.ts has those).
  it('with no active signal the result is main’s exactly', () => {
    const seen = { compared: 0, ofTwoRowsOrMore: 0, signals: 0 };
    const compare = (run: ReturnType<typeof randomRun>, seed: number) => {
      expect(value(rankResult(run))).toEqual(before(run));
      const rand = generator(seed ^ 0x5bd1);
      // Null, or a signal beside a page that states another condition, which governs.
      const listings = run.listings.map((l) => ({
        ...l,
        titleCondition:
          l.condition === 'new' || l.condition === 'unknown' ? null : pick(rand, TITLE_CONDITIONS),
      }));
      const now = value(rankResult({ ...run, listings }));
      expect(now).toEqual(before({ ...run, listings }));
      // And the field is all it changes.
      expect(strip(now)).toEqual(strip(before(run)));
      seen.compared++;
      if (run.listings.length > 1) seen.ofTwoRowsOrMore++;
      seen.signals += allRows(now).filter((r) => r.titleCondition != null).length;
    };
    for (let seed = 1; seed <= RUNS; seed++) {
      const run = randomRun(seed);
      if (!hasTie(before(run))) compare(run, seed);
    }
    // The seeds are fixed, so these are too: a predicate that skipped more would show here.
    expect(seen).toEqual({ compared: 1_291, ofTwoRowsOrMore: 1_005, signals: 1_933 });
    for (let seed = 1; seed <= RUNS; seed++) {
      const run = readAtOnce(randomRun(seed));
      if (!hasTie(before(run), true)) compare(run, seed);
    }
    expect(seen.compared).toBe(1_291 + 1_823);
    expect(seen.signals - 1_933).toBeGreaterThan(RUNS / 2);
  });

  it('only restricts: no row loses an exclusion, and no headline is a row main set apart', () => {
    const seen = {
      lost: 0,
      kept: 0,
      newOutlier: 0,
      stillOutlier: 0,
      othersLost: 0,
      othersStillOutlier: 0,
      headlines: 0,
    };
    for (let seed = 1; seed <= RUNS; seed++) {
      const run = randomRun(seed);
      const rand = generator(seed ^ 0x9e37);
      const listings = run.listings.map((l) =>
        rand(2) === 0 ? l : { ...l, titleCondition: pick(rand, TITLE_CONDITIONS) },
      );
      const was = new Map(allRows(before(run)).map((r) => [r.listingId, r]));
      const now = value(rankResult({ ...run, listings }));
      expect(allRows(now)).toHaveLength(was.size);
      if (now.headline !== null) {
        seen.headlines++;
        // Main sets a row apart alike with its signals and without them, so this is both.
        expect(was.get(now.headline.listingId)?.exclusions).toEqual([]);
      }
      for (const row of allRows(now)) {
        const old = was.get(row.listingId) as ResultRow;
        const added = row.exclusions.filter((e) => !old.exclusions.includes(e));
        const apart = old.exclusions.includes('outlier');
        expect(old.exclusions.filter((e) => !row.exclusions.includes(e))).toEqual([]);
        const active =
          row.titleCondition !== undefined &&
          old.apart !== 'invalid_listing' &&
          (row.condition === 'new' || row.condition === 'unknown');
        if (!active) {
          // Another row's signal can only make it an outlier.
          expect(added.filter((e) => e !== 'outlier')).toEqual([]);
          if (added.length > 0) seen.othersLost++;
          if (apart) seen.othersStillOutlier++;
          continue;
        }
        expect(added.filter((e) => e !== 'condition_not_asked' && e !== 'outlier')).toEqual([]);
        if (row.apart === null) expect(row.group).toBe('used');
        if (added.includes('outlier')) seen.newOutlier++;
        if (apart) seen.stillOutlier++;
        if (old.exclusions.length === 0) {
          if (row.exclusions.length > 0) seen.lost++;
          else seen.kept++;
        }
      }
    }
    // Every outcome is reached, so none of the above is vacuous.
    for (const n of Object.values(seen)) expect(n, JSON.stringify(seen)).toBeGreaterThan(10);
  });
});
