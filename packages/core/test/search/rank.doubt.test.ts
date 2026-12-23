// P2-J2: a model's doubt and the outlier rule (S§5.5). A row the code tiers call exact and a model
// `unknown` vouches for no price, and still contradicts one; a row a model calls something else is no
// voice. Named cases, then every mix of two to four shops, then the seeded random runs.
import type { DecidedBy, MatchRelation } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import {
  type RankListing,
  rankResult,
  type SearchResult,
  TITLE_CONDITIONS,
  type TitleCondition,
} from '../../src/index.ts';
import { generator, INTENT, listing, pick } from './fixtures.ts';
import { allRows, randomRun } from './runs.ts';

/** What the judge says of a row; `none`: it gave no answer, or was not asked. */
type Says = 'exact' | 'unknown' | 'variant' | 'none';
interface Shop {
  readonly price: number;
  readonly code: 'exact' | 'unknown';
  readonly says: Says | 'person';
}
const shop = (price: number, says: Shop['says'], code: Shop['code'] = 'exact'): Shop => ({
  ...{ price, says, code },
});

const verdictOf = ({ code, says }: Shop): Pick<RankListing, 'verdict' | 'codeRelation'> => {
  if (says === 'none') return { verdict: { relation: code, decidedBy: 'rules' } };
  if (says === 'person') return { verdict: { relation: 'exact', decidedBy: 'person' } };
  return { verdict: { relation: says, decidedBy: 'model' }, codeRelation: code };
};

function ranked(listings: readonly RankListing[], intent = INTENT): SearchResult {
  const r = rankResult({ intent, listings });
  if (!r.ok) throw new Error(`${r.refusal.code} ${r.refusal.detail}`);
  return r.value;
}

/** The prices set apart, the headline's price and its count of stores. */
function stands(shops: readonly Shop[]) {
  const result = ranked(shops.map((s) => listing(s.price, verdictOf(s))));
  const { headline } = result;
  return {
    apart: result.apart.filter((r) => r.apart === 'outlier').map((r) => r.price?.amountMinor),
    headline: headline && [headline.price.amountMinor, headline.qualifiedStores],
  };
}
const dear = (says: Shop['says'], code?: Shop['code']) =>
  [10_000, 10_100, 10_200].map((price) => shop(price, says, code));

describe('a price three dearer shops contradict', () => {
  it.each<[string, Shop[], ReturnType<typeof stands>]>([
    ['no model', [shop(2_000, 'none'), ...dear('none')], { apart: [2_000], headline: [10_000, 3] }],
    [
      'all confirmed',
      [shop(2_000, 'exact'), ...dear('exact')],
      { apart: [2_000], headline: [10_000, 3] },
    ],
    [
      'it confirmed, they in doubt: nothing headlines',
      [shop(2_000, 'exact'), ...dear('unknown')],
      { apart: [2_000], headline: null },
    ],
    [
      'it not answered, they in doubt: nothing headlines',
      [shop(2_000, 'none'), ...dear('unknown')],
      { apart: [2_000], headline: null },
    ],
    [
      'they are something else: it is released',
      [shop(2_000, 'exact'), ...dear('variant')],
      { apart: [], headline: [2_000, 1] },
    ],
    [
      'two in doubt, one confirmed: that one headlines',
      [
        shop(2_000, 'exact'),
        shop(10_000, 'unknown'),
        shop(10_100, 'unknown'),
        shop(10_200, 'exact'),
      ],
      { apart: [2_000], headline: [10_200, 1] },
    ],
    [
      'every row in doubt',
      [shop(2_000, 'unknown'), ...dear('unknown')],
      { apart: [2_000], headline: null },
    ],
    [
      'a person confirmed it, they in doubt: a person’s word is on the product, not the price',
      [shop(2_000, 'person'), ...dear('unknown')],
      { apart: [2_000], headline: null },
    ],
    [
      'a person confirmed one of them',
      [
        shop(2_000, 'exact'),
        shop(10_000, 'person'),
        shop(10_100, 'unknown'),
        shop(10_200, 'unknown'),
      ],
      { apart: [2_000], headline: [10_000, 1] },
    ],
    [
      'the code tiers could not tell either, and the judge confirmed them',
      [shop(2_000, 'exact'), ...dear('exact', 'unknown')],
      { apart: [2_000], headline: [10_000, 3] },
    ],
    [
      'the code tiers could not tell, nor the judge: no voices',
      [shop(2_000, 'exact'), ...dear('unknown', 'unknown')],
      { apart: [], headline: [2_000, 1] },
    ],
  ])('%s', (_, shops, expected) => {
    expect(stands(shops)).toEqual(expected);
  });
});

it('a row in doubt vouches for no price: 10 is apart though 20 was its voucher, and 30 headlines', () => {
  const at = (says: Says) => [shop(1_000, 'exact'), shop(2_000, says), shop(3_000, 'exact')];
  expect(stands(at('exact'))).toEqual({ apart: [], headline: [1_000, 3] });
  expect(stands(at('unknown'))).toEqual({ apart: [1_000], headline: [3_000, 1] });
});

it('a row in doubt says how its own price stands to the others’', () => {
  const rows = allRows(
    ranked([
      listing(10_000),
      listing(10_100, verdictOf(shop(10_100, 'unknown'))),
      listing(10_200, verdictOf(shop(10_200, 'unknown', 'unknown'))),
    ]),
  );
  const own = (price: number) => rows.find((r) => r.price?.amountMinor === price)?.outlier;
  expect(own(10_100)).toMatchObject({ outlier: false });
  expect(own(10_200)).toBeNull();
});

it('a price in doubt contradicts alone: 49.99 beside it is apart, and nothing headlines', () => {
  // One product of the recorded run (P2-J1, trial 1): the cost of the rule on an honest offer.
  const at = (says: Says) => [shop(4_999, 'exact', 'unknown'), shop(14_375, says)];
  expect(stands(at('unknown'))).toEqual({ apart: [4_999], headline: null });
  expect(stands(at('variant'))).toEqual({ apart: [], headline: [4_999, 1] });
});

it('a doubt is a model’s alone: a person’s `unknown` is no voice', () => {
  const rows = [
    listing(2_000),
    ...[10_000, 10_100, 10_200].map((price) =>
      listing(price, {
        verdict: { relation: 'unknown', decidedBy: 'person' },
        codeRelation: 'exact',
      }),
    ),
  ];
  expect(ranked(rows).headline?.price.amountMinor).toBe(2_000);
});

it('codeRelation outside its vocabulary is that listing’s problem', () => {
  const bad = listing(2_000, { codeRelation: 'same' as MatchRelation });
  const row = ranked([bad, listing(3_000)]).apart.find((r) => r.listingId === bad.listingId);
  expect(row).toMatchObject({
    apart: 'invalid_listing',
    problem: 'codeRelation is outside its vocabulary',
  });
});

it('every mix of two to four shops: doubt alone releases no row', () => {
  const PRICES = [1_000, 2_000, 3_000, 3_100, 4_500, 6_000, 10_000, 10_100];
  const KINDS = (['exact', 'unknown'] as const).flatMap((code) =>
    (['exact', 'unknown', 'variant', 'none'] as const).map((says) => ({ code, says })),
  );
  const isExact = ({ code, says }: Shop) => (says === 'none' ? code : says) === 'exact';
  const known = new Map<string, ReadonlySet<number | undefined>>();
  /** The prices set apart, by what the ranking is given of each shop. */
  const apart = (shops: readonly Shop[]) => {
    const key = shops.map((s) => `${s.price}${s.code}${s.says}`).join();
    const found = known.get(key) ?? new Set(stands(shops).apart);
    known.set(key, found);
    return found;
  };
  const wrong = { releasedFromMain: 0, releasedFromConfirmed: 0 };
  const seen = { mixes: 0, apartOnMain: 0, apartAmongConfirmed: 0, released: 0 };
  const check = (shops: readonly Shop[]) => {
    seen.mixes += 1;
    const now = apart(shops);
    // Without the judge on the rows that are exact by the rules; it is asked about the others only.
    const main = apart(
      shops.filter((s) => s.code === 'exact' || isExact(s)).map((s) => shop(s.price, 'none')),
    );
    // Among the rows that end exact, and no other.
    const confirmed = apart(shops.filter(isExact).map((s) => shop(s.price, 'none')));
    const definite = shops.some((s) => s.says === 'variant');
    for (const s of shops.filter(isExact)) {
      if (main.has(s.price)) seen.apartOnMain += 1;
      if (confirmed.has(s.price)) seen.apartAmongConfirmed += 1;
      if (now.has(s.price)) continue;
      if (main.has(s.price)) definite ? seen.released++ : wrong.releasedFromMain++;
      if (confirmed.has(s.price)) wrong.releasedFromConfirmed += 1;
    }
  };
  const walk = (from: number, shops: readonly Shop[]) => {
    if (shops.length >= 2) check(shops);
    if (shops.length === 4) return;
    for (let i = from; i < PRICES.length; i++) {
      for (const kind of KINDS) walk(i + 1, [...shops, { price: PRICES[i] as number, ...kind }]);
    }
  };
  walk(0, []);
  expect(wrong).toEqual({ releasedFromMain: 0, releasedFromConfirmed: 0 });
  expect(seen.mixes).toBe(317_184);
  // The rule is at work in these mixes, and a definite other answer does release rows.
  expect(Math.min(...Object.values(seen))).toBeGreaterThan(1_000);
}, 60_000);

it('the random runs, their exact rows in doubt in any mix: no row apart as an outlier is released', () => {
  let apartBefore = 0;
  for (let seed = 1; seed <= 400; seed++) {
    const run = randomRun(seed);
    const rand = generator(seed ^ 0x5eed);
    const listings = run.listings.map((l) => ({
      ...l,
      titleCondition: pick<TitleCondition | null>(rand, [null, null, null, ...TITLE_CONDITIONS]),
    }));
    const outliers = (given: readonly RankListing[]) =>
      allRows(ranked(given, run.intent)).flatMap((r) => (r.outlier?.outlier ? [r.listingId] : []));
    const before = outliers(listings);
    apartBefore += before.length;
    for (let k = 0; k < 4; k++) {
      const after = outliers(
        listings.map((l) =>
          l.verdict?.relation === 'exact' && rand(2) === 0
            ? {
                ...l,
                verdict: { relation: 'unknown', decidedBy: 'model' as DecidedBy },
                codeRelation: 'exact',
              }
            : l,
        ),
      );
      expect(after).toEqual(expect.arrayContaining(before));
    }
  }
  expect(apartBefore).toBeGreaterThan(50);
});
