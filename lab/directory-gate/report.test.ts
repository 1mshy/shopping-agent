import { expect, it } from 'vitest';
import {
  distribution,
  formatReport,
  labelSheet,
  pageKey,
  type Records,
  requestsBySite,
  stopOf,
  summarise,
  validateLabels,
} from './report.ts';
import type { PageRecord, ProductRecord, StoreRecord } from './run.ts';

const product = (productId: string, stores: string[]): ProductRecord => ({
  kind: 'product',
  formatVersion: 1,
  side: 'dev',
  productId,
  country: 'CA',
  query: `${productId} query`,
  watchId: 1,
  identity: { brand: 'Acme', model: productId, mustHave: { colour: 'red' } },
  stores,
});

const store = (
  productId: string,
  host: string,
  position: number,
  taken: number,
  state: 'answered' | 'failed' | 'skipped' = 'answered',
): StoreRecord => ({
  kind: 'store',
  formatVersion: 1,
  side: 'dev',
  productId,
  host,
  marketPrefix: '',
  position,
  query: 'q',
  fingerprint: {
    kind: 'fresh',
    isShop: 'yes',
    platform: 'shopify',
    platformEvidence: null,
    ucpCatalogEndpoint: null,
    searchAction: null,
    openSearchTemplate: null,
    probes: [],
  },
  gate:
    state === 'skipped'
      ? 'shop_unconfirmed'
      : state === 'failed'
        ? 'fingerprint_incomplete'
        : 'searched',
  fetches:
    state === 'failed'
      ? [
          {
            url: `https://${host}/`,
            rung: 'http',
            outcome: { kind: 'ok', rung: 'http' },
            status: 200,
          },
          {
            url: `https://${host}/search/suggest.json`,
            rung: 'api',
            outcome: { kind: 'refused_by_policy', rung: 'api', reason: 'robots' },
            status: null,
          },
        ]
      : [],
  search: {
    state,
    route: state === 'answered' ? 'shopify_suggest' : null,
    result: state === 'answered' ? 'results' : null,
    outcome: null,
    candidates: [],
    taken: Array.from({ length: taken }, (_, i) => ({
      url: `https://${host}/products/${i}`,
      storeHost: host,
      marketPrefix: '',
      title: `t${i}`,
      gtin: null,
      mpn: null,
      sku: null,
      brand: null,
      variant: {},
    })),
  },
  exchanges: 3,
  startedAt: '2026-12-01T00:00:00.000Z',
  ms: 1,
});

const page = (
  productId: string,
  host: string,
  storePosition: number,
  position: number,
  relation: string | null,
  kind = 'read',
): PageRecord => ({
  kind: 'page',
  formatVersion: 1,
  side: 'dev',
  productId,
  host,
  storePosition,
  position,
  url: `https://${host}/products/${position}`,
  link: `https://${host}/products/${position}`,
  roleAtLookup: relation === 'exact' ? 'tracked' : 'candidate',
  searchVerdict: null,
  check: { kind, reason: kind === 'failed' ? 'no_price' : null, cause: null, why: null },
  read: null,
  facts:
    kind === 'read'
      ? { title: `title ${position}`, brand: 'Acme', mpn: null, gtin: null, sku: null, options: {} }
      : null,
  verdict:
    relation === null
      ? null
      : { relation, decidedBy: 'rules', differingAttrs: [], decidedAt: '2026-12-01T00:00:00.000Z' },
  rule: relation === null ? null : { relation, rule: 'secret-rule', decidedBy: 'rules' },
  exact: relation === 'exact',
  sweepLog: [],
  fetches: [],
  exchanges: 2,
  startedAt: '2026-12-01T00:00:00.000Z',
  ms: 1,
});

// a: two stores verified; b: none (one store failed its search, one read failed); c: one store
// verified; d: incomplete (its second store has no record), left out.
const records: Records = {
  products: [
    product('a', ['s1', 's2']),
    product('b', ['s1', 's3']),
    product('c', ['s2']),
    product('d', ['s1', 's2']),
  ],
  stores: [
    store('a', 's1', 0, 2),
    store('a', 's2', 1, 1),
    store('b', 's1', 0, 1),
    store('b', 's3', 1, 0, 'failed'),
    store('c', 's2', 0, 2),
    store('d', 's1', 0, 1),
  ],
  pages: [
    page('a', 's1', 0, 0, 'exact'),
    page('a', 's1', 0, 1, 'exact'),
    page('a', 's2', 1, 0, 'exact'),
    page('b', 's1', 0, 0, null, 'failed'),
    page('c', 's2', 0, 0, 'other_model'),
    page('c', 's2', 0, 1, 'exact'),
    page('d', 's1', 0, 0, 'exact'),
  ],
};

it('computes the distribution with zeros, mean and median', () => {
  expect(distribution([2, 0, 1])).toEqual({ n: 3, counts: [1, 1, 1, 0, 0], mean: 1, median: 1 });
  expect(distribution([0, 0, 1, 3])).toMatchObject({ median: 0.5, mean: 1 });
  expect(distribution([])).toMatchObject({ n: 0, mean: null, median: null });
});

it('reports verified stores per complete product and exact predictions', () => {
  const report = summarise(records, null);
  expect(report.products.find((p) => p.productId === 'd')?.complete).toBe(false);
  expect(report.verified).toMatchObject({ n: 3, counts: [1, 1, 1, 0, 0], mean: 1, median: 1 });
  expect(report.exactPredictions).toBe(4);
  expect(report.exactOnTracked).toBe(4);
  expect(report.stores).toMatchObject({ recorded: 5, answered: 4 });
  expect(report.stores.stoppedBy).toEqual({
    'fingerprint_incomplete: refused_by_policy robots': 1,
  });
  expect(report.pages.byOutcome).toEqual({ failed: 1, read: 5 });
  expect(report.pages.judged).toEqual({ exact: 4, other_model: 1 });
  expect(report.labels).toBeNull();
  const text = formatReport(report, null);
  expect(text).toContain('correctly predicted exact identities: not filled');
  expect(text).toContain('incomplete: d');
});

it('writes a label sheet without the matcher rule and scores a filled one', () => {
  const sheet = labelSheet(records, 'dev');
  expect(sheet.rows).toHaveLength(5);
  expect(sheet.rows.every((r) => r.verdict === null && r.note === '')).toBe(true);
  expect(JSON.stringify(sheet)).not.toContain('secret-rule');
  expect(JSON.stringify(sheet)).not.toContain('"rules"');
  expect(sheet.rows[0]?.identity).toEqual({
    brand: 'Acme',
    model: 'a',
    mustHave: { colour: 'red' },
  });

  const filled = {
    ...sheet,
    rows: sheet.rows.map((r) => ({
      ...r,
      verdict:
        r.key === pageKey({ productId: 'a', host: 's1', storePosition: 0, position: 1 })
          ? 'wrong'
          : r.key.startsWith('c|')
            ? 'cannot_tell'
            : r.key.startsWith('d|')
              ? null
              : 'correct',
      note: 'checked',
    })),
  };
  const checked = validateLabels(JSON.parse(JSON.stringify(filled)), sheet);
  expect(checked.ok).toBe(true);
  if (!checked.ok) return;
  const report = summarise(records, checked.labels);
  // Complete products only: a has 3 exact pages (2 correct, 1 wrong), c has 1 (cannot tell).
  expect(report.labels).toEqual({
    correct: 2,
    wrong: 1,
    cannotTell: 1,
    unlabelled: 0,
    n: 3,
    precision: 2 / 3,
    storesConfirmed: 2,
  });
  expect(formatReport(report, null)).toContain('identity precision (tiers 1-2): 0.667 (n = 3');
});

it('refuses a labels file that does not fit the sheet', () => {
  const sheet = labelSheet(records, 'dev');
  const key = sheet.rows[0]?.key as string;
  const bad = validateLabels(
    {
      formatVersion: 2,
      side: 'held_out',
      rows: [
        { key, verdict: 'maybe', note: '' },
        { key, verdict: 'correct', note: 3 },
        { key: 'nope', verdict: 'correct', note: '' },
        'row',
      ],
    },
    sheet,
  );
  expect(bad.ok).toBe(false);
  if (bad.ok) return;
  expect(bad.errors).toEqual([
    'formatVersion must be 1',
    'side must be dev',
    'row 0: verdict must be correct, wrong, cannot_tell or null',
    `row 1: ${key} labelled twice`,
    'row 1: note must be a string',
    'row 2: unknown key nope',
    'row 3: not an object',
  ]);
  expect(validateLabels([], sheet)).toEqual({
    ok: false,
    errors: ['the labels file is not a JSON object'],
  });
});

// The frozen run of 2026-12-01: bmr.ca's GraphQL search answered 200 with GraphQL errors, which
// the product's search takes as `invalid_response`; no fetch failed, and the stop said "none".
it('names a failed search by its own result when no fetch failed', () => {
  const s = store('x', 'www.bmr.ca', 0, 0, 'answered');
  const failed = {
    ...s,
    search: {
      ...s.search,
      state: 'failed' as const,
      route: 'magento_graphql',
      result: 'invalid_response',
    },
  };
  expect(stopOf(failed)).toBe('searched: magento_graphql invalid_response');
  expect(stopOf(store('x', 'h', 0, 0, 'failed'))).toBe(
    'fingerprint_incomplete: refused_by_policy robots',
  );
  // A later product's step reuses the fingerprint an earlier one cached: no fetch of its own.
  const cached = store('x', 'h', 0, 0, 'failed');
  expect(
    stopOf({
      ...cached,
      fetches: [],
      fingerprint: {
        ...cached.fingerprint,
        probes: [
          { probe: 'home', outcome: 'ok' },
          { probe: 'platform', outcome: 'refused_by_policy', reason: 'robots' },
        ],
      },
    }),
  ).toBe('fingerprint_incomplete: refused_by_policy robots (cached fingerprint)');
});

it('counts requests by site and outcome', () => {
  expect(
    requestsBySite([
      { site: 'b.ca', status: 200 },
      { site: 'a.ca', status: 403 },
      { site: 'b.ca', status: 200 },
      { site: 'b.ca', error: 'LAB_REQUEST_CAP' },
    ]),
  ).toEqual({ 'a.ca': { 'HTTP 403': 1 }, 'b.ca': { 'HTTP 200': 2, LAB_REQUEST_CAP: 1 } });
});

it('refuses records of both sides at once', () => {
  expect(() =>
    summarise(
      { ...records, products: [...records.products, { ...product('e', []), side: 'held_out' }] },
      null,
    ),
  ).toThrow(/both sides/);
});
