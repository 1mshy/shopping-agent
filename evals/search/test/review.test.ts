import { describe, expect, it } from 'vitest';
import type { SearchRecord, Unrecordable } from '../lib/record.ts';
import {
  buildReview,
  hasLabels,
  rescoreReview,
  SearchReviewFile,
  sampleOf,
} from '../lib/review.ts';
import type { SearchQuery } from '../lib/set.ts';
import { at, record, row, unrecordable } from './synthetic.ts';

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
const queries = ['example-p001', 'example-p002', 'example-p003'].map(query);

/** The sample of some records and its unlabelled file. */
const open = (searches: readonly SearchRecord[], broken: readonly Unrecordable[] = []) => {
  const sample = sampleOf({ searches, unrecordable: broken }, queries);
  if (sample === null) throw new Error('no sample');
  const file = structuredClone(buildReview(sample));
  const listings = file.products.flatMap((p) => p.listings);
  const gate = (name: string) => {
    const f = rescoreReview(file, sample).find((x) => x.name === name);
    if (f === undefined) throw new Error(`no gate ${name}`);
    return f;
  };
  const value = (name: string) => {
    const f = gate(name);
    return { n: f.n, value: f.value };
  };
  return { sample, file, listings, gate, value };
};

const good = (n: number) =>
  Array.from({ length: n }, (_, i) => row(i + 1, `g${i}.example`, 10_000 + i));
const undecided = { relation: 'unknown', group: 'substitute' } as const;
const wrong = (over = {}) =>
  Array.from({ length: 4 }, (_, i) => row(50 + i, `w${i}.example`, 5_000 + i, over));

/** 60 exact rows by rules, 3 exact by identifier, 2 others by the model. */
const rows = [
  ...good(60),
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

describe('the hand-review file', () => {
  it('samples at most 50 listings, the small decision tiers whole, each listing once', () => {
    const { file, listings } = open([record({ rows }), record({ rows, trial: 2 })]);
    expect(listings).toHaveLength(50);
    expect(new Set(listings.map((l) => l.id)).size).toBe(50);
    const of = (s: string) => listings.filter((l) => l.strata.includes(s)).length;
    expect([of('identifier/exact'), of('model/other'), of('rules/exact')]).toEqual([3, 2, 45]);
    expect(open([record({ rows, trial: 2 }), record({ rows })]).file).toEqual(file);
  });
  it('asks once for an offer, and takes a new price as a new offer', () => {
    const later = { observedAt: at(6_000) };
    const { listings } = open([
      record({
        trial: 2,
        rows: [row(1, 'a.example', 100, later), row(2, 'b.example', 201, later)],
      }),
      record({ trial: 1, rows: [row(1, 'a.example', 100), row(2, 'b.example', 200)] }),
    ]);
    expect(listings.map((l) => [l.price.amountMinor, l.observedAt]).sort()).toEqual([
      [100, at(5_000)],
      [200, at(5_000)],
      [201, at(6_000)],
    ]);
  });
  it('puts an offer in every stratum it was ever shown in', () => {
    const { listings } = open([
      record({ trial: 1, rows: [row(1, 'a.example', 100, undecided)] }),
      record({ trial: 2, rows: [row(1, 'a.example', 100, { decidedBy: 'model' })] }),
    ]);
    expect(listings.map((l) => l.strata)).toEqual([['model/exact', 'rules/other']]);
  });
  it('is not made from no search', () => {
    expect(sampleOf({ searches: [], unrecordable: [] }, queries)).toBeNull();
  });
  it('keeps the price as minor units and exact decimal text', () => {
    const { listings } = open([record({ rows: [row(1, 'www.a.example', 10_050)] })]);
    expect(listings[0]).toMatchObject({
      store: 'a.example',
      price: { decimal: '100.50', amountMinor: 10_050, currency: 'CAD', refusal: null },
    });
  });
  it('names its reviewer once anything is labelled', () => {
    const { file, listings } = open([record()]);
    expect(hasLabels(file)).toBe(false);
    for (const l of listings.slice(0, 1)) l.label.relation = 'exact';
    expect(hasLabels(file)).toBe(true);
    expect(SearchReviewFile.safeParse(file).success).toBe(false);
    file.review.reviewerId = 'l1';
    file.review.reviewedAt = '2026-12-02T10:00:00.000Z';
    expect(SearchReviewFile.safeParse(file).success).toBe(true);
  });
  it('takes no best offer whose price it could not compare', () => {
    const { file } = open([record()]);
    file.review = { ...file.review, reviewerId: 'l1', reviewedAt: '2026-12-02T10:00:00.000Z' };
    const price = {
      decimal: '1.005',
      currency: 'CAD',
      amountMinor: null,
      refusal: 'excess_precision',
    };
    for (const p of file.products) {
      p.label.bestOffer = { found: true, url: 'https://z.example/', price } as never;
    }
    expect(SearchReviewFile.safeParse(file).success).toBe(false);
  });
});

describe('identity precision and price correctness', () => {
  it('count a wrong offer that only a later trial showed as exact', () => {
    const { listings, gate, value } = open([
      record({ trial: 1, rows: [...good(6), ...wrong(undecided)] }),
      record({ trial: 2, rows: [...good(6), ...wrong({ decidedBy: 'model' })] }),
    ]);
    for (const l of listings) {
      l.label.relation = l.store.startsWith('g') ? 'exact' : 'other_model';
    }
    expect(value('identity_precision')).toEqual({ n: 16, value: 0.75 });
    const { note } = gate('identity_precision');
    expect(note).toContain('10 offers');
    expect(note).toContain('4 offers changed between trials');
  });
  it('are not measured without labels', () => {
    const { gate } = open([record()]);
    for (const name of ['price_correctness', 'identity_precision', 'best_offer_recall']) {
      expect([name, gate(name).n, gate(name).value]).toEqual([name, 0, null]);
    }
  });
  it('are not measured while one needed label is blank', () => {
    const { listings, gate } = open([record({ rows: good(50) })]);
    for (const [i, l] of listings.slice(0, 12).entries()) {
      l.label.priceCorrect = i < 2 ? 'yes' : 'unclear';
      l.label.relation = i < 2 ? 'exact' : 'unknown';
    }
    for (const name of ['price_correctness', 'identity_precision']) {
      expect([name, gate(name).value, gate(name).why]).toEqual([name, null, '12 of 50 labelled']);
    }
  });
  it('count unclear as not correct, and say so', () => {
    const { listings, gate, value } = open([record({ rows: good(12) })]);
    for (const [i, l] of listings.entries()) {
      l.label.priceCorrect = i < 2 ? 'yes' : 'unclear';
      l.label.relation = i < 2 ? 'exact' : 'unknown';
    }
    for (const name of ['price_correctness', 'identity_precision']) {
      expect([name, value(name)]).toEqual([name, { n: 12, value: 2 / 12 }]);
      expect(gate(name).note).toContain('10 unclear counted as not correct');
    }
  });
  it('need no identity label on an offer never shown as exact', () => {
    const { listings, value } = open([record({ rows: [...good(1), ...wrong(undecided)] })]);
    for (const l of listings) if (l.store.startsWith('g')) l.label.relation = 'exact';
    expect(value('identity_precision')).toEqual({ n: 1, value: 1 });
  });
  it('weigh what was sampled by what the run showed', () => {
    const { listings, value } = open([record({ rows })]);
    for (const l of listings) {
      l.label.priceCorrect = l.strata.includes('model/other') ? 'no' : 'yes';
      l.label.relation = l.strata.includes('identifier/exact') ? 'other_model' : 'exact';
    }
    // 50 of 65 offers are sampled: 45 of the 60 by rules, all of the others.
    expect(value('price_correctness').n).toBe(50);
    expect(value('price_correctness').value).toBeCloseTo(63 / 65, 12);
    expect(value('identity_precision').n).toBe(48);
    expect(value('identity_precision').value).toBeCloseTo(60 / 63, 12);
  });
});

describe('best-offer recall', () => {
  const price = (amountMinor: number) => ({
    decimal: `${Math.floor(amountMinor / 100)}.${String(amountMinor % 100).padStart(2, '0')}`,
    currency: 'CAD' as const,
    amountMinor,
    refusal: null,
  });
  const found = (amountMinor: number) =>
    ({ found: true, url: 'https://z.example/', price: price(amountMinor) }) as const;
  const one = { rows: [row(1, 'a.example', 10_000)] };
  const failed = { status: 'failed', result: { kind: 'failed', code: 'crashed' } };

  it('counts a pair with no completed search as a miss, and an unclear one apart', () => {
    const { file, gate, value } = open([
      record({ query: 'example-p001', ...one }),
      record({ query: 'example-p002', ...one }),
      record({ query: 'example-p003', over: failed }),
    ]);
    expect(file.products).toHaveLength(3);
    for (const p of file.products) {
      p.label.bestOffer = found(10_000);
      if (p.id === 'example-p001.ca') p.label.headlineRight = 'yes';
      if (p.id === 'example-p002.ca') p.label.headlineRight = 'unclear';
    }
    expect(value('best_offer_recall')).toEqual({ n: 2, value: 0.5 });
    expect(gate('best_offer_recall').note).toContain('1 unclear left out; 0 nobody sells');
  });
  it('counts a pair whose only search could not be recorded as a miss', () => {
    const { file, value } = open(
      [record(one)],
      [unrecordable({ queryId: 'example-p002.ca', key: 'example-p002.ca#1' })],
    );
    for (const p of file.products) {
      p.label.bestOffer = found(10_000);
      if (p.id === 'example-p001.ca') p.label.headlineRight = 'yes';
    }
    expect(value('best_offer_recall')).toEqual({ n: 2, value: 0.5 });
  });
  it('is not measured while a best offer or a headline is blank', () => {
    const { file, gate } = open([
      record({ query: 'example-p001', ...one }),
      record({ query: 'example-p002', ...one }),
    ]);
    for (const p of file.products) p.label.bestOffer = found(10_000);
    for (const p of file.products.slice(0, 1)) p.label.headlineRight = 'yes';
    expect([gate('best_offer_recall').value, gate('best_offer_recall').why]).toEqual([
      null,
      '1 of 2 labelled',
    ]);
  });
  it('counts an offer found only when the headline is right and no dearer', () => {
    const recall = (
      best: number | null,
      right: 'yes' | 'no' | 'unclear' | null,
      headline = true,
    ) => {
      const { file, value } = open([record({ ...one, ...(headline ? {} : { headline: null }) })]);
      for (const p of file.products) {
        p.label.headlineRight = right;
        p.label.bestOffer = best === null ? { found: false } : found(best);
      }
      return value('best_offer_recall');
    };
    expect(recall(10_000, 'yes')).toEqual({ n: 1, value: 1 });
    expect(recall(9_999, 'yes')).toEqual({ n: 1, value: 0 });
    expect(recall(10_000, 'no')).toEqual({ n: 1, value: 0 });
    expect(recall(10_000, null, false)).toEqual({ n: 1, value: 0 });
    expect(recall(10_000, 'unclear')).toEqual({ n: 0, value: null });
    expect(recall(null, null)).toEqual({ n: 0, value: null });
  });
});

describe('labels of an earlier state of the run', () => {
  const label = (file: SearchReviewFile) => {
    for (const p of file.products) {
      p.label = { ...p.label, headlineRight: 'yes', bestOffer: { found: false } };
      for (const l of p.listings) l.label = { ...l.label, relation: 'exact', priceCorrect: 'yes' };
    }
  };
  it('give no figure once the run went on, whether or not the offers changed', () => {
    const one = record();
    const { file } = open([one]);
    label(file);
    const same = [one, record({ trial: 2 }), record({ trial: 3 })];
    const other = [one, record({ trial: 2, rows: [row(7, 'z.example', 5)] }), record({ trial: 3 })];
    for (const searches of [same, other]) {
      const now = sampleOf({ searches, unrecordable: [] }, queries);
      for (const f of rescoreReview(file, now)) {
        expect([f.n, f.value]).toEqual([0, null]);
        expect(f.why).toContain('an earlier state of the run');
      }
    }
  });
});
