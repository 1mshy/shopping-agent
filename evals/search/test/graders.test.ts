import { describe, expect, it } from 'vitest';
import {
  type Assertion,
  budgets,
  costOf,
  coverage,
  currency,
  type Figure,
  type GradeSetup,
  grade,
  priceAge,
  repeatAgreement,
  sourceState,
  speed,
  spend,
  storeKey,
  stores,
  verifiedStores,
} from '../lib/graders.ts';
import { parseEntries, storeReads } from '../lib/record.ts';
import { median, percentile } from '../lib/stats.ts';
import {
  at,
  BODY,
  catalog,
  modelRun,
  record,
  row,
  storeSource,
  unrecordable,
} from './synthetic.ts';

const figure = (all: readonly Figure[], name: string) => {
  const found = all.find((f) => f.name === name);
  if (found === undefined) throw new Error(`no figure ${name}`);
  return { n: found.n, value: found.value };
};
const check = (all: readonly Assertion[], name: string) => {
  const found = all.find((a) => a.name === name);
  if (found === undefined) throw new Error(`no assertion ${name}`);
  return found;
};

describe('statistics', () => {
  it('takes the nearest-rank percentile, never an interpolation', () => {
    const v = [40, 10, 30, 20];
    expect([percentile(v, 50), percentile(v, 75), percentile(v, 95)]).toEqual([20, 30, 40]);
    expect(percentile([7], 50)).toBe(7);
    expect(percentile([], 50)).toBeNull();
    expect(() => percentile(v, 0)).toThrow(RangeError);
  });
  it('takes the middle, or the mean of the two middles', () => {
    expect([median([3, 1, 2]), median([4, 1, 2, 3]), median([])]).toEqual([2, 2.5, null]);
  });
});

describe('no searches', () => {
  it('gives no figure and no assertion a value', () => {
    const g = grade({ searches: [], unrecordable: [] });
    expect(g.figures.length).toBeGreaterThan(0);
    for (const f of g.figures) expect([f.name, f.n, f.value]).toEqual([f.name, 0, null]);
    for (const a of g.assertions) expect([a.name, a.n, a.violations]).toEqual([a.name, 0, []]);
  });
});

describe('speed', () => {
  const wall = (trial: number, wallMs: number, over: Record<string, unknown> = {}) =>
    record({ trial, over: { wallMs, ...over } });
  const failed = { status: 'failed', result: { kind: 'failed', code: 'crashed' } };
  const lost = 'did not complete';
  const many = (n: number, wallMs: number, from = 0, over = {}) =>
    Array.from({ length: n }, (_, i) => wall(from + i + 1, wallMs, over));
  it('ranks a search that did not complete after every completed one, however fast it failed', () => {
    const quick = speed([...many(3, 38_000), ...many(4, 100, 3, failed)]);
    expect(figure(quick, 'wall_p50')).toEqual({ n: 7, value: lost });
    expect(quick[0]?.note).toContain('4 not completed');
    expect(figure(quick, 'wall_p50[completed only]')).toEqual({ n: 3, value: 38_000 });
    const slow = speed([...many(3, 9_000), ...many(6, 90_000, 3, failed)]);
    expect(figure(slow, 'wall_p50')).toEqual({ n: 9, value: lost });
    expect(figure(slow, 'wall_p95')).toEqual({ n: 9, value: lost });
    expect(figure(slow, 'wall_max[completed only]')).toEqual({ n: 3, value: 9_000 });
  });
  it('still gives a time when the rank falls on a completed search', () => {
    const g = speed([...many(19, 10_000), ...many(1, 100, 19, failed)]);
    expect(figure(g, 'wall_p50')).toEqual({ n: 20, value: 10_000 });
    expect(figure(g, 'wall_p95')).toEqual({ n: 20, value: 10_000 });
    expect(g[0]?.note).toContain('1 not completed');
  });
  it('has no time at all when nothing completed', () => {
    const g = speed(many(2, 100, 0, failed));
    expect(figure(g, 'wall_p50')).toEqual({ n: 2, value: lost });
    expect(figure(g, 'wall_p50[completed only]')).toEqual({ n: 0, value: null });
  });
  it('leaves out only what was cancelled on purpose, and says how many', () => {
    const g = speed([
      wall(1, 9_000),
      wall(2, 99, { status: 'cancelled', cancelRequestedAt: at(50) }),
    ]);
    expect(figure(g, 'wall_p95')).toEqual({ n: 1, value: 9_000 });
    expect(figure(g, 'wall_max[completed only]')).toEqual({ n: 1, value: 9_000 });
    expect(g[0]?.note).toContain('1 cancelled on purpose');
  });
  it('gives p95 and not p90', () => {
    const g = speed(Array.from({ length: 20 }, (_, i) => wall(i + 1, (i + 1) * 100)));
    expect(figure(g, 'wall_p95')).toEqual({ n: 20, value: 1_900 });
    expect(figure(g, 'wall_p50')).toEqual({ n: 20, value: 1_000 });
  });
  it('gives completed searches with a model step and without one apart', () => {
    const none = { run: null, wire: [] };
    const g = speed([
      wall(1, 9_000),
      wall(2, 1_000, none),
      wall(3, 5, { ...none, ...failed }),
      wall(4, 5, failed),
    ]);
    expect(figure(g, 'wall_p95[completed only, with a model step]')).toEqual({
      n: 1,
      value: 9_000,
    });
    expect(figure(g, 'wall_p95[completed only, no model step]')).toEqual({ n: 1, value: 1_000 });
  });
  it('counts a search that could not be recorded as not completed, whether or not it ended', () => {
    for (const wallMs of [5, null]) {
      const g = speed([wall(1, 9_000)], [unrecordable({ trial: 2, wallMs })]);
      expect(figure(g, 'wall_p50')).toEqual({ n: 2, value: 9_000 });
      expect(figure(g, 'wall_p95')).toEqual({ n: 2, value: lost });
      expect(figure(g, 'wall_max[completed only]')).toEqual({ n: 1, value: 9_000 });
    }
  });
});

describe('spend', () => {
  it('keeps an unknown cost apart, never as zero', () => {
    const all = [
      record({ trial: 1, over: { run: modelRun(400_000) } }),
      record({ trial: 2, over: { run: modelRun(600_000) } }),
      record({ trial: 3, over: { run: modelRun(null) } }),
    ];
    const g = spend(all);
    expect(figure(g, 'spend_median')).toEqual({ n: 2, value: 0.0005 });
    expect(figure(g, 'spend_max')).toEqual({ n: 2, value: 0.0006 });
    expect(g[0]?.note).toContain('1 of unknown cost');
    expect(figure(g, 'input_tokens_median')).toEqual({ n: 2, value: 1_000 });
  });
  it('has no value when every cost is unknown', () => {
    expect(figure(spend([record({ over: { run: modelRun(null) } })]), 'spend_max')).toEqual({
      n: 0,
      value: null,
    });
  });
  it('takes no cost as known in another currency, or of a run that has not ended', () => {
    const run = modelRun(5);
    const euro = { ...run.record, cost: { ...run.record.cost, currency: 'EUR' } };
    expect(costOf(record({ over: { run: { ...run, record: euro } } }))).toBe('unknown');
    const open = { ...run.record, status: 'running', endedAt: null };
    expect(costOf(record({ over: { run: { ...run, record: open } } }))).toBe('unknown');
  });
  it('takes a cost with a source and no amount as unknown, not as zero', () => {
    const run = modelRun(5);
    const cost = { ...run.record.cost, amountNanos: null };
    const priced = record({ over: { run: { ...run, record: { ...run.record, cost } } } });
    expect(costOf(priced)).toBe('unknown');
    expect(figure(spend([priced]), 'spend_median')).toEqual({ n: 0, value: null });
  });
  it('counts a search that could not be recorded beside the known costs', () => {
    const g = spend([record()], [unrecordable({ trial: 2 })]);
    expect(g[0]?.note).toContain('1 that could not be recorded');
  });
  it('knows no_run from a call the run records lost', () => {
    expect(costOf(record({ over: { run: null, wire: [] } }))).toBe('no_run');
    expect(costOf(record({ over: { run: null } }))).toBe('unknown');
    expect(costOf(record({ over: { run: { ...modelRun(5), stepsNotRecorded: 1 } } }))).toBe(
      'unknown',
    );
  });
});

describe('verified stores', () => {
  it('counts distinct stores of exact rows with a price in the market currency', () => {
    const r = record({
      rows: [
        row(1, 'www.a.example', 100),
        row(2, 'a.example', 110),
        row(3, 'b.example', 120, { section: 'out_of_stock', availability: 'out' }),
        row(4, 'c.example', null, { section: 'unpriced' }),
        row(5, 'd.example', 90, { group: 'substitute', relation: 'unknown' }),
        row(6, 'e.example', 80, { group: null, section: null, apart: 'outlier' }),
        row(7, 'f.example', 70, { group: 'used', condition: 'used_good' }),
        row(8, 'g.example', 60, { price: { amountMinor: 60, currency: 'USD' } }),
      ],
    });
    expect([...verifiedStores(r)]).toEqual(['a.example', 'b.example']);
    const g = stores([r]);
    expect(figure(g, 'verified_stores_median')).toEqual({ n: 1, value: 2 });
    expect(figure(g, 'verified_stores_not_out_of_stock_median')).toEqual({ n: 1, value: 1 });
  });
  it('counts one shop once under its hosts, and two shops of one platform twice', () => {
    const hosts = ['www.brand.ca', 'shop.brand.ca', 'm.brand.ca', 'brand.com'];
    const shared = ['one.myshopify.com', 'two.myshopify.com'];
    const r = record({ rows: [...hosts, ...shared].map((h, i) => row(i + 1, h, 100)) });
    expect([...verifiedStores(r)].sort()).toEqual([
      'brand.ca',
      'brand.com',
      'one.myshopify.com',
      'two.myshopify.com',
    ]);
  });
  it('says beside the figure what counts as a store', () => {
    const note = stores([record()])[0]?.note ?? '';
    for (const words of [
      'out-of-stock',
      'registrable domain',
      'brand.ca, brand.com and brand.myshopify.com counts as three',
      'bigcartel',
    ]) {
      expect(note).toContain(words);
    }
  });
  it('folds as that note says', () => {
    expect(['brand.ca', 'brand.com', 'brand.myshopify.com'].map(storeKey)).toEqual([
      'brand.ca',
      'brand.com',
      'brand.myshopify.com',
    ]);
    for (const host of ['bigcartel.com', 'mybigcommerce.com', 'ecwid.com', 'jimdosite.com']) {
      expect([storeKey(`one.${host}`), storeKey(`two.${host}`)]).toEqual([host, host]);
    }
  });
  it('counts a pair whose searches could not be recorded as a pair with no store', () => {
    const six = Array.from({ length: 6 }, (_, i) => row(i + 1, `s${i}.example`, 100));
    const searches = [1, 2, 3].map((trial) => record({ trial, rows: six }));
    const queryId = 'example-p002.us';
    const broken = [1, 2, 3].map((trial) =>
      unrecordable({ queryId, key: `${queryId}#${trial}`, trial }),
    );
    const market = { country: 'US', currency: 'USD', language: 'en' } as const;
    const queries = [{ id: queryId, home: true, market }];
    const g = grade({ searches, unrecordable: broken }, undefined, queries).figures;
    expect(figure(g, 'verified_stores_median')).toEqual({ n: 2, value: 3 });
    expect(figure(g, 'verified_stores_median[home market]')).toEqual({ n: 2, value: 3 });
    expect(figure(g, 'verified_stores_median[US]')).toEqual({ n: 1, value: 0 });
    expect(figure(g, 'repeat_headline_agreement')).toEqual({ n: 2, value: 0.5 });
    expect(() => stores(searches, broken)).toThrow('no query example-p002.us in the set');
  });
  it("counts one trial that could not be recorded as 0 in its pair's median", () => {
    const searches = [record({ trial: 1 })];
    expect(
      figure(stores(searches, [unrecordable({ trial: 2 })]), 'verified_stores_median'),
    ).toEqual({ n: 1, value: 1 });
  });
  it('is a median over pairs of the median of their trials, never a union', () => {
    const one = (id: number) => [row(id, `s${id}.example`, 100)];
    const g = stores([
      record({ trial: 1, rows: one(1) }),
      record({ trial: 2, rows: one(2) }),
      record({ trial: 3, rows: one(3) }),
      record({ query: 'example-p002', rows: [] }),
      record({ country: 'US', rows: [] }),
    ]);
    expect(figure(g, 'verified_stores_median')).toEqual({ n: 3, value: 0 });
    expect(figure(g, 'verified_stores_median[CA]')).toEqual({ n: 2, value: 0.5 });
    expect(figure(g, 'verified_stores_median[home market]')).toEqual({ n: 2, value: 0.5 });
  });
  it('counts a failed search as no store and leaves a cancelled one out', () => {
    const failed = record({
      over: { status: 'failed', result: { kind: 'failed', code: 'crashed' } },
    });
    const stopped = record({
      query: 'example-p002',
      over: { status: 'cancelled', cancelRequestedAt: at(500) },
    });
    expect(figure(stores([failed, stopped]), 'verified_stores_median')).toEqual({ n: 1, value: 0 });
  });
});

describe('price age', () => {
  it('measures each shown offer at the end of the search', () => {
    const aged = (id: number, ms: number) => row(id, `s${id}.example`, 100, { observedAt: at(ms) });
    const fresh = priceAge([record({ rows: [aged(1, 4_000), aged(2, 9_000)] })]);
    expect([fresh.figure.n, fresh.figure.value, fresh.check.violations]).toEqual([2, 6_000, []]);
    const bad = priceAge([
      record({
        rows: [
          aged(1, 10_000 - 600_000),
          aged(2, 10_000 - 600_001),
          aged(3, 11_000),
          row(4, 's4.example', 100, { observedAt: null }),
        ],
      }),
    ]).check;
    expect(bad.n).toBe(4);
    expect(bad.violations).toHaveLength(3);
  });
});

describe('repeat agreement', () => {
  const trials = (heads: readonly (readonly [number, number] | null)[]) =>
    heads.map((h, i) =>
      record({
        trial: i + 1,
        rows: h === null ? [] : [row(h[0], `s${h[0]}.example`, h[1]), row(9, 'z.example', 99_999)],
      }),
    );
  const agreement = (records: readonly ReturnType<typeof record>[]) =>
    figure(repeatAgreement(records, 3), 'repeat_headline_agreement');

  it('agrees on one listing at one price', () => {
    const same = trials([
      [1, 100],
      [1, 100],
      [1, 100],
    ]);
    expect(agreement(same)).toEqual({ n: 1, value: 1 });
  });
  it('sees a headline that changes its price, its listing, or goes away', () => {
    for (const last of [[1, 101], [2, 100], null] as const) {
      const g = repeatAgreement(trials([[1, 100], [1, 100], last]), 3);
      expect(figure(g, 'repeat_headline_agreement')).toEqual({ n: 1, value: 0 });
    }
  });
  it('compares the folded page and the price, and gives the links as stored beside it', () => {
    const page = 'https://shop.example/products/x';
    const both = (links: readonly string[], prices = [49_999, 49_999, 49_999]) => {
      const g = repeatAgreement(
        links.map((link, i) =>
          record({
            trial: i + 1,
            rows: [row(1, 'shop.example', prices[i] ?? 0)],
            urls: { 1: link },
          }),
        ),
        3,
      );
      return [
        figure(g, 'repeat_headline_agreement'),
        figure(g, 'repeat_headline_agreement[links as stored]'),
      ];
    };
    const yes = { n: 1, value: 1 };
    const no = { n: 1, value: 0 };
    for (const name of ['srsltid', 'msclkid']) {
      const tracked = ['a', 'b', 'c'].map((id) => `${page}?${name}=${id}`);
      expect([name, ...both(tracked)]).toEqual([name, yes, no]);
    }
    expect(both([page, page, page])).toEqual([yes, yes]);
    const variants = [1, 1, 2].map((v) => `${page}?variant=${v}`);
    expect(both(variants)).toEqual([no, no]);
    expect(both([page, page, page], [49_999, 49_999, 48_999])).toEqual([no, no]);
  });
  it('sees the same amount in another currency as another price', () => {
    const usd = { price: { amountMinor: 100, currency: 'USD' as const } };
    const all = [{}, {}, usd].map((over, i) =>
      record({ trial: i + 1, rows: [row(1, 'a.example', 100, over)] }),
    );
    expect(agreement(all)).toEqual({ n: 1, value: 0 });
  });
  it('has its gate on the folded page alone', () => {
    const g = repeatAgreement([record()], 3);
    expect(g.filter((f) => f.target !== undefined).map((f) => f.name)).toEqual([
      'repeat_headline_agreement',
    ]);
  });
  it('says apart that the stores agreed when only the price moved', () => {
    const g = repeatAgreement(
      trials([
        [1, 100],
        [1, 100],
        [1, 101],
      ]),
      3,
    );
    expect(figure(g, 'repeat_exact_stores_agreement')).toEqual({ n: 1, value: 1 });
  });
  it('counts a pair with a trial that did not complete as a disagreement', () => {
    const failed = { status: 'failed', result: { kind: 'failed', code: 'crashed' } };
    const pair = (p: number, over: Record<string, unknown>) =>
      [1, 2, 3].map((trial) =>
        record({ query: `example-p${p}`, trial, over: trial === 3 ? over : {} }),
      );
    const nine = Array.from({ length: 9 }, (_, i) => pair(i + 2, failed)).flat();
    const g = repeatAgreement([...pair(1, {}), ...nine], 3);
    for (const name of ['repeat_headline_agreement', 'repeat_exact_stores_agreement']) {
      expect(figure(g, name)).toEqual({ n: 10, value: 0.1 });
    }
    expect(g[0]?.note).toContain('9 pairs with a trial that did not complete');
    // One failure is enough, before the other trials are run and whatever they show.
    expect(agreement([record({ over: failed })])).toEqual({ n: 1, value: 0 });
    const lost = unrecordable({ trial: 3 });
    const two = [record({ trial: 1 }), record({ trial: 2 })];
    expect(figure(repeatAgreement(two, 3, [lost]), 'repeat_headline_agreement')).toEqual({
      n: 1,
      value: 0,
    });
  });
  it('leaves out a pair with no headline at all, or whose trials are not all run yet', () => {
    expect(agreement(trials([null, null, null]))).toEqual({ n: 0, value: null });
    expect(
      agreement(
        trials([
          [1, 100],
          [1, 100],
        ]),
      ),
    ).toEqual({ n: 0, value: null });
  });
  it('compares pages, not the row ids of separate databases', () => {
    const [a, b, c] = trials([
      [1, 100],
      [1, 100],
      [1, 100],
    ]);
    const renumbered = JSON.parse(JSON.stringify(b).replaceAll('"listingId":1,', '"listingId":7,'));
    const text = [a, renumbered, c].map((r) => JSON.stringify(r)).join('\n');
    const all = parseEntries(text).searches;
    expect(agreement(all)).toEqual({ n: 1, value: 1 });
  });
  it('is not measured from one trial', () => {
    expect(figure(repeatAgreement([record()], 1), 'repeat_headline_agreement').value).toBeNull();
  });
});

describe('currency', () => {
  const usd = { price: { amountMinor: 100, currency: 'USD' as const } };
  it('takes a foreign offer that is set apart and says why', () => {
    const apart = { group: null, section: null, ...usd } as const;
    const g = currency([
      record({
        rows: [
          row(1, 'a.example', 100),
          row(2, 'b.example', 100, {
            ...apart,
            apart: 'other_currency',
            exclusions: ['other_currency'],
          }),
          row(3, 'c.example', 100, {
            ...apart,
            apart: 'not_the_product',
            exclusions: ['not_the_product', 'other_currency'],
          }),
        ],
      }),
    ]);
    expect([g.n, g.violations]).toEqual([3, []]);
  });
  it('is a violation in a group, apart for another reason only, or as the headline', () => {
    const g = currency([
      record({
        rows: [
          row(1, 'a.example', 100, { ...usd, exclusions: ['other_currency'] }),
          row(2, 'b.example', 1, { ...usd, group: null, section: null, apart: 'outlier' }),
        ],
      }),
    ]);
    expect(g.n).toBe(2);
    expect(g.violations).toHaveLength(3);
  });
});

describe('budget assertions', () => {
  it('holds on a plain search', () => {
    for (const a of budgets([record()])) {
      expect([a.name, a.violations]).toEqual([a.name, []]);
      expect([a.name, a.n]).toEqual([a.name, a.name === 'no_call_after_cancel' ? 0 : 1]);
    }
  });
  it('finds a call after the cancel, in the run or on the wire', () => {
    const cancelledAt = (ms: number) =>
      record({ over: { status: 'cancelled', cancelRequestedAt: at(ms) } });
    expect(check(budgets([cancelledAt(100)]), 'no_call_after_cancel')).toMatchObject({
      n: 1,
      violations: [],
    });
    expect(check(budgets([cancelledAt(99)]), 'no_call_after_cancel').violations).toHaveLength(1);
    const wireOnly = record({
      over: {
        status: 'cancelled',
        cancelRequestedAt: at(50),
        run: null,
        wire: [{ at: at(51), body: BODY }],
      },
    });
    expect(check(budgets([wireOnly]), 'no_call_after_cancel').violations).toHaveLength(1);
  });
  it('takes each limit itself as held, and one past it as broken', () => {
    const calls = (turns: number) => {
      const run = modelRun(1);
      return { run: { ...run, record: { ...run.record, turns } } };
    };
    const cases: [string, Record<string, unknown>, Record<string, unknown>][] = [
      ['model_calls_within_limit', calls(6), calls(7)],
      ['call_deadline_held', { run: modelRun(1, 0, 21_000) }, { run: modelRun(1, 0, 21_001) }],
      ['search_deadline_held', { wallMs: 41_000 }, { wallMs: 41_001 }],
      ['spend_within_cap', { run: modelRun(30_000_000) }, { run: modelRun(30_000_001) }],
    ];
    for (const [name, held, past] of cases) {
      const at = (over: Record<string, unknown>) => check(budgets([record({ over })]), name);
      expect([name, at(held).n, at(held).violations.length]).toEqual([name, 1, 0]);
      expect([name, at(past).n, at(past).violations.length]).toEqual([name, 1, 1]);
    }
  });
  it('does not claim an unknown cost to be within the cap', () => {
    const g = budgets([record({ over: { run: modelRun(null) } })]);
    expect(check(g, 'spend_within_cap')).toMatchObject({ n: 0, violations: [] });
  });
  it('finds the same broken rules in the request the run recorder keeps', () => {
    const run = modelRun(1);
    const step = run.steps[0];
    const with_ = (request: unknown) =>
      record({ over: { run: { ...run, steps: [{ ...step, payload: { request } }] } } });
    const messages = [{ role: 'user', content: [] }];
    const name = 'request_rules_in_the_run_record';
    for (const bad of [
      { messages, temperature: 0 },
      { messages: [...messages, { role: 'assistant', content: [] }] },
      { messages, thinking: { type: 'enabled' } },
    ]) {
      expect(check(budgets([with_(bad)]), name)).toMatchObject({ n: 1 });
      expect(check(budgets([with_(bad)]), name).violations).toHaveLength(1);
    }
  });
  it('takes a run record that is gone, though a request left, as a violation', () => {
    const g = check(budgets([record({ over: { run: null } })]), 'run_record_is_whole');
    expect([g.n, g.violations]).toEqual([1, ['example-p001.ca#1: the run record is missing']]);
    const none = record({ over: { run: null, wire: [] } });
    expect(check(budgets([none]), 'run_record_is_whole').n).toBe(0);
  });
  it('cannot call the number of calls held when the run record is gone', () => {
    const lost = check(budgets([record({ over: { run: null } })]), 'model_calls_within_limit');
    expect([lost.n, lost.violations]).toEqual([
      1,
      ['example-p001.ca#1: the run record is missing, 1 requests on the wire'],
    ]);
    const none = record({ over: { run: null, wire: [] } });
    expect(check(budgets([none]), 'model_calls_within_limit').n).toBe(0);
  });
  it('counts steps that were not recorded, as calls and as a gap in the record', () => {
    const gap = (stepsNotRecorded: number) =>
      budgets([record({ over: { run: { ...modelRun(1), stepsNotRecorded } } })]);
    expect(check(gap(5), 'model_calls_within_limit').violations).toEqual([]);
    expect(check(gap(6), 'model_calls_within_limit').violations).toEqual([
      'example-p001.ca#1: 7 calls',
    ]);
    expect(check(gap(1), 'run_record_is_whole').violations).toEqual([
      'example-p001.ca#1: 1 steps were not recorded',
    ]);
  });
  it('holds the deadline of a search that ended but could not be recorded', () => {
    const late = unrecordable({ wallMs: 41_001 });
    expect(check(budgets([], [late]), 'search_deadline_held').violations).toHaveLength(1);
    expect(check(budgets([], [unrecordable()]), 'search_deadline_held').n).toBe(0);
  });
  it('finds a sampling parameter, a prefill and a thinking budget on the wire', () => {
    const wire = [
      { ...BODY, temperature: 0 },
      { ...BODY, messages: [...BODY.messages, { role: 'assistant', content: '{' }] },
      { ...BODY, thinking: { type: 'enabled', budget_tokens: 1_024 } },
      BODY,
    ].map((body) => ({ at: at(100), body }));
    const g = budgets([record({ over: { wire } })]);
    expect(check(g, 'request_rules_on_the_wire')).toMatchObject({ n: 4 });
    expect(check(g, 'request_rules_on_the_wire').violations).toHaveLength(3);
    // One attempt is in the run record, four bodies left: the record is not the whole story.
    expect(check(g, 'run_record_is_whole').violations).toHaveLength(1);
  });
});

describe('coverage honesty', () => {
  it('takes a walled source as listed, in its state', () => {
    const walled = storeSource('a.example', { completed: false, walled: true });
    const g = coverage([
      record({
        rows: [row(1, 'a.example', 100)],
        over: { coverage: { sources: [catalog, walled] } },
      }),
    ]);
    expect([g.n, g.violations]).toEqual([2, []]);
    expect(sourceState(walled as Parameters<typeof sourceState>[0])).toBe('walled');
  });
  it('finds a store that was read and is not listed, and an enabled source left out', () => {
    const g = coverage([
      record({
        over: {
          coverage: { sources: [storeSource('a.example')] },
          expectedSources: ['catalog', 'web_search:searxng-external-brave'],
        },
      }),
    ]);
    expect(g.n).toBe(4);
    expect(g.violations).toHaveLength(3);
  });
  it('lets a web search that never reported stand for its engines', () => {
    const web = { ...storeSource('x'), kind: 'web_search', engine: 'web-search' } as Record<
      string,
      unknown
    >;
    const { host: _, storeId: __, ...engine } = web;
    const g = coverage([
      record({
        rows: [],
        over: {
          coverage: { sources: [catalog, { ...engine, completed: false, timedOut: true }] },
          expectedSources: ['catalog', 'web_search:searxng-external-brave'],
        },
      }),
    ]);
    expect(g.violations).toEqual([]);
  });
  it('fails a store listed as completed whose own read did not end well', () => {
    const graded = (state: string, source = {}) =>
      coverage([
        record({
          rows: [row(1, 'a.example', 100)],
          over: {
            coverage: { sources: [catalog, storeSource('a.example', source)] },
            reads: [
              { host: 'a.example', state: 'priced' },
              { host: 'a.example', state },
            ],
          },
        }),
      ]).violations;
    for (const state of ['walled', 'cut', 'reading']) {
      expect(graded(state)).toEqual([
        `example-p001.ca#1: store:a.example is completed, but a read of it ended ${state}`,
      ]);
    }
    expect(graded('no_price')).toEqual([]);
    expect(graded('walled', { completed: false, walled: true })).toEqual([]);
  });
  it('checks a failed read against its store: not completed, and its reason there', () => {
    const graded = (source: object, failure?: string) =>
      coverage([
        record({
          rows: [],
          over: {
            coverage: { sources: [catalog, storeSource('a.example', source)] },
            reads: [{ host: 'a.example', state: 'failed', ...(failure ? { failure } : {}) }],
          },
        }),
      ]).violations;
    const open = { completed: false, readFailures: ['timed_out', 'empty'] };
    expect(graded(open, 'empty')).toEqual([]);
    const where = 'example-p001.ca#1: store:a.example';
    expect(graded({}, 'empty')).toEqual([
      `${where} is completed, but a read of it ended failed`,
      `${where} does not give the reason a read of it failed (empty)`,
    ]);
    expect(graded(open, 'not_found')).toHaveLength(1);
    expect(graded(open)).toEqual([
      `${where} does not give the reason a read of it failed (none recorded)`,
    ]);
  });
  it('takes a failed read’s reason from the search’s log', () => {
    const block = { type: 'store_read', host: 'a.example', state: 'reading' };
    const ops = [
      { op: 'replace', path: '/state', value: 'failed' },
      { op: 'add', path: '/failure', value: 'timed_out' },
    ];
    const rows = [
      { event: 'block', payload: { blockId: 1, block } },
      { event: 'block', payload: { blockId: 2, block } },
      { event: 'patch', payload: { blockId: 2, ops } },
    ];
    expect(storeReads(rows)).toEqual([
      { host: 'a.example', state: 'reading' },
      { host: 'a.example', state: 'failed', failure: 'timed_out' },
    ]);
  });
  it('says which failed reads the log cannot tell apart', () => {
    const { note } = coverage([record()]);
    for (const words of ['no_price', 'timed out', 'network error']) expect(note).toContain(words);
  });
  it('tells a source that was not asked from one that failed', () => {
    const state = (over: Record<string, unknown>) =>
      sourceState(storeSource('a.example', over) as Parameters<typeof sourceState>[0]);
    expect(state({ attempted: false, completed: false })).toBe('not_attempted');
    expect(state({ completed: false })).toBe('failed');
    expect(state({ completed: false, timedOut: true })).toBe('timed_out');
    expect(state({ completed: false, stopped: true })).toBe('stopped');
    expect(state({ enabled: false, attempted: false, completed: false })).toBe('off');
  });
  it('refuses a record that contradicts itself', () => {
    const both = storeSource('a.example', { timedOut: true });
    const g = coverage([record({ over: { coverage: { sources: [both] } } })]);
    expect(g.violations).toEqual(['example-p001.ca#1: not a coverage record']);
  });
  it('has nothing to say of a search cancelled before it started', () => {
    const g = coverage([
      record({ over: { status: 'cancelled', result: { kind: 'not_started' }, coverage: null } }),
    ]);
    expect(g.n).toBe(0);
  });
});

describe('pages told apart by their query alone', () => {
  const page = (host: string, query = '') => `https://${host}/products/x${query}`;
  const six = Array.from({ length: 6 }, (_, i) => row(i + 1, `s${i}.example`, 100));
  const shown = (trial: number, query: string, rows = six) =>
    record({
      trial,
      rows,
      urls: Object.fromEntries(rows.map((r) => [r.listingId, page(r.host, query)])),
    });
  const count = (searches: readonly ReturnType<typeof record>[]) =>
    grade({ searches, unrecordable: [] }).counts.listingsDifferingOnlyInTheirQuery;
  it('are counted by the link they share, with their listings and all of the run', () => {
    const variant = '?variant=11';
    const three = [shown(1, ''), shown(2, variant), shown(3, variant)];
    expect(count(three)).toEqual({ links: 6, listings: 12, ofListings: 12 });
    // A third variant of one page is one more listing of the same link.
    const more = [shown(1, ''), shown(2, variant), shown(3, '?variant=12', six.slice(0, 1))];
    expect(count(more)).toEqual({ links: 6, listings: 13, ofListings: 13 });
  });
  it('are not what the key folds, nor pages of two pairs, paths or shops', () => {
    expect(count([shown(1, ''), shown(2, '?msclkid=1'), shown(3, '')])).toEqual({
      links: 0,
      listings: 0,
      ofListings: 6,
    });
    const urls = { 1: page('s0.example', '?variant=1') };
    const us = record({ rows: six.slice(0, 1), urls, country: 'US' });
    expect(count([shown(1, ''), us])).toEqual({ links: 0, listings: 0, ofListings: 7 });
  });
});

describe('search engines', () => {
  const engine = (name: string, over: Record<string, unknown> = {}) => {
    const { host: _, storeId: __, ...rest } = storeSource('x', over);
    return { ...rest, kind: 'web_search', engine: name };
  };
  const off = { attempted: false, completed: false };
  const walled = { completed: false, walled: true };
  const search = (trial: number, sources: unknown[]) =>
    record({ trial, rows: [], over: { coverage: { sources } } });
  it('counts the hits the candidate filter dropped, by reason, over engines and searches', () => {
    const none = {
      not_a_link: 0,
      duplicate: 0,
      denied_host: 0,
      not_a_product_page: 0,
      per_host_cap: 0,
      host_cap: 0,
    };
    const dropped = (over: Partial<typeof none>) => ({ droppedHits: { ...none, ...over } });
    const searches = [
      search(1, [
        engine('a', dropped({ not_a_product_page: 39, denied_host: 9 })),
        engine('b', dropped({ not_a_product_page: 1, duplicate: 2 })),
      ]),
      search(2, [engine('a', dropped({ not_a_product_page: 40, host_cap: 3 })), engine('b', off)]),
      search(3, [catalog]),
    ];
    expect(grade({ searches, unrecordable: [] }).counts.webSearchHitsDropped).toEqual({
      ...none,
      duplicate: 2,
      denied_host: 9,
      not_a_product_page: 80,
      host_cap: 3,
    });
    const quiet = grade({ searches: [search(1, [engine('a')])], unrecordable: [] });
    expect(quiet.counts.webSearchHitsDropped).toEqual(none);
  });
  it('counts the searches no engine of which found a listing, of those with web search on', () => {
    const searches = [
      search(1, [engine('a'), engine('b', off)]),
      search(2, [engine('a', walled), engine('b')]),
      search(3, [engine('a'), engine('b', { verified: 1 })]),
      search(4, [engine('a', { foundUnverified: 1 }), engine('b')]),
      // What the Catalog found is not the web search's.
      search(5, [{ ...catalog, verified: 5 }, engine('a')]),
      search(6, [{ ...catalog, verified: 5 }]),
    ];
    const { counts } = grade({ searches, unrecordable: [] });
    expect(counts.searchesWithWebSearchOn).toBe(5);
    expect(counts.searchesWithNoListingFromWebSearch).toBe(3);
  });
  it('counts the searches that went without one, and those that had none', () => {
    const searches = [
      search(1, [engine('a'), engine('b')]),
      search(2, [engine('a'), engine('b', off)]),
      search(3, [engine('a', walled), engine('b', off)]),
      search(4, [catalog]),
    ];
    const { counts } = grade({ searches, unrecordable: [] });
    expect(counts.searchesWithAnEngineNotAsked).toBe(2);
    expect(counts.searchesWithNoEngineAnswering).toBe(1);
  });
});

describe('a run set up so that a figure would mislead', () => {
  const setup: GradeSetup = { trials: 3, keepQueryCache: false, cancelAfterMs: null };
  const three = [1, 2, 3].map((trial) => record({ trial }));
  const why = (over: Partial<GradeSetup>, name: string) => {
    const f = grade({ searches: three, unrecordable: [] }, { ...setup, ...over }).figures.find(
      (x) => x.name === name,
    );
    return [f?.n, f?.value, f?.why];
  };
  it('has no speed and no repeat agreement when the query cache was kept', () => {
    const cache = 'the query cache was kept between trials';
    expect(why({}, 'repeat_headline_agreement')).toEqual([1, 1, undefined]);
    for (const name of [
      'repeat_headline_agreement',
      'repeat_headline_agreement[links as stored]',
      'repeat_exact_stores_agreement',
      'wall_p50',
      'wall_p95',
      'wall_p95[completed only]',
    ]) {
      expect(why({ keepQueryCache: true }, name)).toEqual([0, null, cache]);
    }
    expect(why({}, 'wall_p95')).toEqual([3, 10_000, undefined]);
    expect(why({ keepQueryCache: true }, 'verified_stores_median')).toEqual([1, 2, undefined]);
  });
  it('has no speed, stores or agreement when searches were cancelled on purpose', () => {
    for (const name of [
      'wall_p50',
      'wall_p95',
      'verified_stores_median',
      'repeat_headline_agreement',
    ]) {
      expect(why({ cancelAfterMs: 500 }, name)).toEqual([
        0,
        null,
        'searches were cancelled on purpose',
      ]);
    }
  });
});

describe('records', () => {
  const line = (over = {}) => JSON.stringify({ ...record(), ...over });
  it('names the line that is not a record', () => {
    const second = JSON.stringify(record({ trial: 2 }));
    expect(parseEntries(`${line()}\n\n${second}\n`).searches).toHaveLength(2);
    expect(() => parseEntries(`${line()}\n{"formatVersion":2\n${second}`)).toThrow(
      'line 2 is not JSON',
    );
    expect(() => parseEntries(line({ trial: 0 }))).toThrow('line 1: trial');
  });
  it('refuses a version it does not know', () => {
    expect(() => parseEntries(line({ formatVersion: 1 }))).toThrow('line 1: format version 1');
  });
  it('are refused when one trial of a pair is there twice', () => {
    const twice = { searches: [record(), record()], unrecordable: [] };
    expect(() => grade(twice)).toThrow('example-p001.ca trial 1 is recorded twice');
    const both = { searches: [record()], unrecordable: [unrecordable()] };
    expect(() => grade(both)).toThrow('recorded twice');
  });
  it('hold what broke a limit, for the graders to judge', () => {
    const run = modelRun(1);
    const seven = { ...run, record: { ...run.record, turns: 7 } };
    const { searches } = parseEntries(line({ run: seven }));
    expect(check(budgets(searches), 'model_calls_within_limit').violations).toEqual([
      'example-p001.ca#1: 7 calls',
    ]);
  });
  it('count a search that could not be recorded as a violation', () => {
    const g = grade({
      searches: [record()],
      unrecordable: [unrecordable({ trial: 2, key: 'k#2' })],
    });
    expect(check(g.assertions, 'every_search_is_recorded')).toMatchObject({
      n: 2,
      violations: ['k#2: broken'],
    });
  });
});
