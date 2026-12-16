// S§5.6 step 6: ranking, grouping and the headline in code (S§2 invariants 2, 5, 8 and 10; S§5.4
// result groups; S§5.5 outlier rule, store trust, item price and delivered total).
import {
  type Availability,
  type Condition,
  type DecidedBy,
  type ListingChannel,
  type MatchRelation,
  StreamBlock,
  type TrustTier,
} from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import {
  type APART_REASONS,
  dealPeers,
  HEADLINE_EXCLUSIONS,
  type HeadlineExclusion,
  judgeDeal,
  type RankInput,
  type RankIntent,
  type RankListing,
  type RankObservation,
  type ResultRow,
  rankResult,
  type SearchResult,
} from '../../src/index.ts';
import { INTENT, type ListingOverrides, listing } from './fixtures.ts';

function rank(
  listings: readonly RankListing[],
  intent: Partial<RankIntent> = {},
  basis?: RankInput['basis'],
): SearchResult {
  const r = rankResult({ intent: { ...INTENT, ...intent }, listings, basis });
  if (!r.ok) throw new Error(`refused: ${r.refusal.code} ${r.refusal.detail}`);
  return r.value;
}

const ids = (rows: readonly ResultRow[]) => rows.map((r) => r.listingId);

function rowOf(result: SearchResult, listingId: number): ResultRow {
  const all = [...result.groups.exact, ...result.groups.substitute, ...result.groups.used];
  const row = [...all, ...result.apart].find((r) => r.listingId === listingId);
  if (row === undefined) throw new Error(`listing ${listingId} is not in the result`);
  return row;
}

describe('rankResult: empty and single inputs', () => {
  it('has no headline and says so when nothing was found', () => {
    const r = rank([]);
    expect(r.headline).toBeNull();
    expect(r.noHeadline).toBe('no_listings');
    expect(r.groups).toEqual({ exact: [], substitute: [], used: [] });
    expect(r.apart).toEqual([]);
    expect(r).toMatchObject({ currency: 'CAD', market: 'CA', basis: 'item' });
  });

  it('headlines a single qualifying listing, counting one store', () => {
    const a = listing(12_999);
    const r = rank([a]);
    expect(r.noHeadline).toBeNull();
    expect(r.headline).toEqual({
      listingId: a.listingId,
      observationId: a.observation?.id,
      basis: 'item',
      price: { amountMinor: 12_999, currency: 'CAD' },
      delivered: null,
      group: 'exact',
      availability: 'in',
      qualifiedStores: 1,
      // PR 73, round 4, rule 6: the headline says its row's condition.
      condition: 'new',
    });
    expect(rowOf(r, a.listingId)).toMatchObject({
      group: 'exact',
      section: 'ranked',
      apart: null,
      exclusions: [],
      relation: 'exact',
      decidedBy: 'rules',
      price: { amountMinor: 12_999, currency: 'CAD' },
    });
  });

  it('never falls back to an unverified offer when the only listing does not qualify', () => {
    const a = listing(0, { observation: null });
    const r = rank([a]);
    expect(r.headline).toBeNull();
    expect(r.noHeadline).toBe('none_qualifies');
    expect(rowOf(r, a.listingId).exclusions).toEqual(['no_verified_price']);
  });
});

describe('rankResult: groups (S§5.4)', () => {
  it('puts each relation, condition and channel in its group', () => {
    const exact = listing(100);
    const variant = listing(90, { verdict: { relation: 'variant', decidedBy: 'rules' } });
    const bundle = listing(91, { verdict: { relation: 'bundle', decidedBy: 'rules' } });
    const otherModel = listing(92, { verdict: { relation: 'other_model', decidedBy: 'model' } });
    const otherLine = listing(93, { verdict: { relation: 'other_line', decidedBy: 'rules' } });
    const unknown = listing(94, { verdict: { relation: 'unknown', decidedBy: 'rules' } });
    const unjudged = listing(95, { verdict: null });
    const part = listing(5, { verdict: { relation: 'accessory_or_part', decidedBy: 'rules' } });
    const refurb = listing(80, { condition: 'refurbished' });
    const openBox = listing(81, { condition: 'open_box' });
    const marketNew = listing(82, { channel: 'marketplace' });
    const r = rank([
      exact,
      variant,
      bundle,
      otherModel,
      otherLine,
      unknown,
      unjudged,
      part,
      refurb,
      openBox,
      marketNew,
    ]);
    expect(ids(r.groups.exact)).toEqual([exact.listingId]);
    expect(ids(r.groups.substitute)).toEqual([
      variant.listingId,
      bundle.listingId,
      otherModel.listingId,
      otherLine.listingId,
      unknown.listingId,
      unjudged.listingId,
    ]);
    expect(ids(r.groups.used)).toEqual([refurb.listingId, openBox.listingId, marketNew.listingId]);
    expect(ids(r.apart)).toEqual([part.listingId]);
    expect(rowOf(r, part.listingId)).toMatchObject({ apart: 'not_the_product', group: null });
    expect(rowOf(r, unknown.listingId).exclusions).toEqual(['identity_unconfirmed']);
    expect(rowOf(r, unjudged.listingId)).toMatchObject({
      relation: 'unknown',
      decidedBy: null,
      exclusions: ['identity_unconfirmed'],
    });
    expect(rowOf(r, variant.listingId).exclusions).toEqual(['not_exact']);
    expect(rowOf(r, refurb.listingId).exclusions).toEqual(['condition_not_asked']);
    expect(rowOf(r, marketNew.listingId).exclusions).toEqual(['marketplace_listing']);
    expect(r.headline?.listingId).toBe(exact.listingId);
  });

  it('never shows a cheaper substitute as an exact match or headline', () => {
    const exact = listing(50_000);
    const cheaper = listing(10_000, { verdict: { relation: 'other_model', decidedBy: 'model' } });
    const r = rank([cheaper, exact]);
    expect(ids(r.groups.exact)).toEqual([exact.listingId]);
    expect(r.headline?.listingId).toBe(exact.listingId);
  });

  it('gives every row a group the verdict block accepts', () => {
    const rows = rank([
      listing(1),
      listing(2, { verdict: { relation: 'variant', decidedBy: 'identifier' } }),
      listing(3, { condition: 'used_good', verdict: { relation: 'bundle', decidedBy: 'person' } }),
      listing(4, { verdict: { relation: 'accessory_or_part', decidedBy: 'rules' } }),
    ]);
    for (const row of [...rows.groups.exact, ...rows.groups.substitute, ...rows.groups.used]) {
      const block = {
        type: 'verdict',
        listingId: row.listingId,
        relation: row.relation,
        decidedBy: row.decidedBy,
        group: row.group,
        deal: null,
        shareAtOrBelow90dBp: null,
      };
      expect(StreamBlock.safeParse(block).success).toBe(true);
    }
  });
});

describe('rankResult: the headline is chosen by exclusion, each with its reason', () => {
  // A cheaper listing with one defect beside a dearer clean one: the clean one headlines, and the
  // cheaper keeps its typed reason.
  const cases: readonly {
    readonly name: string;
    readonly defect: Parameters<typeof listing>[1];
    readonly intent?: Partial<RankIntent>;
    readonly exclusions: readonly HeadlineExclusion[];
    readonly apart: (typeof APART_REASONS)[number] | null;
  }[] = [
    {
      name: 'not exact',
      defect: { verdict: { relation: 'variant', decidedBy: 'rules' } },
      exclusions: ['not_exact'],
      apart: null,
    },
    {
      name: 'identity unconfirmed',
      defect: { verdict: { relation: 'unknown', decidedBy: 'model' } },
      exclusions: ['identity_unconfirmed'],
      apart: null,
    },
    {
      name: 'found without a price',
      defect: { observation: null },
      exclusions: ['no_verified_price'],
      apart: null,
    },
    {
      name: 'price in an unknown currency',
      defect: { observation: { currency: 'unknown', effective: null } },
      exclusions: ['no_verified_price'],
      apart: null,
    },
    {
      name: 'out of stock with no price',
      defect: { observation: { effective: null, availability: 'out' } },
      exclusions: ['no_verified_price', 'out_of_stock'],
      apart: null,
    },
    {
      name: 'another currency',
      defect: { observation: { currency: 'USD' } },
      exclusions: ['other_currency'],
      apart: 'other_currency',
    },
    {
      name: 'caution store',
      defect: { trustTier: 'caution' },
      exclusions: ['caution_store'],
      apart: null,
    },
    {
      name: 'blocked store',
      defect: { trustTier: 'blocked' },
      exclusions: ['blocked_store'],
      apart: 'blocked_store',
    },
    {
      name: 'out of stock',
      defect: { observation: { availability: 'out' } },
      exclusions: ['out_of_stock'],
      apart: null,
    },
    {
      name: 'a condition not asked',
      defect: { condition: 'refurbished' },
      exclusions: ['condition_not_asked'],
      apart: null,
    },
    {
      name: 'a marketplace listing (its seller is not the store whose trust is known)',
      defect: { channel: 'marketplace' },
      exclusions: ['marketplace_listing'],
      apart: null,
    },
    {
      // PR 73, round 4, rule 6: a retail offer of unstated condition may headline when new was
      // asked (was: excluded as condition_unknown).
      name: 'nothing for an unknown condition at a retail store when new was asked',
      defect: { condition: 'unknown' },
      exclusions: [],
      apart: null,
    },
    {
      name: 'an unknown condition at a marketplace',
      defect: { condition: 'unknown', channel: 'marketplace' },
      exclusions: ['condition_unknown', 'marketplace_listing'],
      apart: null,
    },
    {
      name: 'over the budget',
      defect: {},
      intent: { budget: { amountMinor: 50_000, currency: 'CAD' } },
      exclusions: [],
      apart: null,
    },
  ];

  for (const c of cases) {
    it(`excludes ${c.name}`, () => {
      const cheap = listing(40_000, c.defect);
      const clean = listing(45_000);
      const r = rank([cheap, clean], c.intent);
      if (c.exclusions.length === 0) {
        // The budget case and the unstated condition: the cheap one qualifies and headlines.
        expect(r.headline?.listingId).toBe(cheap.listingId);
        return;
      }
      expect(r.headline?.listingId).toBe(clean.listingId);
      const row = rowOf(r, cheap.listingId);
      expect(row.exclusions).toEqual(c.exclusions);
      expect(row.apart).toBe(c.apart);
      expect(row.group === null).toBe(c.apart !== null);
    });
  }

  it('moves an offer over the budget out of its group, and keeps one at the budget', () => {
    const over = listing(50_001);
    const at = listing(50_000);
    const usedOver = listing(60_000, { condition: 'used_good' });
    const r = rank([over, at, usedOver], { budget: { amountMinor: 50_000, currency: 'CAD' } });
    expect(ids(r.groups.exact)).toEqual([at.listingId]);
    expect(ids(r.apart)).toEqual([over.listingId, usedOver.listingId]);
    expect(rowOf(r, over.listingId)).toMatchObject({
      apart: 'over_budget',
      group: null,
      exclusions: ['over_budget'],
    });
    expect(r.headline?.listingId).toBe(at.listingId);
  });

  it('moves an exact new offer out of the exact group when only used was asked', () => {
    const newOne = listing(100);
    const used = listing(80, { condition: 'used_good' });
    const r = rank([newOne, used], { conditions: ['used_good', 'used_like_new'] });
    expect(r.groups.exact).toEqual([]);
    expect(rowOf(r, newOne.listingId)).toMatchObject({
      apart: 'condition_not_asked',
      group: null,
      exclusions: ['condition_not_asked'],
    });
    expect(r.headline).toMatchObject({ listingId: used.listingId, group: 'used' });
  });

  it('lets a used exact offer headline when its condition was asked, the cheapest of all', () => {
    const newOne = listing(100);
    const refurb = listing(70, { condition: 'refurbished' });
    const r = rank([newOne, refurb], { conditions: ['new', 'refurbished'] });
    expect(r.headline).toMatchObject({ listingId: refurb.listingId, group: 'used' });
    expect(r.headline?.qualifiedStores).toBe(2);
  });

  it('never treats an unknown condition as the asked one, even when unknown is listed', () => {
    // PR 73, round 4, rule 6: with new asked it may headline (was: no headline); without new it
    // still may not, even when unknown is listed.
    const a = listing(100, { condition: 'unknown' });
    expect(rank([a], { conditions: ['new', 'unknown'] }).headline?.listingId).toBe(a.listingId);
    const r = rank([a], { conditions: ['unknown', 'refurbished'] });
    expect(r.headline).toBeNull();
    expect(rowOf(r, a.listingId).exclusions).toEqual(['condition_unknown']);
  });

  it('labels unknown stock but lets it headline (the store asked that price)', () => {
    const a = listing(100, { observation: { availability: 'unknown' } });
    const r = rank([a]);
    expect(r.headline).toMatchObject({ listingId: a.listingId, availability: 'unknown' });
  });

  it('has no headline when every listing is excluded', () => {
    const r = rank([
      listing(10, { trustTier: 'caution' }),
      listing(20, { observation: { availability: 'out' } }),
      listing(30, { observation: { currency: 'EUR' } }),
      listing(40, { verdict: { relation: 'variant', decidedBy: 'rules' } }),
      listing(50, { observation: null }),
    ]);
    expect(r.headline).toBeNull();
    expect(r.noHeadline).toBe('none_qualifies');
  });

  it('lists exclusions in the documented order', () => {
    // A marketplace listing since PR 73's fourth round: a retail one of unknown condition is no
    // longer excluded for it when new was asked.
    const a = listing(10, {
      trustTier: 'caution',
      condition: 'unknown',
      channel: 'marketplace',
      verdict: { relation: 'variant', decidedBy: 'rules' },
      observation: { currency: 'USD', availability: 'out' },
    });
    const row = rowOf(rank([a]), a.listingId);
    expect(row.exclusions).toEqual([
      'not_exact',
      'other_currency',
      'condition_unknown',
      'out_of_stock',
      'caution_store',
      'marketplace_listing',
    ]);
    const order = (e: HeadlineExclusion) => HEADLINE_EXCLUSIONS.indexOf(e);
    expect([...row.exclusions].sort((x, y) => order(x) - order(y))).toEqual(row.exclusions);
  });
});

describe('rankResult: outliers (S§5.5, through assessOutliers)', () => {
  function withCandidate(price: number, others: readonly number[]) {
    const candidate = listing(price);
    const rest = others.map((p) => listing(p));
    return { candidate, r: rank([candidate, ...rest]) };
  }

  it('with 4 listings, a price under 60% of the others median is apart, at 60% it is not', () => {
    const under = withCandidate(5_999, [10_000, 10_000, 10_000]);
    const row = rowOf(under.r, under.candidate.listingId);
    expect(row).toMatchObject({ apart: 'outlier', group: null, exclusions: ['outlier'] });
    // The slim record of PR 73's fourth round (was: reason and rule.thresholdBp, rule.median).
    expect(row.outlier).toMatchObject({
      outlier: true,
      thresholdBp: 6000,
      median: { amountMinor: 10_000, currency: 'CAD' },
    });
    expect(under.r.headline?.price.amountMinor).toBe(10_000);
    expect(under.r.groups.exact[0]?.listingId).not.toBe(under.candidate.listingId);

    const at = withCandidate(6_000, [10_000, 10_000, 10_000]);
    expect(rowOf(at.r, at.candidate.listingId)).toMatchObject({ apart: null, exclusions: [] });
    expect(at.r.headline?.listingId).toBe(at.candidate.listingId);
  });

  it('with 2-3 listings the threshold is 50%', () => {
    const three = withCandidate(4_999, [10_000, 10_000]);
    expect(rowOf(three.r, three.candidate.listingId).outlier).toMatchObject({
      outlier: true,
      thresholdBp: 5000,
    });
    const threeAt = withCandidate(5_000, [10_000, 10_000]);
    expect(rowOf(threeAt.r, threeAt.candidate.listingId).apart).toBeNull();
    const two = withCandidate(4_999, [10_000]);
    expect(rowOf(two.r, two.candidate.listingId).apart).toBe('outlier');
    const twoAt = withCandidate(5_000, [10_000]);
    expect(twoAt.r.headline?.listingId).toBe(twoAt.candidate.listingId);
  });

  it('judges nothing with a single listing', () => {
    // Null since PR 73's fourth round (was: a decision with rule null): no witness, not judged.
    const a = listing(1);
    expect(rowOf(rank([a]), a.listingId).outlier).toBeNull();
  });

  it('compares within one condition, and an unknown condition against the new listings', () => {
    const cheapUsed = listing(5_000, { condition: 'used_good' });
    const unknownCheap = listing(5_000, { condition: 'unknown' });
    const r = rank([cheapUsed, unknownCheap, listing(10_000), listing(10_000), listing(10_000)], {
      conditions: ['new', 'used_good'],
    });
    // Alone in its condition, the used listing is not judged against new prices.
    expect(rowOf(r, cheapUsed.listingId).apart).toBeNull();
    expect(r.headline?.listingId).toBe(cheapUsed.listingId);
    // The unknown-condition listing is judged as if it were new: 5000 < 60% of 10000.
    expect(rowOf(r, unknownCheap.listingId).apart).toBe('outlier');
  });

  it('leaves listings in another currency out of the median, and counts out-of-stock ones', () => {
    // Review round 3, ruling B: an out-of-stock exact listing read in the run is in the set.
    const cheap = listing(5_000);
    const r = rank([
      cheap,
      listing(10_000, { observation: { currency: 'USD' } }),
      listing(10_000, { observation: { availability: 'out' } }),
    ]);
    // Since PR 73's fourth round the out-of-stock one is a weak witness: no other store has a
    // buyable offer (was: listingCount 2).
    expect(rowOf(r, cheap.listingId).outlier).toMatchObject({
      outlier: false,
      poolStores: 1,
      weak: true,
      median: { amountMinor: 10_000 },
    });
    expect(r.headline?.listingId).toBe(cheap.listingId);
  });
});

describe('rankResult: ordering', () => {
  it('orders by item price, then out of stock, then without a price', () => {
    const noPrice = listing(0, { observation: null });
    // 90, not 1: since review round 3 (ruling B) an out-of-stock listing is judged by the outlier
    // rule, and 1 beside 100, 110 and 120 would be set apart.
    const out = listing(90, { observation: { availability: 'out' } });
    const c = listing(120);
    const a = listing(100);
    const b = listing(110);
    const r = rank([noPrice, out, c, a, b]);
    expect(ids(r.groups.exact)).toEqual([
      a.listingId,
      b.listingId,
      c.listingId,
      out.listingId,
      noPrice.listingId,
    ]);
    expect(r.groups.exact.map((x) => x.section)).toEqual([
      'ranked',
      'ranked',
      'ranked',
      'out_of_stock',
      'unpriced',
    ]);
  });

  it('breaks a price tie by stock, trust, delivered total, freshness, host, then id', () => {
    const base = { observedAt: '2026-12-08T10:00:00.000Z' };
    const unknownStock = listing(100, { observation: { ...base, availability: 'unknown' } });
    const unverified = listing(100, { trustTier: 'unverified', observation: base });
    const landed120 = listing(100, { observation: { ...base, landed: 120 } });
    const landed110 = listing(100, { observation: { ...base, landed: 110 } });
    const older = listing(100, { observation: { observedAt: '2026-12-08T09:00:00.000Z' } });
    const hostB = listing(100, { host: 'b.example.ca', observation: base });
    const hostA1 = listing(100, { host: 'a.example.ca', observation: base });
    const hostA2 = listing(100, { host: 'a.example.ca', observation: base });
    const r = rank([unknownStock, unverified, older, hostB, landed120, hostA1, landed110, hostA2]);
    expect(ids(r.groups.exact)).toEqual([
      landed110.listingId,
      landed120.listingId,
      hostA1.listingId,
      hostA2.listingId,
      hostB.listingId,
      older.listingId,
      unverified.listingId,
      unknownStock.listingId,
    ]);
    expect(r.headline?.listingId).toBe(landed110.listingId);
  });

  it('on the delivered basis ranks known totals first, and an unknown one never headlines', () => {
    const cheapUnknown = listing(90);
    const dearKnown = listing(100, { observation: { landed: 130 } });
    const cheaperKnown = listing(110, { observation: { landed: 120 } });
    const r = rank([cheapUnknown, dearKnown, cheaperKnown], {}, 'delivered');
    expect(ids(r.groups.exact)).toEqual([
      cheaperKnown.listingId,
      dearKnown.listingId,
      cheapUnknown.listingId,
    ]);
    expect(r.headline).toMatchObject({
      listingId: cheaperKnown.listingId,
      basis: 'delivered',
      delivered: { amountMinor: 120, currency: 'CAD' },
    });
    expect(rowOf(r, cheapUnknown.listingId).exclusions).toEqual(['delivered_total_unknown']);

    const onlyUnknown = rank([listing(50)], {}, 'delivered');
    expect(onlyUnknown.headline).toBeNull();
  });

  it('ranks by item price by default, whatever the delivered totals', () => {
    const cheapUnknown = listing(50);
    const known = listing(100, { observation: { landed: 100 } });
    const r = rank([known, cheapUnknown]);
    expect(r.headline).toMatchObject({ listingId: cheapUnknown.listingId, delivered: null });
  });

  it('keeps other currencies apart, by currency code, never interleaved with the ranked list', () => {
    const cad = listing(10_000);
    const usdDear = listing(9_000, { observation: { currency: 'USD' } });
    const usdCheap = listing(100, { observation: { currency: 'USD' } });
    const eur = listing(1, { observation: { currency: 'EUR' } });
    const r = rank([usdDear, eur, cad, usdCheap]);
    expect(ids(r.groups.exact)).toEqual([cad.listingId]);
    expect(ids(r.apart)).toEqual([eur.listingId, usdCheap.listingId, usdDear.listingId]);
    expect(rowOf(r, eur.listingId).price).toEqual({ amountMinor: 1, currency: 'EUR' });
    expect(r.headline?.listingId).toBe(cad.listingId);
  });

  it('orders apart rows by reason first', () => {
    const blocked = listing(1, { trustTier: 'blocked' });
    const part = listing(2, { verdict: { relation: 'accessory_or_part', decidedBy: 'rules' } });
    const usd = listing(3, { observation: { currency: 'USD' } });
    const over = listing(900);
    const outlier = listing(100);
    const r = rank([outlier, over, usd, part, blocked, listing(400), listing(400), listing(400)], {
      budget: { amountMinor: 800, currency: 'CAD' },
    });
    expect(ids(r.apart)).toEqual([
      blocked.listingId,
      part.listingId,
      usd.listingId,
      over.listingId,
      outlier.listingId,
    ]);
  });
});

describe('rankResult: refusals', () => {
  it('refuses a listing given twice', () => {
    const a = listing(1);
    const r = rankResult({ intent: INTENT, listings: [a, a] });
    expect(r.ok ? null : r.refusal.code).toBe('duplicate_listing');
  });

  it('refuses an observation given for two listings', () => {
    const a = listing(1);
    const b = listing(2, { observation: { id: a.observation?.id ?? 0 } });
    const r = rankResult({ intent: INTENT, listings: [a, b] });
    expect(r.ok ? null : r.refusal.code).toBe('duplicate_observation');
  });
});

describe('dealPeers: the comparison behind "cheapest of N stores"', () => {
  it('counts distinct verified stores, not listings', () => {
    const own = listing(9_000);
    const sameStoreA = listing(10_000, { storeId: 777 });
    const sameStoreB = listing(11_000, { storeId: 777 });
    const usd = listing(5_000, { observation: { currency: 'USD' } });
    const used = listing(5_000, { condition: 'used_good' });
    const blocked = listing(5_000, { trustTier: 'blocked' });
    const variant = listing(5_000, { verdict: { relation: 'variant', decidedBy: 'rules' } });
    const result = rank([own, sameStoreA, sameStoreB, usd, used, blocked, variant]);
    const peers = dealPeers(result, own.listingId);
    expect(peers.map((p) => p.listingId).sort((a, b) => a - b)).toEqual(
      [sameStoreA.listingId, sameStoreB.listingId].sort((a, b) => a - b),
    );
    const judged = judgeDeal({
      now: '2026-12-08T12:00:00.000Z',
      listing: {
        listingId: own.listingId,
        storeId: own.storeId,
        currency: 'CAD',
        condition: 'new',
        market: 'CA',
      },
      history: [
        {
          id: own.observation?.id ?? 0,
          observedAt: '2026-12-08T10:00:00.000Z',
          effective: 9_000,
          currency: 'CAD',
          availability: 'in',
        },
      ],
      peers,
    });
    if (!judged.ok) throw new Error(judged.refusal.code);
    expect(judged.value.label).toBe('cheapest_of_n');
    expect(judged.value.cheapestOfN?.storeCount).toBe(2);
  });

  it('gives no peers for a listing not in the result or not comparable', () => {
    const own = listing(1, { observation: { currency: 'USD' } });
    const result = rank([own, listing(2)]);
    expect(dealPeers(result, own.listingId)).toEqual([]);
    expect(dealPeers(result, 999_999)).toEqual([]);
  });
});

/** judgeDeal of a listing whose one observation is today's, against the peers given. */
function judgeOne(l: RankListing, result: SearchResult) {
  const judged = judgeDeal({
    now: '2026-12-08T12:00:00.000Z',
    listing: {
      listingId: l.listingId,
      storeId: l.storeId,
      currency: 'CAD',
      condition: l.condition,
      market: 'CA',
    },
    history: [
      {
        id: l.observation?.id ?? 0,
        observedAt: l.observation?.observedAt ?? '',
        effective: l.observation?.effective ?? null,
        currency: 'CAD',
        availability: 'in',
      },
    ],
    peers: dealPeers(result, l.listingId),
  });
  if (!judged.ok) throw new Error(judged.refusal.code);
  return judged.value;
}

describe('review round 1: dealPeers are the offers the headline was chosen from', () => {
  it('leaves the outlier out, so the headline can be "cheapest of N" (item 1)', () => {
    const head = listing(10_000);
    const b = listing(10_100);
    const c = listing(10_200);
    const misread = listing(1_000);
    const r = rank([head, b, c, misread]);
    expect(r.headline?.listingId).toBe(head.listingId);
    expect(rowOf(r, misread.listingId).apart).toBe('outlier');
    expect(dealPeers(r, head.listingId).map((p) => p.listingId)).toEqual([
      b.listingId,
      c.listingId,
    ]);
    const judged = judgeOne(head, r);
    expect(judged.label).toBe('cheapest_of_n');
    expect(judged.cheapestOfN?.storeCount).toBe(3);
  });

  it('leaves out every row with a headline exclusion, and gives none to such a row', () => {
    const own = listing(10_000);
    const peer = listing(10_500);
    const excluded = [
      listing(9_000, { trustTier: 'caution' }),
      listing(9_000, { channel: 'marketplace' }),
      listing(9_000, { observation: { availability: 'out' } }),
      // Dearer than own: a cheaper one would deny own the label (review round 3, ruling E).
      listing(10_200, { condition: 'unknown' }),
      listing(12_000),
    ];
    const r = rank([own, peer, ...excluded], { budget: { amountMinor: 11_000, currency: 'CAD' } });
    expect(dealPeers(r, own.listingId).map((p) => p.listingId)).toEqual([peer.listingId]);
    expect(dealPeers(r, excluded[0]?.listingId ?? 0)).toEqual([]);
  });

  it('compares within the headline’s condition when two conditions were asked', () => {
    const own = listing(10_000);
    const refurb = listing(8_000, { condition: 'refurbished' });
    const peer = listing(10_500);
    const r = rank([own, refurb, peer], { conditions: ['new', 'refurbished'] });
    expect(dealPeers(r, own.listingId).map((p) => p.listingId)).toEqual([peer.listingId]);
    expect(judgeOne(own, r).label).toBe('cheapest_of_n');
  });
});

describe('review round 1: outlier sets', () => {
  it('judges unknown-condition listings against each other when no new ones exist (item 4)', () => {
    const ls = [
      listing(10_000, { condition: 'unknown' }),
      listing(10_000, { condition: 'unknown' }),
      listing(10_000, { condition: 'unknown' }),
      listing(1_000, { condition: 'unknown' }),
    ];
    const r = rank(ls);
    expect(rowOf(r, ls[3]?.listingId ?? 0).apart).toBe('outlier');
    expect(r.groups.exact[0]?.listingId).not.toBe(ls[3]?.listingId);
  });
});

describe('review round 2: outlier comparison sets', () => {
  it('lets marketplace and retail listings of one condition judge each other (item 1)', () => {
    const retail = listing(100);
    const market = [1_000, 1_000, 1_000].map((p) => listing(p, { channel: 'marketplace' }));
    const r = rank([retail, ...market]);
    expect(rowOf(r, retail.listingId)).toMatchObject({ apart: 'outlier', group: null });
    expect(r.headline).toBeNull();
    const usedRetail = listing(100, { condition: 'used_good' });
    const usedMarket = [1_000, 1_000, 1_000].map((p) =>
      listing(p, { condition: 'used_good', channel: 'marketplace' }),
    );
    const r2 = rank([usedRetail, ...usedMarket], { conditions: ['used_good'] });
    expect(rowOf(r2, usedRetail.listingId).apart).toBe('outlier');
  });

  it('judges new and unknown-condition listings together, symmetrically (item 2)', () => {
    const newCheap = listing(100);
    const unknowns = [1_000, 1_000, 1_000].map((p) => listing(p, { condition: 'unknown' }));
    const r = rank([newCheap, ...unknowns]);
    expect(rowOf(r, newCheap.listingId).apart).toBe('outlier');
    // PR 73, round 4, rule 6: an unstated condition may headline (was: no headline).
    expect(r.headline?.price.amountMinor).toBe(1_000);
    // The same price set apart whichever of the two conditions the cheap listing states.
    for (const condition of ['new', 'unknown'] as const) {
      const cheap = listing(55, { condition });
      const others = [
        listing(100),
        listing(100, { condition: 'unknown' }),
        listing(100, { condition: 'unknown' }),
      ];
      const decided = rowOf(rank([cheap, ...others]), cheap.listingId);
      expect([condition, decided.apart, decided.outlier?.poolStores]).toEqual([
        condition,
        'outlier',
        3,
      ]);
    }
  });

  it('judges each used condition apart from new and from the other used conditions', () => {
    const refurb = listing(100, { condition: 'refurbished' });
    const others = [1_000, 1_000, 1_000].map((p) => listing(p, { condition: 'used_good' }));
    const r = rank([refurb, ...others, listing(1_000), listing(1_000)], {
      conditions: ['refurbished', 'used_good', 'new'],
    });
    expect(rowOf(r, refurb.listingId).outlier).toBeNull();
    expect(r.headline?.listingId).toBe(refurb.listingId);
  });

  it('keeps an over-budget exact listing in the comparison set, where it cannot set the bulk apart', () => {
    // Review round 3, ruling A: 900 and 950 are the bulk of {900, 950, 5000}; neither is an outlier.
    const a = listing(900);
    const b = listing(950);
    const over = listing(5_000);
    const r = rank([a, b, over], { budget: { amountMinor: 1_000, currency: 'CAD' } });
    expect([rowOf(r, a.listingId).apart, rowOf(r, b.listingId).apart]).toEqual([null, null]);
    expect(rowOf(r, a.listingId).outlier).toMatchObject({ outlier: false, poolStores: 2 });
    expect(rowOf(r, over.listingId).apart).toBe('over_budget');
    expect(r.headline).toMatchObject({ listingId: a.listingId, price: { amountMinor: 900 } });
  });
});

describe('review round 2: deal peers on the result basis (item 4)', () => {
  it('compares delivered totals on the delivered basis, and only rows that have one', () => {
    const h = listing(1_000, { observation: { landed: 1_000 } });
    const l = listing(900, { observation: { landed: 1_200 } });
    const m = listing(1_100, { observation: { landed: 1_150 } });
    const noTotal = listing(800, { observation: { availability: 'unknown' } });
    const r = rank([h, l, m, noTotal], {}, 'delivered');
    expect(r.headline?.listingId).toBe(h.listingId);
    const peers = dealPeers(r, l.listingId);
    expect(peers.map((p) => [p.listingId, p.effective])).toEqual([
      [h.listingId, 1_000],
      [m.listingId, 1_150],
    ]);
    const judge = (x: RankListing, amount: number) =>
      judgeOne(
        { ...x, observation: { ...(x.observation as RankObservation), effective: amount } },
        r,
      );
    expect(judge(l, 1_200).label).not.toBe('cheapest_of_n');
    expect(judge(h, 1_000).label).toBe('cheapest_of_n');
  });
});

describe('review round 2: one bad listing is set apart, the rest ranked (item 5)', () => {
  const bad: readonly (readonly [string, ListingOverrides])[] = [
    [
      'an observation time that is not a S§4 instant',
      { observation: { observedAt: '2026-12-08 10:00' } },
    ],
    ['another bad time', { observation: { observedAt: '2026-02-30T10:00:00.000Z' } }],
    [
      'a decidedBy outside its vocabulary',
      { verdict: { relation: 'exact', decidedBy: 'llm' as DecidedBy } },
    ],
    [
      'a relation outside its vocabulary',
      { verdict: { relation: 'same' as MatchRelation, decidedBy: 'rules' } },
    ],
    ['a condition outside its vocabulary', { condition: 'mint' as Condition }],
    ['a trust tier outside its vocabulary', { trustTier: 'trusted' as TrustTier }],
    ['a channel outside its vocabulary', { channel: 'auction' as ListingChannel }],
    ['a store id that is not an id', { storeId: 0 }],
    ['an observation id that is not an id', { observation: { id: -3 } }],
    ['a negative amount', { observation: { effective: -1 } }],
    ['an amount beside unknown currency', { observation: { currency: 'unknown', effective: 5 } }],
    ['a delivered total under the item price', { observation: { landed: 10 } }],
    ['a fractional amount', { observation: { effective: 1.5 } }],
    ['an amount beyond the safe range', { observation: { landed: 2 ** 53 } }],
    [
      'a stock value outside its vocabulary',
      { observation: { availability: 'maybe' as Availability } },
    ],
  ];
  for (const [name, overrides] of bad) {
    it(`sets apart ${name}`, () => {
      const good = listing(1_000);
      const broken = listing(500, overrides);
      const r = rank([broken, good]);
      expect(r.headline?.listingId).toBe(good.listingId);
      const row = rowOf(r, broken.listingId);
      expect(row).toMatchObject({
        apart: 'invalid_listing',
        group: null,
        section: null,
        exclusions: ['invalid_listing'],
        price: null,
        delivered: null,
      });
      expect(row.problem?.length).toBeGreaterThan(0);
      expect(row.problem?.length).toBeLessThanOrEqual(200);
      expect(r.apart.map((x) => x.listingId)).toEqual([broken.listingId]);
    });
  }

  it('still refuses the run for its own input', () => {
    const a = listing(1);
    expect(rankResult({ intent: INTENT, listings: [a, a] }).ok).toBe(false);
    const jpy = { ...INTENT, budget: { amountMinor: 1_000, currency: 'JPY' as const } };
    expect(rankResult({ intent: jpy, listings: [listing(900)] }).ok).toBe(false);
  });
});

describe('review round 3: the bulk of a set is never the outlier (ruling A)', () => {
  const outliers = (r: SearchResult) => r.apart.filter((x) => x.apart === 'outlier');

  it('headlines 100 beside a second 100 and a lost decimal point at 10,000', () => {
    const a = listing(100_00);
    const b = listing(100_00);
    const bad = listing(10_000_00);
    const r = rank([a, b, bad]);
    expect(outliers(r)).toEqual([]);
    expect(r.headline?.price.amountMinor).toBe(100_00);
    expect(r.headline?.listingId).not.toBe(bad.listingId);
  });

  it('leaves judgeDeal its plain rule: the kept 100 is denied "cheapest of N" as an outlier', () => {
    // The ranker's bulk guard keeps both 100s; judgeDeal's own check (the plain rule, as alerts
    // use it) still finds 100 under 50% of the others' median 5050, so no label: the safe side.
    const a = listing(100_00);
    const b = listing(100_00);
    const r = rank([a, b, listing(10_000_00)]);
    expect(r.headline?.listingId).toBe(a.listingId);
    const judged = judgeOne(a, r);
    expect(judged.label).toBeNull();
    expect(judged.unjudged).toContainEqual({ tier: 'cheapest_of_n', reason: 'outlier' });
  });

  it('headlines a retail 100 when one marketplace listing asks 10,000', () => {
    const r = rank([
      listing(100_00),
      listing(100_00),
      listing(10_000_00, { channel: 'marketplace' }),
    ]);
    expect(outliers(r)).toEqual([]);
    expect(r.headline?.price.amountMinor).toBe(100_00);
  });

  it('headlines 900 under a budget of 1,000 beside 950 and 5,000', () => {
    const a = listing(900);
    const r = rank([a, listing(950), listing(5_000)], {
      budget: { amountMinor: 1_000, currency: 'CAD' },
    });
    expect(r.headline?.listingId).toBe(a.listingId);
  });

  it('still sets apart a lone 10 beside three at 100', () => {
    const cheap = listing(10);
    const r = rank([cheap, listing(100), listing(100), listing(100)]);
    expect(outliers(r).map((x) => x.listingId)).toEqual([cheap.listingId]);
    expect(r.headline?.price.amountMinor).toBe(100);
  });

  it('sets neither 100 apart beside two at 200, four stores (PR 73, round 4: M1)', () => {
    // Was: both 100s apart, headline 200. Two stores are above 100's bound and one other store
    // agrees with it: 2 is not more than 1 + 1.
    const a = listing(100);
    const b = listing(100);
    const r = rank([a, b, listing(200), listing(200)]);
    expect(outliers(r)).toEqual([]);
    expect(r.headline?.price.amountMinor).toBe(100);
  });

  it('keeps the two-listing rule: 100 beside 250 is set apart', () => {
    const a = listing(100);
    const b = listing(250);
    const r = rank([a, b]);
    expect(ids(outliers(r))).toEqual([a.listingId]);
    expect(r.headline?.listingId).toBe(b.listingId);
  });
});

describe('review round 3: out-of-stock listings are in the comparison set (ruling B)', () => {
  it('sets apart a misread 0.01 in stock beside three at 1,000.00 out of stock: no headline', () => {
    const misread = listing(1);
    const real = [1, 2, 3].map(() => listing(100_000, { observation: { availability: 'out' } }));
    const r = rank([misread, ...real]);
    expect(rowOf(r, misread.listingId)).toMatchObject({
      apart: 'outlier',
      outlier: { outlier: true, weak: true, poolStores: 3, above: 3 },
    });
    expect(r.headline).toBeNull();
  });

  it('judges an out-of-stock listing too, though it can never headline', () => {
    const out = listing(1, { observation: { availability: 'out' } });
    const r = rank([out, listing(1_000), listing(1_000), listing(1_000)]);
    expect(rowOf(r, out.listingId)).toMatchObject({
      apart: 'outlier',
      exclusions: ['outlier', 'out_of_stock'],
    });
    expect(r.headline?.price.amountMinor).toBe(1_000);
  });

  it('still leaves listings at a blocked store out of it', () => {
    const cheap = listing(1);
    const blocked = [1, 2, 3].map(() => listing(1_000, { trustTier: 'blocked' }));
    const r = rank([cheap, ...blocked]);
    expect(rowOf(r, cheap.listingId).outlier).toBeNull();
    expect(r.headline?.listingId).toBe(cheap.listingId);
  });
});

describe('review round 3: no dearer row is "cheapest of N" (rulings D and E)', () => {
  it('a stale cheaper headline still denies the label to a dearer fresh row (D)', () => {
    // A is the headline at 100, read 8 days before now; B at 110 and C at 120 are fresh.
    const a = listing(100, { observation: { observedAt: '2026-11-30T10:00:00.000Z' } });
    const b = listing(110);
    const c = listing(120);
    const r = rank([a, b, c]);
    expect(r.headline?.listingId).toBe(a.listingId);
    expect(judgeOne(b, r).label).not.toBe('cheapest_of_n');
    expect(judgeOne(c, r).label).not.toBe('cheapest_of_n');
    // B is given only the cheaper A: judgeDeal leaves it out as stale, and B has no peers.
    expect(dealPeers(r, b.listingId).map((p) => p.listingId)).toEqual([a.listingId]);
    expect(judgeOne(b, r).unjudged).toContainEqual({ tier: 'cheapest_of_n', reason: 'no_peers' });
  });

  it('a fresh cheaper row still makes the reason "not cheapest" (D)', () => {
    const a = listing(100);
    const b = listing(110);
    const r = rank([a, b, listing(120)]);
    expect(judgeOne(b, r).unjudged).toContainEqual({
      tier: 'cheapest_of_n',
      reason: 'not_cheapest',
    });
    expect(judgeOne(a, r)).toMatchObject({
      label: 'cheapest_of_n',
      cheapestOfN: { storeCount: 3 },
    });
  });

  it('a cheaper unstated-condition offer denies the label to a new row (E)', () => {
    const u = listing(80, { condition: 'unknown' });
    const a = listing(100);
    const b = listing(120);
    const r = rank([u, a, b]);
    expect(ids(r.groups.exact)).toEqual([u.listingId, a.listingId, b.listingId]);
    expect(judgeOne(a, r).label).not.toBe('cheapest_of_n');
    expect(judgeOne(b, r).label).not.toBe('cheapest_of_n');
  });

  it('a dearer unstated-condition offer does not, and N counts the row’s own condition (E)', () => {
    const u = listing(130, { condition: 'unknown' });
    const a = listing(100);
    const b = listing(120);
    const r = rank([u, a, b]);
    expect(judgeOne(a, r)).toMatchObject({
      label: 'cheapest_of_n',
      cheapestOfN: { storeCount: 2 },
    });
  });

  it('an unstated-condition offer that could not headline but for its condition does not count (E)', () => {
    for (const overrides of [
      { trustTier: 'caution' },
      { channel: 'marketplace' },
      { observation: { availability: 'out' } },
      { trustTier: 'blocked' },
      { verdict: { relation: 'variant', decidedBy: 'rules' } },
      { observation: { currency: 'USD' } },
    ] as const) {
      const u = listing(80, { condition: 'unknown', ...overrides } as ListingOverrides);
      const a = listing(100);
      const r = rank([u, a, listing(120)]);
      expect([overrides, judgeOne(a, r).label]).toEqual([overrides, 'cheapest_of_n']);
    }
  });
});

describe('review round 3: one malformed listing never throws or refuses the run (ruling G)', () => {
  it('sets apart a listing whose verdict is missing', () => {
    const broken = { ...listing(100), verdict: undefined } as unknown as RankListing;
    const good = listing(120);
    const r = rank([broken, good]);
    expect(rowOf(r, broken.listingId)).toMatchObject({ apart: 'invalid_listing', group: null });
    expect(rowOf(r, broken.listingId).problem).toContain('verdict');
    expect(r.headline?.listingId).toBe(good.listingId);
  });

  it('sets apart a listing whose observation is missing', () => {
    const broken = { ...listing(100), observation: undefined } as unknown as RankListing;
    const good = listing(120);
    const r = rank([broken, good]);
    expect(rowOf(r, broken.listingId)).toMatchObject({ apart: 'invalid_listing', group: null });
    expect(rowOf(r, broken.listingId).problem).toContain('observation');
    expect(r.headline?.listingId).toBe(good.listingId);
  });

  it('sets apart a listing whose options are not an object', () => {
    const broken = { ...listing(100), options: 'Storage: 128 GB' } as unknown as RankListing;
    const r = rank([broken, listing(120)]);
    expect(rowOf(r, broken.listingId).apart).toBe('invalid_listing');
  });

  it('leaves out a listing without a usable id, counts it, and ranks the rest', () => {
    const good = listing(120);
    const noId = [
      { ...listing(100), listingId: 0 },
      { ...listing(100), listingId: -4 },
      { ...listing(100), listingId: 1.5 },
      // Its observation id is the good listing's: that is no reason to refuse the run.
      {
        ...listing(100, { observation: { id: good.observation?.id ?? 0 } }),
        listingId: Number.NaN,
      },
      null,
      'a listing',
    ] as unknown as RankListing[];
    const r = rankResult({ intent: INTENT, listings: [...noId, good] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.headline?.listingId).toBe(good.listingId);
    expect(r.value.leftOut).toEqual({ count: 6, reason: 'no_usable_listing_id' });
    expect([...r.value.groups.exact, ...r.value.apart].map((x) => x.listingId)).toEqual([
      good.listingId,
    ]);
  });

  it('says nothing of listings left out when none was', () => {
    expect(rank([listing(100)])).not.toHaveProperty('leftOut');
  });
});

describe('review round 3: one sort per comparison set (ruling H)', () => {
  it('ranks 20,000 exact listings of one set in well under 2 s, with the same decisions', () => {
    const ls = Array.from({ length: 20_000 }, (_, i) => listing(10_000 + (i % 997)));
    const misread = listing(1);
    const started = Date.now();
    const r = rank([...ls, misread]);
    const ms = Date.now() - started;
    expect(ms).toBeLessThan(2_000);
    expect(rowOf(r, misread.listingId).apart).toBe('outlier');
    expect(r.headline?.price.amountMinor).toBe(10_000);
    expect(r.apart).toHaveLength(1);
  });
});

describe('review rounds 4 and 5: stores are the voices, one price each', () => {
  // Store ids: A = 1, B = 2, ...; t is the plain rule's share for the pool's stores + 1.
  const [A, B, C, D, E, F, G] = [1, 2, 3, 4, 5, 6, 7];
  const at = (price: number, storeId: number, overrides: ListingOverrides = {}) =>
    listing(price, { storeId, ...overrides });
  const outOfStock = (price: number, storeId: number) =>
    at(price, storeId, { observation: { availability: 'out' } });
  const setApart = (r: SearchResult) =>
    r.apart
      .filter((x) => x.apart === 'outlier')
      .map((x) => x.listingId)
      .sort((x, y) => x - y);
  const sorted = (ls: readonly RankListing[]) => ls.map((l) => l.listingId).sort((x, y) => x - y);

  it('100@A, 100@B, 10000@C: nothing apart, headline 100', () => {
    const r = rank([at(100, A), at(100, B), at(10_000, C)]);
    expect(setApart(r)).toEqual([]);
    expect(r.headline?.price.amountMinor).toBe(100);
  });

  it('10@A, 10@A, 10000@B: both 10s apart, headline 10000 (H1)', () => {
    const tens = [at(10, A), at(10, A)];
    const r = rank([...tens, at(10_000, B)]);
    expect(setApart(r)).toEqual(sorted(tens));
    expect(r.headline?.price.amountMinor).toBe(10_000);
  });

  for (const k of [3, 4, 10]) {
    it(`${k} × 10@A beside 10000@B and 12000@C: every 10 apart (H1)`, () => {
      const tens = Array.from({ length: k }, () => at(10, A));
      const r = rank([...tens, at(10_000, B), at(12_000, C)]);
      expect(setApart(r)).toEqual(sorted(tens));
      expect(r.headline?.price.amountMinor).toBe(10_000);
    });
  }

  it('10@A, 10000@B: the 10 apart, headline 10000 (as main)', () => {
    const ten = at(10, A);
    const r = rank([ten, at(10_000, B)]);
    expect(setApart(r)).toEqual([ten.listingId]);
    expect(r.headline?.price.amountMinor).toBe(10_000);
  });

  it('4999@A, 10000@B, 12000@C: 4999 apart (as main)', () => {
    const cheap = at(4_999, A);
    const r = rank([cheap, at(10_000, B), at(12_000, C)]);
    expect(setApart(r)).toEqual([cheap.listingId]);
    expect(rowOf(r, cheap.listingId).outlier).toMatchObject({
      outlier: true,
      thresholdBp: 5000,
      median: { amountMinor: 11_000 },
      above: 2,
      agree: 0,
    });
    expect(r.headline?.price.amountMinor).toBe(10_000);
  });

  it('5499@A, 10000@B, 12000@C: nothing apart, headline 5499 (a difference from main)', () => {
    // 10000 is within the band of 5499 (10000 × 50% ≤ 5499 ≤ 10000 ÷ 50%): one store holds the
    // price, one contradicts it, so it is not set apart. Alerts keep the plain rule.
    const cheap = at(5_499, A);
    const r = rank([cheap, at(10_000, B), at(12_000, C)]);
    expect(setApart(r)).toEqual([]);
    expect(rowOf(r, cheap.listingId).outlier).toMatchObject({ outlier: false, above: 1, agree: 1 });
    expect(r.headline?.listingId).toBe(cheap.listingId);
  });

  it('900@A, 950@B, 5000@C under a budget of 1000: headline 900', () => {
    const r = rank([at(900, A), at(950, B), at(5_000, C)], {
      budget: { amountMinor: 1_000, currency: 'CAD' },
    });
    expect(setApart(r)).toEqual([]);
    expect(r.headline?.price.amountMinor).toBe(900);
  });

  it('100 at three stores and 200 at three other stores: nothing apart, headline 100 (M1)', () => {
    const r = rank([at(100, A), at(100, B), at(100, C), at(200, D), at(200, E), at(200, F)]);
    expect(setApart(r)).toEqual([]);
    expect(r.headline?.price.amountMinor).toBe(100);
  });

  it('in stock 15000@A, out of stock 31000@B: headline 15000, nothing apart (H2)', () => {
    const inStock = at(15_000, A);
    const r = rank([inStock, outOfStock(31_000, B)]);
    expect(setApart(r)).toEqual([]);
    expect(r.headline?.listingId).toBe(inStock.listingId);
    // One out-of-stock store alone is not enough (round 5: nor is any number within 4 times).
    expect(rowOf(r, inStock.listingId).outlier).toMatchObject({
      outlier: false,
      weak: true,
      poolStores: 1,
      above: 1,
    });
  });

  it('in stock 15000@A, 15100@B, 15200@C, out of stock 30000 at four more stores: headline 15000 (H2)', () => {
    const first = at(15_000, A);
    const r = rank([
      first,
      at(15_100, B),
      at(15_200, C),
      outOfStock(30_000, D),
      outOfStock(30_000, E),
      outOfStock(30_000, F),
      outOfStock(30_000, G),
    ]);
    expect(setApart(r)).toEqual([]);
    expect(r.headline?.listingId).toBe(first.listingId);
    // Buyable offers are judged by buyable offers.
    expect(rowOf(r, first.listingId).outlier).toMatchObject({ weak: false, poolStores: 2 });
  });

  it('in stock 1@A, out of stock 10000@B and 10000@C: the 1 apart, no headline', () => {
    const one = at(1, A);
    const r = rank([one, outOfStock(10_000, B), outOfStock(10_000, C)]);
    expect(setApart(r)).toEqual([one.listingId]);
    expect(rowOf(r, one.listingId).outlier).toMatchObject({
      outlier: true,
      weak: true,
      above: 2,
      far: true,
    });
    expect(r.headline).toBeNull();
    expect(r.noHeadline).toBe('none_qualifies');
  });

  it('10@A, 10@B, 10000@C, 12000@D: both 10s apart, headline 10000 (round 5; was: kept)', () => {
    // Round 4 kept them (2 above is not more than 1 agreeing + 1). Round 5: beyond 4 times, and
    // as many stores contradict as hold the price, its own included.
    const tens = [at(10, A), at(10, B)];
    const r = rank([...tens, at(10_000, C), at(12_000, D)]);
    expect(setApart(r)).toEqual(sorted(tens));
    expect(r.headline?.price.amountMinor).toBe(10_000);
  });

  it('10@A beside 20@B, and beside 20@B three times: the 10 is not set apart in either', () => {
    // t is taken from stores, not listings: B listing its product three more times does not move
    // A's share from 50% to 60%.
    for (const copies of [1, 3]) {
      const ten = at(10, A);
      const r = rank([ten, ...Array.from({ length: copies }, () => at(20, B))]);
      expect([copies, setApart(r)]).toEqual([copies, []]);
      expect(rowOf(r, ten.listingId).outlier).toMatchObject({
        thresholdBp: 5000,
        poolStores: 1,
      });
      expect(r.headline?.listingId).toBe(ten.listingId);
    }
  });

  it('never judges a listing against its own store, and judges nothing without a witness', () => {
    const a = at(1, A);
    const b = at(10_000, A);
    const r = rank([a, b]);
    expect(setApart(r)).toEqual([]);
    expect(rowOf(r, a.listingId).outlier).toBeNull();
    expect(rowOf(r, b.listingId).outlier).toBeNull();
    expect(r.headline?.listingId).toBe(a.listingId);
  });

  it('judges an out-of-stock listing against every other store, of any stock', () => {
    const out = outOfStock(10, A);
    const r = rank([out, at(10_000, B), outOfStock(12_000, C)]);
    expect(rowOf(r, out.listingId)).toMatchObject({
      apart: 'outlier',
      outlier: { outlier: true, weak: false, poolStores: 2, far: true },
    });
  });
});

describe('review round 4: a slim outlier record (rule 5, M5)', () => {
  it('carries the decision, the median, the threshold and the counts, and no list of ids', () => {
    const cheap = listing(4_999, { storeId: 1 });
    const r = rank([cheap, listing(10_000, { storeId: 2 }), listing(12_000, { storeId: 3 })]);
    expect(rowOf(r, cheap.listingId).outlier).toEqual({
      outlier: true,
      thresholdBp: 5000,
      median: { amountMinor: 11_000, currency: 'CAD' },
      threshold: { amountMinor: 5_500, currency: 'CAD' },
      poolStores: 2,
      above: 2,
      agree: 0,
      weak: false,
      far: false,
    });
  });

  it('keeps a serialised result of 1,000 listings under 1 MB', () => {
    const ls = Array.from({ length: 1_000 }, (_, i) =>
      listing(10_000 + (i % 97), { storeId: 1 + (i % 400) }),
    );
    const json = JSON.stringify(rank(ls));
    expect(json.length).toBeLessThan(1_000_000);
  });

  it('ranks 20,000 listings at 5,000 stores in under 1 s', () => {
    const ls = Array.from({ length: 20_000 }, (_, i) =>
      listing(i % 50 === 0 ? 1 + (i % 7) : 10_000 + ((i * 7919) % 5_000), {
        storeId: 1 + (i % 5_000),
        ...(i % 9 === 0 ? { observation: { availability: 'out' as const } } : {}),
      }),
    );
    const started = Date.now();
    const r = rank(ls);
    const ms = Date.now() - started;
    expect(ms).toBeLessThan(1_000);
    expect(r.headline).not.toBeNull();
    expect(r.apart.filter((x) => x.apart === 'outlier').length).toBeGreaterThan(0);
  });

  it('ranks 20,000 listings at one store in under 1 s', () => {
    const ls = Array.from({ length: 20_000 }, (_, i) =>
      listing(1 + ((i * 7919) % 50_000), {
        storeId: 1,
        ...(i % 9 === 0 ? { observation: { availability: 'out' as const } } : {}),
      }),
    );
    const started = Date.now();
    const r = rank(ls);
    const ms = Date.now() - started;
    expect(ms).toBeLessThan(1_000);
    // One store has nothing to be judged against.
    expect(r.groups.exact.every((x) => x.outlier === null)).toBe(true);
  });
});

describe('review round 4: an unstated condition may headline (rule 6)', () => {
  it('headlines a retail offer of unstated condition when new was asked, and says its condition', () => {
    const unstated = listing(900, { condition: 'unknown' });
    const r = rank([unstated, listing(1_000)]);
    expect(rowOf(r, unstated.listingId).exclusions).toEqual([]);
    expect(r.headline).toMatchObject({ listingId: unstated.listingId, condition: 'unknown' });
  });

  it('says the condition of a new headline too', () => {
    const a = listing(900);
    expect(rank([a]).headline).toMatchObject({ listingId: a.listingId, condition: 'new' });
  });

  it('lets an offer that states new win a tie at equal price, whatever the input order', () => {
    for (const unstatedFirst of [true, false]) {
      const unstated = listing(1_000, { condition: 'unknown' });
      const stated = listing(1_000);
      const r = rank(unstatedFirst ? [unstated, stated] : [stated, unstated]);
      expect(r.headline).toMatchObject({ listingId: stated.listingId, condition: 'new' });
    }
  });

  it('never headlines a marketplace offer of unstated condition', () => {
    const market = listing(900, { condition: 'unknown', channel: 'marketplace' });
    const r = rank([market]);
    expect(r.headline).toBeNull();
    expect(rowOf(r, market.listingId).exclusions).toEqual([
      'condition_unknown',
      'marketplace_listing',
    ]);
  });

  it('keeps an unstated condition from the headline when new was not asked', () => {
    for (const conditions of [['refurbished'], ['used_good', 'unknown']] as const) {
      const unstated = listing(900, { condition: 'unknown' });
      const r = rank([unstated], { conditions: [...conditions] });
      expect(r.headline).toBeNull();
      expect(rowOf(r, unstated.listingId).exclusions).toEqual(['condition_unknown']);
    }
  });

  it('gives a row of unstated condition no peers, so no "cheapest of N" label (Q1)', () => {
    const unstated = listing(900, { condition: 'unknown' });
    const other = listing(950, { condition: 'unknown' });
    const r = rank([unstated, other, listing(1_000)]);
    expect(r.headline?.listingId).toBe(unstated.listingId);
    expect(dealPeers(r, unstated.listingId)).toEqual([]);
    expect(judgeOne(unstated, r).label).toBeNull();
  });

  it('denies "cheapest of N" to a new row dearer than an unstated-condition headline (Q2)', () => {
    const unstated = listing(900, { condition: 'unknown' });
    const a = listing(1_000);
    const b = listing(1_100);
    const r = rank([unstated, a, b]);
    expect(r.headline?.listingId).toBe(unstated.listingId);
    // Only its strictly cheaper peers of its own condition: none, so judgeDeal finds no peers.
    expect(dealPeers(r, a.listingId)).toEqual([]);
    expect(judgeOne(a, r).label).not.toBe('cheapest_of_n');
    expect(dealPeers(r, b.listingId).map((p) => p.listingId)).toEqual([a.listingId]);
    expect(judgeOne(b, r).label).not.toBe('cheapest_of_n');
  });

  it('lets a new row cheaper than every unstated-condition row carry the label (Q2)', () => {
    const a = listing(900);
    const b = listing(1_000);
    const r = rank([a, b, listing(950, { condition: 'unknown' })]);
    expect(r.headline?.listingId).toBe(a.listingId);
    expect(judgeOne(a, r)).toMatchObject({
      label: 'cheapest_of_n',
      cheapestOfN: { storeCount: 2 },
    });
  });
});

describe('review round 4: one malformed listing never refuses the run (rule 7)', () => {
  it('ranks the run when a malformed listing shares an observation id with a valid one', () => {
    const good = listing(1_100);
    const bogus = listing(1_000, {
      channel: 'bogus' as ListingChannel,
      observation: { id: good.observation?.id ?? 0 },
    });
    const r = rankResult({ intent: INTENT, listings: [good, bogus] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.headline?.listingId).toBe(good.listingId);
    expect(r.value.apart.map((x) => [x.listingId, x.apart])).toEqual([
      [bogus.listingId, 'invalid_listing'],
    ]);
  });

  it('leaves out a malformed listing that shares a listing id with a valid one, and counts it', () => {
    const good = listing(1_100);
    const bogus = {
      ...listing(1_000, { channel: 'bogus' as ListingChannel }),
      listingId: good.listingId,
    };
    for (const listings of [
      [good, bogus],
      [bogus, good],
    ]) {
      const r = rankResult({ intent: INTENT, listings });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.value.headline?.listingId).toBe(good.listingId);
      expect(r.value.apart).toEqual([]);
      expect(r.value.leftOut).toEqual({ count: 1, reason: 'no_usable_listing_id' });
    }
  });

  it('still refuses two valid listings sharing an observation id', () => {
    const a = listing(1);
    const b = listing(2, { observation: { id: a.observation?.id ?? 0 } });
    const r = rankResult({ intent: INTENT, listings: [a, b] });
    expect(r.ok ? null : r.refusal.code).toBe('duplicate_observation');
  });

  it('counts a single listing left out', () => {
    const r = rankResult({
      intent: INTENT,
      listings: [listing(100), null] as unknown as RankListing[],
    });
    expect(r.ok && r.value.leftOut).toEqual({ count: 1, reason: 'no_usable_listing_id' });
  });

  it('sets apart a listing whose host is not text', () => {
    const broken = { ...listing(100), host: 5 } as unknown as RankListing;
    const good = listing(120);
    const r = rank([broken, good]);
    expect(rowOf(r, broken.listingId)).toMatchObject({
      apart: 'invalid_listing',
      host: '',
      problem: 'host is not text',
    });
    expect(r.headline?.listingId).toBe(good.listingId);
  });

  it('says no_listings when every listing was left out', () => {
    const r = rankResult({ intent: INTENT, listings: [null, 5] as unknown as RankListing[] });
    expect(r.ok && r.value).toMatchObject({
      headline: null,
      noHeadline: 'no_listings',
      leftOut: { count: 2, reason: 'no_usable_listing_id' },
    });
  });
});

describe('review round 5: the named cases of the amended rule', () => {
  const [A, B, C, D, E, F, G, H, I] = [1, 2, 3, 4, 5, 6, 7, 8, 9];
  const at = (price: number, storeId: number, overrides: ListingOverrides = {}) =>
    listing(price, { storeId, ...overrides });
  const oos = (price: number, storeId: number) =>
    at(price, storeId, { observation: { availability: 'out' } });
  const setApart = (r: SearchResult) =>
    r.apart
      .filter((x) => x.apart === 'outlier')
      .map((x) => x.listingId)
      .sort((x, y) => x - y);
  const sorted = (ls: readonly RankListing[]) => ls.map((l) => l.listingId).sort((x, y) => x - y);

  it('3: 10@A, 10@B, 1000@C, 1100@D: both 10s apart, headline 1000 (B1)', () => {
    const tens = [at(10, A), at(10, B)];
    const r = rank([...tens, at(1_000, C), at(1_100, D)]);
    expect(setApart(r)).toEqual(sorted(tens));
    expect(rowOf(r, tens[0]?.listingId ?? 0).outlier).toMatchObject({
      thresholdBp: 6000,
      poolStores: 3,
      above: 2,
      agree: 1,
      far: true,
    });
    expect(r.headline?.price.amountMinor).toBe(1_000);
  });

  it('3: an accessory at 15@A, 15@B beside 800@C, 820@D: the 15s apart (B1)', () => {
    const fifteens = [at(15, A), at(15, B)];
    const r = rank([...fifteens, at(800, C), at(820, D)]);
    expect(setApart(r)).toEqual(sorted(fifteens));
    expect(r.headline?.price.amountMinor).toBe(800);
  });

  it('4: 10@A, 10@B, 1000@C: nothing apart, headline 10 (two stores against one: the limit)', () => {
    const r = rank([at(10, A), at(10, B), at(1_000, C)]);
    expect(setApart(r)).toEqual([]);
    expect(r.headline?.price.amountMinor).toBe(10);
  });

  it('5: about 50 at four stores beside about 100 at five: nothing apart, headline 50 (B2)', () => {
    const r = rank([
      at(50, A),
      at(50, B),
      at(52, C),
      at(51, D),
      at(100, E),
      at(100, F),
      at(99, G),
      at(101, H),
      at(100, I),
    ]);
    expect(setApart(r)).toEqual([]);
    expect(r.headline?.price.amountMinor).toBe(50);
  });

  it('11: 40@A, 100@B, 41@C oos, 42@D oos: nothing apart, headline 40 (B4)', () => {
    const forty = at(40, A);
    const r = rank([forty, at(100, B), oos(41, C), oos(42, D)]);
    expect(setApart(r)).toEqual([]);
    // The out-of-stock stores back the price (agree counts listings of any stock).
    expect(rowOf(r, forty.listingId).outlier).toMatchObject({ poolStores: 1, agree: 2 });
    expect(r.headline?.listingId).toBe(forty.listingId);
  });

  it('12: 45@A, 100@B, 10@C, and the same with B listing 100 five times: the same decisions (B5)', () => {
    const decisions = (copies: number) => {
      const ls = [at(45, A), ...Array.from({ length: copies }, () => at(100, B)), at(10, C)];
      const r = rank(ls);
      return ls.map((l) => [l.observation?.effective, rowOf(r, l.listingId).apart]);
    };
    const once = decisions(1);
    const five = decisions(5);
    expect(once).toEqual([
      [45, null],
      [100, null],
      [10, 'outlier'],
    ]);
    expect(five).toEqual([
      [45, null],
      ...Array.from({ length: 5 }, () => [100, null]),
      [10, 'outlier'],
    ]);
  });

  it('13: 15000@A beside out-of-stock 31000@B, and 30500@C too: headline 15000 (B6)', () => {
    for (const extra of [[], [oos(30_500, C)]]) {
      const head = at(15_000, A);
      const r = rank([head, oos(31_000, B), ...extra]);
      expect([extra.length, setApart(r)]).toEqual([extra.length, []]);
      expect(r.headline?.listingId).toBe(head.listingId);
    }
  });

  it('a fourth store can flip a price near the bound: 55 beside 100, 100 kept, beside a third 100 apart', () => {
    // The Phase 1 share steps from one half to six tenths at four stores, as under the plain rule.
    const kept = at(55, A);
    const r3 = rank([kept, at(100, B), at(100, C)]);
    expect(setApart(r3)).toEqual([]);
    const flipped = at(55, A);
    const r4 = rank([flipped, at(100, B), at(100, C), at(100, D)]);
    expect(setApart(r4)).toEqual([flipped.listingId]);
    // Not any fourth store: one within the band backs it (agree 1, and 100 is not beyond 4 × 55).
    const backed = at(55, A);
    const r5 = rank([backed, at(100, B), at(100, C), at(60, D)]);
    expect(setApart(r5)).toEqual([]);
  });

  it('keeps "cheapest of N" within the row’s own condition beside a cheaper refurbished headline', () => {
    // Not changed in round 5 (recorded for the results board).
    const refurb = at(80, A, { condition: 'refurbished' });
    const own = at(100, B);
    const r = rank([refurb, own, at(110, C), at(112, D)], { conditions: ['new', 'refurbished'] });
    expect(r.headline?.listingId).toBe(refurb.listingId);
    expect(judgeOne(own, r)).toMatchObject({
      label: 'cheapest_of_n',
      cheapestOfN: { storeCount: 3 },
    });
  });
});

describe('review round 5: a malformed intent is a refusal, never a throw (C3)', () => {
  const malformed: readonly (readonly [string, unknown])[] = [
    ['no location', { ...INTENT, location: undefined }],
    ['a location that is not an object', { ...INTENT, location: 'CA' }],
    ['no conditions', { ...INTENT, conditions: undefined }],
    ['conditions that are not a list', { ...INTENT, conditions: 'new' }],
    ['a condition outside its vocabulary', { ...INTENT, conditions: ['mint'] }],
    ['no must-haves', { ...INTENT, mustHave: undefined }],
    [
      'a must-have whose attribute is not text',
      { ...INTENT, mustHave: [{ attribute: 5, value: 'x' }] },
    ],
    ['a must-have that is not an object', { ...INTENT, mustHave: [null] }],
    ['an intent that is not an object', null],
  ];
  for (const [name, intent] of malformed) {
    it(`refuses ${name} with invalid_intent`, () => {
      const r = rankResult({ intent: intent as RankIntent, listings: [listing(100)] });
      expect(r.ok ? null : r.refusal.code).toBe('invalid_intent');
    });
  }

  it('refuses a budget that is missing or not an object', () => {
    for (const budget of [undefined, 'CAD 10', 1_000]) {
      const r = rankResult({
        intent: { ...INTENT, budget } as unknown as RankIntent,
        listings: [listing(100)],
      });
      expect([budget, r.ok ? null : r.refusal.code]).toEqual([budget, 'invalid_intent']);
    }
  });

  it('refuses the intent’s own values with invalid_intent too', () => {
    for (const intent of [
      { ...INTENT, currency: 'XXX' },
      { ...INTENT, location: { country: '', postalCode: null } },
      { ...INTENT, budget: { amountMinor: 1_000, currency: 'JPY' } },
    ]) {
      const r = rankResult({ intent: intent as RankIntent, listings: [listing(100)] });
      expect(r.ok ? null : r.refusal.code).toBe('invalid_intent');
    }
  });
});

describe('review round 6: an input that is not one is refused, never thrown', () => {
  it('refuses a null input and listings that are not a list with invalid_input', () => {
    for (const input of [
      null,
      undefined,
      { intent: INTENT },
      { intent: INTENT, listings: null },
      { intent: INTENT, listings: 'a listing' },
    ]) {
      const r = rankResult(input as unknown as RankInput);
      expect(r.ok ? null : r.refusal.code).toBe('invalid_input');
    }
  });
});
