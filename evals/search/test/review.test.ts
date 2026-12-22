import { describe, expect, it } from 'vitest';
import { buildReview, hasLabels, rescoreReview, SearchReviewFile } from '../lib/review.ts';
import type { SearchQuery } from '../lib/set.ts';
import { at, record, row } from './synthetic.ts';

const query = (productId: string): SearchQuery => ({
  id: `${productId}.ca`,
  productId,
  identityFrom: productId,
  category: 'example',
  split: 'dev',
  market: { country: 'CA', currency: 'CAD', language: 'en' },
  home: true,
  query: 'Example EX-100',
  identity: { brand: 'Example', model: 'EX-100', mustHave: {}, condition: 'new', packQuantity: 1 },
  leftOpen: [],
});
const queries = [query('example-p001'), query('example-p002')];

/** 60 exact rows by rules, 3 exact by identifier, 2 others by the model. */
const rows = [
  ...Array.from({ length: 60 }, (_, i) => row(i + 1, `r${i}.example`, 10_000 + i)),
  ...Array.from({ length: 3 }, (_, i) =>
    row(100 + i, `i${i}.example`, 10_000, { decidedBy: 'identifier' }),
  ),
  ...Array.from({ length: 2 }, (_, i) =>
    row(200 + i, `m${i}.example`, 9_000, {
      decidedBy: 'model',
      relation: 'other_model',
      group: 'substitute',
    }),
  ),
];
const built = () => {
  const file = buildReview([record({ rows }), record({ rows, trial: 2 })], queries);
  if (file === null) throw new Error('no file');
  return structuredClone(file);
};
const gate = (file: SearchReviewFile, name: string) => {
  const f = rescoreReview(file).find((x) => x.name === name);
  return { n: f?.n, value: f?.value };
};

describe('the hand-review file', () => {
  it('samples at most 50 listings, the small decision tiers whole, each listing once', () => {
    const file = built();
    const listings = file.products.flatMap((p) => p.listings);
    expect(listings).toHaveLength(50);
    expect(new Set(listings.map((l) => l.id)).size).toBe(50);
    expect(file.population).toEqual({ 'rules/exact': 60, 'identifier/exact': 3, 'model/other': 2 });
    const of = (s: string) => listings.filter((l) => l.stratum === s).length;
    expect([of('identifier/exact'), of('model/other'), of('rules/exact')]).toEqual([3, 2, 45]);
    expect(built()).toEqual(file);
  });
  it('takes an offer from the earliest trial that showed it, and a new price as a new offer', () => {
    const later = { observedAt: at(6_000) };
    const file = buildReview(
      [
        record({
          trial: 2,
          rows: [row(1, 'a.example', 100, later), row(2, 'b.example', 201, later)],
        }),
        record({ trial: 1, rows: [row(1, 'a.example', 100), row(2, 'b.example', 200)] }),
      ],
      queries,
    );
    const seen = file?.products[0]?.listings.map((l) => [l.price.amountMinor, l.observedAt]);
    expect(seen?.sort()).toEqual([
      [100, at(5_000)],
      [200, at(5_000)],
      [201, at(6_000)],
    ]);
  });
  it('is not made from no search', () => {
    expect(buildReview([], queries)).toBeNull();
  });
  it('keeps the price as minor units and exact decimal text', () => {
    const file = buildReview([record({ rows: [row(1, 'www.a.example', 10_050)] })], queries);
    expect(file?.products[0]?.listings[0]).toMatchObject({
      store: 'a.example',
      price: { decimal: '100.50', amountMinor: 10_050, currency: 'CAD', refusal: null },
    });
  });
  it('names its reviewer once anything is labelled', () => {
    const file = built();
    expect(hasLabels(file)).toBe(false);
    const listing = file.products[0]?.listings[0];
    if (listing !== undefined) listing.label.relation = 'exact';
    expect(hasLabels(file)).toBe(true);
    expect(SearchReviewFile.safeParse(file).success).toBe(false);
    file.review.reviewerId = 'l1';
    file.review.reviewedAt = '2026-12-02T10:00:00.000Z';
    expect(SearchReviewFile.safeParse(file).success).toBe(true);
  });
});

describe('the labelled gates', () => {
  it('are not measured without labels', () => {
    const figures = rescoreReview(built());
    expect(figures.map((f) => [f.name, f.n, f.value])).toEqual([
      ['price_correctness', 0, null],
      ['identity_precision', 0, null],
      ['best_offer_recall', 0, null],
    ]);
  });
  it('weigh each stratum by what the run showed, not by what was sampled', () => {
    const file = built();
    for (const l of file.products.flatMap((p) => p.listings)) {
      l.label.priceCorrect = l.stratum === 'model/other' ? 'no' : 'yes';
      l.label.relation = l.stratum === 'identifier/exact' ? 'other_model' : 'exact';
    }
    expect(gate(file, 'price_correctness')).toEqual({ n: 50, value: 63 / 65 });
    expect(gate(file, 'identity_precision')).toEqual({ n: 48, value: 60 / 63 });
  });
  it('give the plain share, and say so, while a stratum has no label', () => {
    const file = built();
    const rules = file.products
      .flatMap((p) => p.listings)
      .filter((l) => l.stratum === 'rules/exact');
    for (const [i, l] of rules.slice(0, 4).entries())
      l.label.relation = i === 0 ? 'bundle' : 'exact';
    expect(gate(file, 'identity_precision')).toEqual({ n: 4, value: 0.75 });
    expect(rescoreReview(file)[1]?.note).toContain('not an estimate for the run');
  });
  it('leave out what the reviewer could not tell', () => {
    const file = built();
    for (const l of file.products.flatMap((p) => p.listings)) {
      l.label.priceCorrect = 'unclear';
      l.label.relation = 'unknown';
    }
    expect(gate(file, 'price_correctness')).toEqual({ n: 0, value: null });
    expect(gate(file, 'identity_precision')).toEqual({ n: 0, value: null });
  });
  it('count a best offer found only when the headline is right and no dearer', () => {
    const offer = (amountMinor: number) => {
      const decimal = `${Math.floor(amountMinor / 100)}.${String(amountMinor % 100).padStart(2, '0')}`;
      return { decimal, currency: 'CAD' as const, amountMinor, refusal: null };
    };
    const recall = (
      best: number | null,
      right: 'yes' | 'no' | 'unclear' | null,
      headline = true,
    ) => {
      const file = buildReview(
        [record({ rows: [row(1, 'a.example', 10_000)], ...(headline ? {} : { headline: null }) })],
        queries,
      ) as SearchReviewFile;
      const label = file.products[0]?.label;
      if (label === undefined) throw new Error('no pair');
      label.headlineRight = right;
      label.bestOffer =
        best === null
          ? { found: false }
          : { found: true, url: 'https://z.example/', price: offer(best) };
      return gate(file, 'best_offer_recall');
    };
    expect(recall(10_000, 'yes')).toEqual({ n: 1, value: 1 });
    expect(recall(9_999, 'yes')).toEqual({ n: 1, value: 0 });
    expect(recall(10_000, 'no')).toEqual({ n: 1, value: 0 });
    expect(recall(10_000, null, false)).toEqual({ n: 1, value: 0 });
    expect(recall(10_000, 'unclear')).toEqual({ n: 0, value: null });
    expect(recall(10_000, null)).toEqual({ n: 0, value: null });
    expect(recall(null, 'yes')).toEqual({ n: 0, value: null });
  });
});
