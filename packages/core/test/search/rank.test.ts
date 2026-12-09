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
      name: 'an unknown condition',
      defect: { condition: 'unknown' },
      exclusions: ['condition_unknown'],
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
        // The budget case: the cheap one is within it and headlines.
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
    const a = listing(100, { condition: 'unknown' });
    const r = rank([a], { conditions: ['new', 'unknown'] });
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
    const a = listing(10, {
      trustTier: 'caution',
      condition: 'unknown',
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
    expect(row.outlier).toMatchObject({
      outlier: true,
      reason: 'under_60_percent_of_median',
      rule: { thresholdBp: 6000, median: { amountMinor: 10_000, currency: 'CAD' } },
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
      reason: 'under_50_percent_of_median',
    });
    const threeAt = withCandidate(5_000, [10_000, 10_000]);
    expect(rowOf(threeAt.r, threeAt.candidate.listingId).apart).toBeNull();
    const two = withCandidate(4_999, [10_000]);
    expect(rowOf(two.r, two.candidate.listingId).apart).toBe('outlier');
    const twoAt = withCandidate(5_000, [10_000]);
    expect(twoAt.r.headline?.listingId).toBe(twoAt.candidate.listingId);
  });

  it('judges nothing with a single listing', () => {
    const a = listing(1);
    expect(rowOf(rank([a]), a.listingId).outlier).toMatchObject({ outlier: false, rule: null });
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

  it('leaves listings in another currency or out of stock out of the median', () => {
    const cheap = listing(5_000);
    const r = rank([
      cheap,
      listing(10_000, { observation: { currency: 'USD' } }),
      listing(10_000, { observation: { availability: 'out' } }),
    ]);
    expect(rowOf(r, cheap.listingId).outlier).toMatchObject({ outlier: false, rule: null });
    expect(r.headline?.listingId).toBe(cheap.listingId);
  });
});

describe('rankResult: ordering', () => {
  it('orders by item price, then out of stock, then without a price', () => {
    const noPrice = listing(0, { observation: null });
    const out = listing(1, { observation: { availability: 'out' } });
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
      listing(9_000, { condition: 'unknown' }),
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
    expect(r.headline).toBeNull();
    // The same price set apart whichever of the two conditions the cheap listing states.
    for (const condition of ['new', 'unknown'] as const) {
      const cheap = listing(55, { condition });
      const others = [
        listing(100),
        listing(100, { condition: 'unknown' }),
        listing(100, { condition: 'unknown' }),
      ];
      const decided = rowOf(rank([cheap, ...others]), cheap.listingId);
      expect([condition, decided.apart, decided.outlier?.listingCount]).toEqual([
        condition,
        'outlier',
        4,
      ]);
    }
  });

  it('judges each used condition apart from new and from the other used conditions', () => {
    const refurb = listing(100, { condition: 'refurbished' });
    const others = [1_000, 1_000, 1_000].map((p) => listing(p, { condition: 'used_good' }));
    const r = rank([refurb, ...others, listing(1_000), listing(1_000)], {
      conditions: ['refurbished', 'used_good', 'new'],
    });
    expect(rowOf(r, refurb.listingId).outlier).toMatchObject({ outlier: false, rule: null });
    expect(r.headline?.listingId).toBe(refurb.listingId);
  });

  it('keeps an over-budget exact listing in the comparison set (a case for the owner)', () => {
    const a = listing(900);
    const b = listing(950);
    const over = listing(5_000);
    const r = rank([a, b, over], { budget: { amountMinor: 1_000, currency: 'CAD' } });
    expect([rowOf(r, a.listingId).apart, rowOf(r, b.listingId).apart]).toEqual([
      'outlier',
      'outlier',
    ]);
    expect(rowOf(r, over.listingId).apart).toBe('over_budget');
    expect(r.headline).toBeNull();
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
