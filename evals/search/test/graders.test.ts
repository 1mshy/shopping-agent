import { describe, expect, it } from 'vitest';
import {
  type Assertion,
  budgets,
  costOf,
  coverage,
  currency,
  type Figure,
  grade,
  priceAge,
  repeatAgreement,
  sourceState,
  speed,
  spend,
  stores,
  verifiedStores,
} from '../lib/graders.ts';
import { parseRecords } from '../lib/record.ts';
import { median, percentile } from '../lib/stats.ts';
import { at, BODY, catalog, modelRun, record, row, storeSource } from './synthetic.ts';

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
    const g = grade([]);
    expect(g.figures.length).toBeGreaterThan(0);
    for (const f of g.figures) expect([f.name, f.n, f.value]).toEqual([f.name, 0, null]);
    for (const a of g.assertions) expect([a.name, a.n, a.violations]).toEqual([a.name, 0, []]);
  });
});

describe('speed', () => {
  it('counts completed searches only', () => {
    const wall = (trial: number, wallMs: number, status = 'completed') =>
      record({ trial, over: { wallMs, status } });
    const g = speed([wall(1, 9_000), wall(2, 31_000), wall(3, 12_000), wall(4, 99, 'cancelled')]);
    expect(figure(g, 'wall_p50')).toEqual({ n: 3, value: 12_000 });
    expect(figure(g, 'wall_p95')).toEqual({ n: 3, value: 31_000 });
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
  const agreement = (records: ReturnType<typeof trials>) =>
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
  it('takes no credit for a pair with no headline at all, or without its three trials', () => {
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
    const all = parseRecords([a, renumbered, c].map((r) => JSON.stringify(r)).join('\n'));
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
  it('finds too many calls, a late call, a late search and an overspent one', () => {
    const seven = modelRun(1);
    const over = [
      record({
        trial: 1,
        over: { run: { ...seven, stepsNotRecorded: 6 } },
      }),
      record({ trial: 2, over: { run: modelRun(1, 0, 21_001) } }),
      record({ trial: 3, over: { wallMs: 41_001 } }),
      record({ trial: 4, over: { run: modelRun(30_000_001) } }),
      record({ trial: 5, over: { run: modelRun(null) } }),
    ];
    const g = budgets(over);
    for (const name of [
      'model_calls_within_limit',
      'call_deadline_held',
      'search_deadline_held',
      'spend_within_cap',
    ]) {
      expect([name, check(g, name).violations.length]).toEqual([name, 1]);
    }
    // The unknown costs (a missing step, no price) are not claimed to be within the cap.
    expect(check(g, 'spend_within_cap').n).toBe(3);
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
    expect(check(g, 'every_attempt_seen_on_the_wire').violations).toHaveLength(1);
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

describe('search engines', () => {
  it('counts the searches that went without one, and those that had none', () => {
    const engine = (name: string, over: Record<string, unknown> = {}) => {
      const { host: _, storeId: __, ...rest } = storeSource('x', over);
      return { ...rest, kind: 'web_search', engine: name };
    };
    const off = { attempted: false, completed: false };
    const walled = { completed: false, walled: true };
    const search = (trial: number, sources: unknown[]) =>
      record({ trial, rows: [], over: { coverage: { sources } } });
    const { counts } = grade([
      search(1, [engine('a'), engine('b')]),
      search(2, [engine('a'), engine('b', off)]),
      search(3, [engine('a', walled), engine('b', off)]),
      search(4, [catalog]),
    ]);
    expect(counts.searchesWithAnEngineNotAsked).toBe(2);
    expect(counts.searchesWithNoEngineAnswering).toBe(1);
  });
});

describe('records', () => {
  it('names the line that is not a record', () => {
    const good = JSON.stringify(record());
    expect(parseRecords(`${good}\n\n${good}\n`)).toHaveLength(2);
    expect(() => parseRecords(`${good}\n{"formatVersion":1`)).toThrow('line 2 is not JSON');
    expect(() => parseRecords('{}')).toThrow('line 1: ');
  });
});
