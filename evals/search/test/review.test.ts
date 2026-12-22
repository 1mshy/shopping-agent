import { describe, expect, it } from 'vitest';
import type { SearchRecord, Unrecordable } from '../lib/record.ts';
import { describeFigure } from '../lib/report.ts';
import {
  buildReview,
  hasLabels,
  rescoreReview,
  SearchReviewFile,
  sampleOf,
} from '../lib/review.ts';
import type { SearchQuery } from '../lib/set.ts';
import { wilsonLower } from '../lib/stats.ts';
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
const queries = [
  ...['example-p001', 'example-p002', 'example-p003'],
  ...Array.from({ length: 11 }, (_, i) => `example-q${i}`),
].map(query);

/** The sample of some records and its unlabelled file. */
const open = (
  searches: readonly SearchRecord[],
  broken: readonly Unrecordable[] = [],
  limit?: number,
  only: (store: string) => boolean = () => true,
) => {
  const drawn = sampleOf({ searches, unrecordable: broken }, queries, limit);
  if (drawn === null) throw new Error('no sample');
  const sample = { ...drawn, chosen: drawn.chosen.filter((o) => only(o.row.host)) };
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

/** Labels every sampled offer: right unless its store begins with w. */
const labelAll = (listings: ReturnType<typeof open>['listings']) => {
  for (const l of listings) {
    const right = !l.store.startsWith('w');
    l.label.relation = right ? 'exact' : 'other_model';
    if (l.price !== null) l.label.priceCorrect = right ? 'yes' : 'no';
  }
};
const OFFERS = 'identity_precision[offers]';
const OCCURRENCES = 'identity_precision[occurrences]';
const GATES = ['price_correctness', OFFERS, OCCURRENCES];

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
    expect(listings.map((l) => [l.price?.amountMinor, l.observedAt]).sort()).toEqual([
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
  it('takes an exact row with no price, and no other row without one', () => {
    const none = { section: 'unpriced' } as const;
    const { listings } = open([
      record({
        headline: null,
        rows: [
          row(1, 'a.example', null, none),
          row(2, 'b.example', null, { ...none, ...undecided }),
        ],
      }),
    ]);
    expect(listings.map((l) => [l.store, l.price])).toEqual([['a.example', null]]);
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
    labelAll(listings);
    expect(value(OCCURRENCES)).toEqual({ n: 16, value: 0.75 });
    const { note } = gate(OCCURRENCES);
    expect(note).toContain('10 offers');
    expect(note).toContain('4 offers changed between trials');
  });
  it('is given over occurrences and over offers, the gate on offers', () => {
    const { listings, gate, value } = open([
      record({ trial: 1, rows: [...good(6), ...wrong()] }),
      record({ trial: 2, rows: [...good(6), ...wrong(undecided)] }),
      record({ trial: 3, rows: [...good(6), ...wrong(undecided)] }),
    ]);
    labelAll(listings);
    expect(value(OCCURRENCES)).toEqual({ n: 22, value: 18 / 22 });
    expect(value(OFFERS)).toEqual({ n: 10, value: 0.6 });
    expect([gate(OFFERS).target, gate(OCCURRENCES).target]).toEqual(['>= 0.90', undefined]);
  });
  it('holds rows shown as exact with no price; price correctness does not', () => {
    const none = Array.from({ length: 4 }, (_, i) =>
      row(50 + i, `w${i}.example`, null, { section: 'unpriced' }),
    );
    const { listings, value } = open([record({ rows: [...good(6), ...none] })]);
    expect(listings).toHaveLength(10);
    labelAll(listings);
    expect(value(OFFERS)).toEqual({ n: 10, value: 0.6 });
    expect(value(OCCURRENCES)).toEqual({ n: 10, value: 0.6 });
    expect(value('price_correctness')).toEqual({ n: 6, value: 1 });
  });
  it('are not measured without labels', () => {
    const { gate } = open([record()]);
    for (const name of [...GATES, 'best_offer_recall']) {
      expect([name, gate(name).n, gate(name).value]).toEqual([name, 0, null]);
    }
  });
  it('are not measured while one needed label is blank', () => {
    const { listings, gate } = open([record({ rows: good(50) })]);
    for (const [i, l] of listings.slice(0, 12).entries()) {
      l.label.priceCorrect = i < 2 ? 'yes' : 'unclear';
      l.label.relation = i < 2 ? 'exact' : 'unknown';
    }
    for (const name of GATES) {
      expect(gate(name).estimate).toBeUndefined();
      expect([name, gate(name).value, gate(name).why]).toEqual([name, null, '12 of 50 labelled']);
    }
  });
  it('count unclear as not correct, and say so', () => {
    const { listings, gate, value } = open([record({ rows: good(12) })]);
    for (const [i, l] of listings.entries()) {
      l.label.priceCorrect = i < 2 ? 'yes' : 'unclear';
      l.label.relation = i < 2 ? 'exact' : 'unknown';
    }
    for (const name of GATES) {
      expect([name, value(name)]).toEqual([name, { n: 12, value: 2 / 12 }]);
      expect(gate(name).note).toContain('10 unclear counted as not correct');
    }
  });
  it('need no identity label on an offer never shown as exact', () => {
    const { listings, value } = open([record({ rows: [...good(1), ...wrong(undecided)] })]);
    for (const l of listings) if (l.store.startsWith('g')) l.label.relation = 'exact';
    expect(value(OFFERS)).toEqual({ n: 1, value: 1 });
  });
  it('are a plain share only when the run shows nothing that is not labelled', () => {
    const { listings, gate } = open([record({ rows: good(50) })]);
    labelAll(listings);
    for (const name of GATES) {
      expect(gate(name).estimate).toBeUndefined();
      expect(describeFigure(gate(name))).toContain(': 1 plain share (n = 50');
    }
  });
  it('weigh what was sampled by what the run showed, and call it an estimate', () => {
    const { listings, gate } = open([record({ rows })]);
    for (const l of listings) {
      l.label.priceCorrect = l.strata.includes('model/other') ? 'no' : 'yes';
      l.label.relation = l.strata.includes('identifier/exact') ? 'other_model' : 'exact';
    }
    // 50 of 65 offers are sampled: 45 of the 60 by rules, all of the others.
    const price = gate('price_correctness');
    expect([price.n, price.value, price.estimate?.rows]).toEqual([50, null, 65]);
    expect(price.estimate?.value).toBeCloseTo(63 / 65, 12);
    expect(price.estimate?.parts).toEqual([
      { name: 'identifier/exact', right: 3, labelled: 3, rows: 3 },
      { name: 'model/other', right: 0, labelled: 2, rows: 2 },
      { name: 'rules/exact', right: 45, labelled: 45, rows: 60 },
    ]);
    const bound = (3 * (3 / (3 + Z2)) + 60 * (45 / (45 + Z2))) / 65;
    expect(price.estimate?.lowerBound).toBeCloseTo(bound, 12);
    expect(gate(OFFERS).n).toBe(48);
    expect(gate(OFFERS).estimate?.value).toBeCloseTo(60 / 63, 12);
    const line = describeFigure(price);
    expect(line).toContain('price_correctness: estimate 0.969231, lower bound 0.870711');
    expect(line).toContain('rules/exact: 45 right of 45 labelled offers, standing for 60 of');
  });
});

const Z2 = 1.96 ** 2;
describe('the lower bound of an estimate', () => {
  const identifier = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      row(1_000 + i, `i${i}.example`, 10_000, { decidedBy: 'identifier' }),
    );
  it("is Wilson's lower limit", () => {
    expect(wilsonLower(1, 6)).toBeCloseTo(6 / (6 + Z2), 12);
    // 8 of 10, as published for z = 1.96: 0.490 to 0.943.
    expect(wilsonLower(0.8, 10)).toBeCloseTo(0.4902, 4);
    expect(wilsonLower(0, 10)).toBeCloseTo(0, 12);
    expect(wilsonLower(0, 0)).toBe(0);
  });
  it('stands far below a few right labels of many rows', () => {
    const { listings, gate } = open([record({ rows: good(400) })], [], 6);
    labelAll(listings);
    for (const name of GATES) {
      expect(gate(name).estimate?.value).toBe(1);
      expect(gate(name).estimate?.lowerBound.toFixed(3)).toBe('0.610');
    }
  });
  it('counts labelled offers, not the trials that repeat them', () => {
    const searches = [1, 2, 3].map((trial) => record({ trial, rows: good(400) }));
    const { listings, gate } = open(searches, [], 6);
    labelAll(listings);
    expect(gate(OCCURRENCES).n).toBe(18);
    expect(gate(OCCURRENCES).estimate?.rows).toBe(1_200);
    expect(gate(OCCURRENCES).estimate?.lowerBound.toFixed(3)).toBe('0.610');
  });
  it('gives rows with no label nothing, and the estimate no value', () => {
    const { listings, gate } = open(
      [record({ rows: [...good(400), ...identifier(24)] })],
      [],
      424,
      (host) => host.startsWith('i'),
    );
    labelAll(listings);
    for (const name of GATES) {
      const f = gate(name);
      expect([f.value, f.estimate?.value, f.estimate?.unlabelled]).toEqual([null, null, 400]);
      expect(f.estimate?.lowerBound).toBeCloseTo((24 / 424) * (24 / (24 + Z2)), 12);
      expect(describeFigure(f)).toContain('estimate not measured for 400 of 424 rows, lower bound');
    }
  });
  it('keeps rows with a price and rows without one apart, so each has a label', () => {
    const none = Array.from({ length: 5 }, (_, i) =>
      row(80 + i, `n${i}.example`, null, { section: 'unpriced' }),
    );
    const both = record({ rows: [...good(5), ...none] });
    for (let i = 0; i < 20; i++) {
      const { listings, gate } = open([{ ...both, runId: `run-${i}` }], [], 2);
      labelAll(listings);
      expect(gate('price_correctness')).toMatchObject({ n: 1, estimate: { rows: 5, value: 1 } });
      expect(gate(OFFERS).estimate?.parts.map((p) => p.name)).toEqual([
        'rules/exact',
        'rules/exact (no price)',
      ]);
    }
  });
  it('is below the gate for every draw of a run that is below it', { timeout: 60_000 }, () => {
    // 60 of the 400 rows by rules are wrong, the 24 by identifier are right: 364 / 424 = 0.858.
    const rules = Array.from({ length: 400 }, (_, i) =>
      row(i + 1, `${i < 60 ? 'w' : 'g'}${i}.example`, 10_000 + i),
    );
    const one = record({ rows: [...rules, ...identifier(24)] });
    const drawn = Array.from({ length: 400 }, (_, i) => {
      const { listings, gate } = open([{ ...one, runId: `run-${i}` }]);
      labelAll(listings);
      return gate(OFFERS).estimate;
    });
    const bounds = drawn.map((e) => e?.lowerBound ?? 1);
    expect(Math.max(...bounds)).toBeLessThan(0.9);
    // The estimate alone would have passed some of these draws.
    expect(drawn.some((e) => (e?.value ?? 0) >= 0.9)).toBe(true);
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

  it('counts a pair with no completed search, and an unclear headline, as a miss', () => {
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
    expect(value('best_offer_recall')).toEqual({ n: 3, value: 1 / 3 });
    expect(gate('best_offer_recall').note).toContain('1 unclear counted as not found');
  });
  it('gives one right and ten unclear headlines 1 of 11', () => {
    const ids = Array.from({ length: 11 }, (_, i) => `example-q${i}`);
    const { file, gate, value } = open(ids.map((id) => record({ query: id, ...one })));
    for (const [i, p] of file.products.entries()) {
      p.label.bestOffer = found(10_000);
      p.label.headlineRight = i === 0 ? 'yes' : 'unclear';
    }
    expect(value('best_offer_recall')).toEqual({ n: 11, value: 1 / 11 });
    expect(gate('best_offer_recall').note).toContain('10 unclear counted as not found');
  });
  it('judges trial 1, and a pair whose trial 1 did not complete is a miss', () => {
    const { file, gate, value } = open([
      record({ trial: 1, over: failed }),
      record({ trial: 2, over: failed }),
      record({ trial: 3, ...one }),
    ]);
    for (const p of file.products) p.label = { ...p.label, bestOffer: found(10_000) };
    expect(file.products.map((p) => [p.firstTrialCompleted, p.headline])).toEqual([[false, null]]);
    expect(value('best_offer_recall')).toEqual({ n: 1, value: 0 });
    expect(gate('best_offer_recall').note).toContain('1 whose trial 1 did not complete');
  });
  it('takes no headline in another currency for the best offer', () => {
    const usd = { price: { amountMinor: 9_000, currency: 'USD' as const } };
    const { file, value } = open([record({ rows: [row(1, 'a.example', 9_000, usd)] })]);
    for (const p of file.products) {
      p.label = { ...p.label, bestOffer: found(10_000), headlineRight: 'yes' };
    }
    expect(value('best_offer_recall')).toEqual({ n: 1, value: 0 });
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
    expect(recall(10_000, 'unclear')).toEqual({ n: 1, value: 0 });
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
  it('are known by the searches recorded and by the run id, not by the offers alone', () => {
    const one = record({ rows: [row(1, 'a.example', 100)] });
    const print = (searches: readonly SearchRecord[]) =>
      sampleOf({ searches, unrecordable: [] }, queries)?.fingerprint;
    const failed = { status: 'failed', result: { kind: 'failed', code: 'crashed' } };
    expect(print([one])).toBe(print([structuredClone(one)]));
    expect(print([one, record({ trial: 2, over: failed })])).not.toBe(print([one]));
    expect(print([{ ...one, runId: 'other-run' }])).not.toBe(print([one]));
  });
});
