import { describe, expect, it } from 'vitest';
import type { SearchRecord, Unrecordable } from '../lib/record.ts';
import { describeFigure } from '../lib/report.ts';
import {
  buildReview,
  hasLabels,
  labelCount,
  rescoreReview,
  type SampleSizes,
  SearchReviewFile,
  sampleOf,
} from '../lib/review.ts';
import type { SearchQuery } from '../lib/set.ts';
import { lowerLimit } from '../lib/stats.ts';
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
const queries: SearchQuery[] = [
  ...['example-p001', 'example-p002', 'example-p003'],
  ...Array.from({ length: 11 }, (_, i) => `example-q${i}`),
].map(query);
const american: SearchQuery = {
  ...query('example-p001'),
  id: 'example-p001.us',
  market: { country: 'US', currency: 'USD', language: 'en' },
};
queries.push(american);

/** The sample of some records and its unlabelled file. */
const open = (
  searches: readonly SearchRecord[],
  broken: readonly Unrecordable[] = [],
  sizes?: SampleSizes,
) => {
  const sample = sampleOf({ searches, unrecordable: broken }, queries, sizes);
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

/** Labels everything asked: right unless its store begins with w. */
const labelAll = (listings: ReturnType<typeof open>['listings']) => {
  for (const l of listings) {
    const right = !l.store.startsWith('w');
    if (l.inIdentitySample) l.label.relation = right ? 'exact' : 'other_model';
    for (const o of l.offers) o.label.priceCorrect = right ? 'yes' : 'no';
  }
};
/** The prices drawn for the price sample. */
const drawn = (listings: ReturnType<typeof open>['listings']) =>
  listings.flatMap((l) => l.offers).filter((o) => o.inPriceSample);
const GATES = ['price_correctness', 'identity_precision'];
const ALL = { identity: 'all', price: 'all' } as const;
const unpriced = { section: 'unpriced' } as const;

describe('the hand-review file', () => {
  it('samples each gate by itself, in one fixed order, each unit once', () => {
    const rows = [...good(300), ...wrong(undecided)];
    const both = [record({ rows }), record({ rows, trial: 2 })];
    const { listings, file } = open(both, [], { identity: 40, price: 30 });
    expect(file.samples).toEqual({ identity: 40, price: 30 });
    expect(new Set(listings.map((l) => l.id)).size).toBe(listings.length);
    expect(listings.filter((l) => l.inIdentitySample)).toHaveLength(40);
    expect(drawn(listings)).toHaveLength(30);
    expect(listings.filter((l) => !l.inIdentitySample && drawn([l]).length === 0)).toEqual([]);
    expect(open([...both].reverse(), [], { identity: 40, price: 30 }).file).toEqual(file);
  });
  it('asks every price of every listing in it, and tells which were drawn in the file alone', () => {
    // Two prices of each page over two trials, and one page that never had a price.
    const none = row(99, 'n.example', null, unpriced);
    const trials = [1, 2].map((trial) =>
      record({
        trial,
        rows: [...good(40).map((x, i) => row(i + 1, x.host, 10_000 * trial + i)), none],
      }),
    );
    const { listings, sample } = open(trials, [], { identity: 'all', price: 9 });
    expect(drawn(listings)).toHaveLength(9);
    for (const l of listings) {
      const prices = l.offers.map((o) => o.price.amountMinor);
      const i = Number(l.store.slice(1, -'.example'.length));
      // In the order they were shown, whatever the order of the draw.
      expect(prices).toEqual(l.store === 'n.example' ? [] : [10_000 + i, 20_000 + i]);
    }
    expect(new Set(drawn(listings).map((o) => o.id))).toEqual(
      new Set(sample.price.chosen.map((o) => o.id)),
    );
  });
  it('counts no label of a price that was not drawn, and waits for none', () => {
    const rows = good(12);
    const sizes = { identity: 'all', price: 5 } as const;
    const { file, listings, gate } = open([record({ rows })], [], sizes);
    labelAll(listings);
    const others = listings.flatMap((l) => l.offers).filter((o) => !o.inPriceSample);
    expect(others).toHaveLength(7);
    const all = [gate('price_correctness'), labelCount(file)];
    expect(all[0]).toMatchObject({ n: 5, estimate: { share: 1 } });
    for (const label of ['no', 'unclear', null] as const) {
      for (const o of others) o.label.priceCorrect = label;
      expect([gate('price_correctness'), labelCount(file)]).toEqual(all);
    }
    // Yet a person wrote them: a file that holds no other label is not written over.
    for (const l of listings) {
      l.label.relation = null;
      for (const o of l.offers) o.label.priceCorrect = null;
    }
    expect(hasLabels(file)).toBe(false);
    for (const o of others.slice(0, 1)) o.label.priceCorrect = 'no';
    expect([hasLabels(file), labelCount(file)]).toEqual([true, 0]);
  });
  it('says in its rule what read shows, and names what the owner has yet to rule', () => {
    const { rule } = open([record()]).file.review;
    for (const words of [
      'Judge that by read, what the store answered then',
      'although the page says another today',
      'priceCorrect, for every price of every listing',
      'relation, for every listing',
      'not told to you',
      'OPEN, for the owner of the project to rule',
      'the visible page asked another price at the time',
      'nothing but product data was read',
    ]) {
      expect(rule).toContain(words);
    }
  });
  it('samples 50 of each by default, and every one on request', () => {
    const count = (sizes?: SampleSizes) => {
      const { listings } = open([record({ rows: good(60) })], [], sizes);
      return [listings.filter((l) => l.inIdentitySample).length, drawn(listings).length];
    };
    expect(count()).toEqual([50, 50]);
    expect(count({ identity: 'all', price: 10 })).toEqual([60, 10]);
    expect(count({ identity: 7, price: 'all' })).toEqual([7, 60]);
  });
  it('draws every unit as often as any other, whoever decided it', () => {
    const identifier = good(2).map((x) => ({ ...x, decidedBy: 'identifier' as const }));
    const one = record({ rows: [...identifier, ...good(20).slice(2)] });
    const stores = Array.from({ length: 400 }, (_, i) =>
      open([{ ...one, runId: `run-${i}` }], [], { identity: 5, price: 5 })
        .listings.filter((l) => l.inIdentitySample)
        .map((l) => l.store),
    ).flat();
    // 400 draws of 5 from 20: 100 of each expected, and 100 +- 45 is over five standard deviations.
    for (const { host } of one.result?.kind === 'ranked' ? one.result.result.groups.exact : []) {
      const times = stores.filter((s) => s === host).length;
      expect([host, times > 55 && times < 145]).toEqual([host, true]);
    }
  });
  it('takes a new price as a new offer of the same listing', () => {
    const later = { observedAt: at(6_000) };
    const { listings } = open([
      record({
        trial: 2,
        rows: [row(1, 'a.example', 100, later), row(2, 'b.example', 201, later)],
      }),
      record({ trial: 1, rows: [row(1, 'a.example', 100), row(2, 'b.example', 200)] }),
    ]);
    const offers = listings.flatMap((l) =>
      l.offers.map((o) => [l.store, o.price.amountMinor, o.observedAt]),
    );
    expect(listings).toHaveLength(2);
    expect(offers.sort()).toEqual([
      ['a.example', 100, at(5_000)],
      ['b.example', 200, at(5_000)],
      ['b.example', 201, at(6_000)],
    ]);
  });
  it('asks for no price of a row without one, and nothing of such a row that is not exact', () => {
    const { listings } = open([
      record({
        headline: null,
        rows: [
          row(1, 'a.example', null, unpriced),
          row(2, 'b.example', null, { ...unpriced, ...undecided }),
          row(3, 'c.example', 100, undecided),
        ],
      }),
    ]);
    const asked = listings.map((l) => [l.store, l.inIdentitySample, l.offers.length]);
    expect(asked.sort()).toEqual([
      ['a.example', true, 0],
      ['c.example', false, 1],
    ]);
  });
  it('is not made from no search', () => {
    expect(sampleOf({ searches: [], unrecordable: [] }, queries)).toBeNull();
  });
  it('keeps the price as minor units and exact decimal text', () => {
    const { listings } = open([record({ rows: [row(1, 'www.a.example', 10_050)] })]);
    expect(listings[0]).toMatchObject({
      store: 'a.example',
      offers: [
        { price: { decimal: '100.50', amountMinor: 10_050, currency: 'CAD', refusal: null } },
      ],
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
  it('is labelled once a price alone is', () => {
    const { file, listings } = open([record()]);
    for (const o of listings.slice(0, 1).flatMap((l) => l.offers)) o.label.priceCorrect = 'no';
    expect(hasLabels(file)).toBe(true);
  });
  it('counts every kind of label asked for, and no other', () => {
    const { file, listings } = open([record({ rows: good(3) })], [], { identity: 1, price: 'all' });
    const counts = [labelCount(file)];
    for (const p of file.products) {
      p.label.note = 'a note is no label';
      counts.push(labelCount(file));
      p.label.headlineRight = 'yes';
      counts.push(labelCount(file));
      p.label.bestOffer = { found: false };
      counts.push(labelCount(file));
    }
    for (const l of listings) l.label.relation = 'exact';
    counts.push(labelCount(file));
    for (const l of listings) for (const o of l.offers) o.label.priceCorrect = 'unclear';
    counts.push(labelCount(file));
    expect(counts).toEqual([0, 0, 1, 2, 3, 6]);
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

describe('identity precision', () => {
  it('counts a page once, whatever its prices', () => {
    const priced = (trial: number) => good(6).map((x, i) => row(i + 1, x.host, 10_000 + trial));
    const { listings, value } = open(
      [1, 2, 3].map((trial) => record({ trial, rows: [...priced(trial), ...wrong()] })),
    );
    labelAll(listings);
    expect(value('identity_precision')).toEqual({ n: 10, value: 0.6 });
    expect(value('price_correctness')).toEqual({ n: 22, value: 18 / 22 });
  });
  it('counts a page once under every form of its link', () => {
    for (const added of ['srsltid=t', 'pr_seq=uniform&pr_rec_id=q', 'msclkid=q']) {
      const { listings, value } = open(
        [1, 2, 3].map((trial) =>
          record({
            trial,
            rows: [...good(6), ...wrong()],
            urls: Object.fromEntries(
              good(6).map((x) => [x.listingId, `https://${x.host}/products/x?${added}${trial}`]),
            ),
          }),
        ),
      );
      labelAll(listings);
      for (const name of GATES) {
        expect([added, name, value(name)]).toEqual([added, name, { n: 10, value: 0.6 }]);
      }
    }
  });
  it('counts two variants of a page as two, and two forms in one search as one', () => {
    const units = (first: string, second: string) => {
      const { listings, value } = open([
        record({
          rows: [row(1, 'shop.example', 100), row(2, 'shop.example', 100)],
          urls: { 1: first, 2: second },
        }),
      ]);
      labelAll(listings);
      return GATES.map((name) => value(name).n);
    };
    const page = 'https://shop.example/products/x';
    expect(units(`${page}?variant=1`, `${page}?variant=2`)).toEqual([2, 2]);
    const long = 'https://www.shop.example/collections/sale/products/x/';
    expect(units(long, `${page}?srsltid=abc`)).toEqual([1, 1]);
  });
  it('does not fold a page and its variant: each stays a listing with its own label', () => {
    const { listings, value } = open(
      ['', '?variant=11', '?variant=11'].map((query, i) =>
        record({
          trial: i + 1,
          rows: [...good(6), ...wrong()],
          urls: Object.fromEntries(
            good(6).map((x) => [x.listingId, `https://${x.host}/products/x${query}`]),
          ),
        }),
      ),
    );
    labelAll(listings);
    for (const name of GATES) expect([name, value(name)]).toEqual([name, { n: 16, value: 0.75 }]);
  });
  it('counts one page asked for in two markets as two listings', () => {
    const rows = [row(1, 'a.example', 100)];
    const { listings, file, value } = open([record({ rows }), record({ rows, country: 'US' })]);
    labelAll(listings);
    expect(value('identity_precision')).toEqual({ n: 2, value: 1 });
    expect(file.products.map((p) => p.listings.length)).toEqual([1, 1]);
  });
  it('counts once a wrong page shown with a price and without, or exact in one trial only', () => {
    for (const other of [
      row(1, 'w.example', null, unpriced),
      row(1, 'w.example', 100, undecided),
    ]) {
      const first = record({ trial: 1, rows: [row(1, 'w.example', 100)] });
      const second = record({ trial: 2, headline: null, rows: [other] });
      for (const searches of [
        [first, second],
        [
          { ...second, trial: 1, key: 'example-p001.ca#1' },
          { ...first, trial: 2, key: 'example-p001.ca#2' },
        ],
      ]) {
        const { listings, value } = open(searches);
        labelAll(listings);
        expect(value('identity_precision')).toEqual({ n: 1, value: 0 });
      }
    }
  });
  it('holds rows shown as exact with no price; price correctness does not', () => {
    const none = Array.from({ length: 4 }, (_, i) => row(50 + i, `w${i}.example`, null, unpriced));
    const { listings, value } = open([record({ rows: [...good(6), ...none] })]);
    labelAll(listings);
    expect(value('identity_precision')).toEqual({ n: 10, value: 0.6 });
    expect(value('price_correctness')).toEqual({ n: 6, value: 1 });
  });
  it('leaves out a page never shown as exact, and says how many changed', () => {
    const { listings, gate, value } = open([
      record({ trial: 1, rows: [...good(1), ...wrong(undecided)] }),
      record({ trial: 2, rows: [row(1, 'g0.example', 10_000, { decidedBy: 'model' })] }),
    ]);
    labelAll(listings);
    expect(value('identity_precision')).toEqual({ n: 1, value: 1 });
    expect(gate('identity_precision').note).toContain('1 listings of the run changed');
  });
});

describe('the two listing gates', () => {
  it('are not measured without labels', () => {
    const { gate } = open([record()]);
    for (const name of [...GATES, 'best_offer_recall']) {
      expect([name, gate(name).n, gate(name).value]).toEqual([name, 0, null]);
    }
  });
  it('are not measured while one needed label is blank', () => {
    const { listings, gate } = open([record({ rows: good(50) })]);
    labelAll(listings.slice(0, 12));
    for (const name of GATES) {
      expect(gate(name).estimate).toBeUndefined();
      expect(gate(name).tiers).toBeUndefined();
      expect([name, gate(name).value, gate(name).why]).toEqual([name, null, '12 of 50 labelled']);
    }
  });
  it('count unclear as not correct, and say so', () => {
    const { listings, gate, value } = open([record({ rows: good(12) })]);
    for (const [i, l] of listings.entries()) {
      l.label.relation = i < 2 ? 'exact' : 'unknown';
      for (const o of l.offers) o.label.priceCorrect = i < 2 ? 'yes' : 'unclear';
    }
    for (const name of GATES) {
      expect([name, value(name)]).toEqual([name, { n: 12, value: 2 / 12 }]);
      expect(gate(name).note).toContain('10 unclear counted as not correct');
      expect(gate(name).tiers).toEqual([{ tier: 'rules', right: 2, wrong: 10 }]);
    }
  });
  it('are a plain share when everything the run showed is labelled', () => {
    for (const sizes of [undefined, ALL]) {
      const { listings, gate } = open([record({ rows: good(50) })], [], sizes);
      labelAll(listings);
      for (const name of GATES) {
        expect(gate(name).estimate).toBeUndefined();
        expect(describeFigure(gate(name))).toContain(`${name}: 1 plain share (n = 50`);
      }
    }
  });
  it('are an estimate with a lower limit when the run showed one more', () => {
    const { listings, gate } = open([record({ rows: good(51) })]);
    labelAll(listings);
    for (const name of GATES) {
      expect(gate(name)).toMatchObject({
        n: 50,
        value: null,
        estimate: { share: 1, limit: 51, units: 51 },
      });
      const line = describeFigure(gate(name));
      expect(line).toContain(
        `${name}: estimate 1, lower limit 1 (51 of 51) (n = 50 labelled of 51`,
      );
      expect(line).toContain('read on the lower limit');
    }
  });
  it('estimate from the sample alone: one wrong of 50 of 400', () => {
    const { listings, gate } = open([record({ rows: good(400) })]);
    labelAll(listings);
    const [first] = listings.filter((l) => l.inIdentitySample);
    if (first !== undefined) first.label.relation = 'other_model';
    expect(gate('identity_precision').estimate).toEqual({ share: 0.98, limit: 360, units: 400 });
    expect(gate('price_correctness').estimate).toEqual({ share: 1, limit: 374, units: 400 });
    const line = describeFigure(gate('identity_precision'));
    expect(line).toContain('estimate 0.98, lower limit 0.9 (360 of 400)');
    expect(line).toContain('rules: 49 right, 1 wrong');
  });
  it('list right and wrong by who decided, as no gate', () => {
    const { listings, gate } = open([
      record({ trial: 1, rows: [...good(3), ...wrong({ decidedBy: 'model' })] }),
      record({ trial: 2, rows: [row(50, 'w0.example', 5_000, { ...undecided })] }),
    ]);
    labelAll(listings);
    expect(gate('identity_precision').tiers).toEqual([
      { tier: 'model', right: 0, wrong: 4 },
      { tier: 'rules', right: 3, wrong: 0 },
    ]);
    // The price of w0 was shown by a row of each.
    expect(gate('price_correctness').tiers).toEqual([
      { tier: 'model', right: 0, wrong: 4 },
      { tier: 'rules', right: 3, wrong: 1 },
    ]);
    expect(describeFigure(gate('identity_precision'))).toContain(
      'by who decided the row (no gate)\n      model: 0 right, 4 wrong',
    );
  });
  it('pass few draws of a run just below the gate', { timeout: 60_000 }, () => {
    // 41 of 400 are wrong, 0.8975: at most 1 draw in 40 may put the limit at 0.90 or above.
    const rows = Array.from({ length: 400 }, (_, i) =>
      row(i + 1, `${i < 41 ? 'w' : 'g'}${i}.example`, 10_000 + i),
    );
    const one = record({ rows });
    const passed = Array.from({ length: 400 }, (_, i) => {
      const { listings, gate } = open([{ ...one, runId: `run-${i}` }]);
      labelAll(listings);
      return (gate('identity_precision').estimate?.limit ?? 400) >= 360;
    }).filter(Boolean).length;
    expect(passed).toBeLessThanOrEqual(20);
  });
});

describe('the lower limit of a sample', () => {
  /** By Pascal's triangle and a walk up from none right: nothing shared with `lowerLimit`. */
  const triangle: number[][] = [[1]];
  for (let a = 1; a <= 30; a++) {
    const above = triangle[a - 1] as number[];
    triangle.push(Array.from({ length: a + 1 }, (_, b) => (above[b - 1] ?? 0) + (above[b] ?? 0)));
  }
  const choose = (a: number, b: number) => triangle[a]?.[b] ?? 0;
  const slow = (units: number, n: number, right: number) => {
    for (let k = 0; k <= units; k++) {
      let ways = 0;
      for (let i = right; i <= n; i++) ways += choose(k, i) * choose(units - k, n - i);
      if (ways * 40 > choose(units, n)) return k;
    }
    return Number.NaN;
  };
  it('is what counting every sample gives, for every run of up to 30', () => {
    for (let units = 1; units <= 30; units++) {
      for (let n = 1; n <= units; n++) {
        for (let right = 0; right <= n; right++) {
          const limit = lowerLimit(units, n, right);
          if (limit !== slow(units, n, right)) {
            expect([units, n, right, limit]).toEqual([units, n, right, slow(units, n, right)]);
          }
        }
      }
    }
  });
  it('is the count itself when all are labelled', () => {
    expect([lowerLimit(40, 40, 39), lowerLimit(40, 40, 0)]).toEqual([39, 0]);
  });
  it('needs these many labels, all right, to reach a gate', () => {
    const least = (units: number, percent: number) => {
      let n = 1;
      while (lowerLimit(units, n, n) * 100 < percent * units) n++;
      return n;
    };
    const sizes = [100, 200, 350, 400, 800, 1_500];
    expect(sizes.map((u) => least(u, 90))).toEqual([28, 31, 33, 33, 34, 35]);
    expect(sizes.map((u) => least(u, 98))).toEqual([71, 104, 128, 134, 155, 167]);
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
      for (const l of p.listings) {
        l.label = { ...l.label, relation: 'exact' };
        for (const o of l.offers) o.label.priceCorrect = 'yes';
      }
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
  it('give no figure once other listings are the exact ones', () => {
    const was = [record({ rows: [...good(6), ...wrong()] })];
    const { file, listings, value } = open(was);
    labelAll(listings);
    expect(value('identity_precision')).toEqual({ n: 10, value: 0.6 });
    const now = [record({ rows: [...good(6), ...wrong({ group: 'substitute' })] })];
    for (const f of rescoreReview(file, sampleOf({ searches: now, unrecordable: [] }, queries))) {
      expect([f.name, f.n, f.value]).toEqual([f.name, 0, null]);
      expect(f.why).toContain('an earlier state of the run');
    }
  });
  it('are known by each thing a label is about: listings, offers and headlines', () => {
    const [a, b] = [row(1, 'a.example', 100), row(2, 'b.example', 200)];
    const state = (rows: readonly ReturnType<typeof row>[], headline?: number) =>
      sampleOf(
        {
          searches: [record({ rows, ...(headline === undefined ? {} : { headline }) })],
          unrecordable: [],
        },
        queries,
      )?.state;
    const one = state([a, b]);
    expect(state([a, b], 1)).toBe(one);
    expect(state([a, row(2, 'b.example', 201)])).not.toBe(one);
    expect(state([a, b, row(3, 'c.example', null, { ...unpriced, ...undecided })])).not.toBe(one);
    expect(state([a, b], 2)).not.toBe(one);
  });
  it('are told from sizes that were changed by hand', () => {
    const { file, sample } = open([record({ rows: good(9) })], [], { identity: 4, price: 4 });
    label(file);
    file.samples = { identity: 4, price: 5 };
    const now = sampleOf(
      { searches: [record({ rows: good(9) })], unrecordable: [] },
      queries,
      file.samples,
    );
    expect(now?.state).toBe(sample.state);
    for (const f of rescoreReview(file, now)) {
      expect([f.n, f.value]).toEqual([0, null]);
      expect(f.why).toContain('sizes were changed after it was drawn');
      expect(f.why).not.toContain('earlier state');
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
    const sized = sampleOf({ searches: [one], unrecordable: [] }, queries, ALL)?.fingerprint;
    expect(sized).not.toBe(print([one]));
  });
});
