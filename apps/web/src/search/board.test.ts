// The results board's view model (S§5.12 "Search results board"): what each row and label says,
// from the server's stored result and stream blocks only. Nothing here ranks, sums or converts.
import {
  type CoverageRecord,
  ONLY_PASTED_REASONS,
  type SearchListItem,
  type SearchRunResponse,
  STORE_READ_FAILURES,
} from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import {
  type BoardInput,
  buildBoard,
  coverageItems,
  errorText,
  freshText,
  recentItem,
  summaryText,
} from './board.ts';
import {
  cad,
  candidate,
  coverageRecord,
  intent,
  message,
  plan,
  pricedOps,
  reading,
  storeSource,
  usd,
  verdict,
} from './fixtures.ts';
import { applyMessage, EMPTY_LIVE, type LiveState, type SseMessage } from './live.ts';

const NOW = Date.parse('2026-12-16T10:05:00.000Z');
const time = (iso: string) => `[${iso.slice(0, 10)}]`;

const live = (blocks: readonly unknown[], end: 'completed' | 'cancelled' | null = 'completed') => {
  const messages: SseMessage[] = blocks.map((block, i) =>
    message(i + 1, 'block', { blockId: i + 1, block }),
  );
  if (end !== null) {
    messages.push(message(blocks.length + 1, 'end', { status: end, coverage: coverageRecord }));
  }
  return messages.reduce(applyMessage, EMPTY_LIVE);
};

const row = (
  listingId: number,
  amountMinor: number | null,
  over: Record<string, unknown> = {},
) => ({
  listingId,
  observationId: amountMinor === null ? null : listingId + 9000,
  storeId: listingId + 100,
  host: `s${listingId}.example.ca`,
  channel: 'retail',
  condition: 'new',
  trustTier: 'known',
  relation: 'exact',
  decidedBy: 'rules',
  group: 'exact',
  section: amountMinor === null ? 'unpriced' : 'ranked',
  apart: null,
  price: amountMinor === null ? null : cad(amountMinor),
  delivered: null,
  availability: amountMinor === null ? null : 'in',
  observedAt: amountMinor === null ? null : '2026-12-16T10:00:00.000Z',
  exclusions: [],
  outlier: null,
  problem: null,
  ...over,
});

interface ResultShape {
  headline?: unknown;
  noHeadline?: string | null;
  exact?: unknown[];
  substitute?: unknown[];
  used?: unknown[];
  apart?: unknown[];
  leftOut?: unknown;
}

const run = (
  r: ResultShape,
  over: Partial<SearchRunResponse> & { rulesOnly?: boolean; clarify?: unknown } = {},
): SearchRunResponse => {
  const { rulesOnly = false, clarify = null, ...rest } = over;
  return {
    id: 7,
    status: 'completed',
    input: 'Sony WH-1000XM5',
    market: { country: 'CA', currency: 'CAD', language: 'en' },
    intent: {
      ...intent,
      mustHave: [],
      substitutes: [],
      conditions: ['new'],
      fulfilment: ['delivery'],
    },
    coverage: coverageRecord,
    result: {
      kind: 'ranked',
      rulesOnly,
      clarify: clarify as never,
      result: {
        currency: 'CAD',
        market: 'CA',
        basis: 'item',
        headline: r.headline ?? null,
        noHeadline: r.noHeadline ?? (r.headline ? null : 'none_qualifies'),
        groups: { exact: r.exact ?? [], substitute: r.substitute ?? [], used: r.used ?? [] },
        apart: r.apart ?? [],
        ...(r.leftOut ? { leftOut: r.leftOut } : {}),
      },
    },
    createdAt: '2026-12-16T10:00:00.000Z',
    endedAt: '2026-12-16T10:00:30.000Z',
    cancelRequestedAt: null,
    refines: null,
    ...rest,
  } as SearchRunResponse;
};

/** An offer a model was asked about and could not tell about. */
const inDoubt = (listingId: number, amountMinor: number, over: Record<string, unknown> = {}) =>
  row(listingId, amountMinor, {
    ...{ relation: 'unknown', decidedBy: 'model', group: 'substitute', exclusions: ['relation'] },
    ...over,
  });
/** An offer apart for its price, compared with this many other stores. */
const cheap = (
  poolStores: number,
  over: Record<string, unknown> = {},
  outlier: Record<string, unknown> = {},
) =>
  row(5, 4_999, {
    ...{ group: null, section: null, apart: 'outlier', exclusions: ['outlier'] },
    outlier: {
      ...{ outlier: true, thresholdBp: poolStores < 3 ? 5000 : 6000, median: cad(14_375) },
      ...{ threshold: cad(7_188), poolStores, above: poolStores, agree: 0, weak: false },
      ...{ far: true, ...outlier },
    },
    ...over,
  });

const board = (input: Partial<BoardInput>) =>
  buildBoard({ live: EMPTY_LIVE, run: null, nowMs: NOW, time, ...input });

describe('the groups', () => {
  it('shows exact, substitute and used in the order the server ranked them', () => {
    const b = board({
      run: run({
        exact: [row(1, 39_999), row(2, 41_000)],
        substitute: [row(3, 29_999, { relation: 'variant', group: 'substitute' })],
        used: [row(4, 19_999, { condition: 'used_good', group: 'used' })],
      }),
    });
    expect(b.groups.map((g) => [g.key, g.title, g.rows.map((r) => r.listingId)])).toEqual([
      ['exact', 'Exact matches', [1, 2]],
      ['substitute', 'Substitutes', [3]],
      ['used', 'Used and marketplace', [4]],
    ]);
    // A cheaper substitute stays a substitute, and below no exact row: no ranking of the UI's own.
    expect(b.groups[1]?.rows[0]?.identity?.text).toBe(
      'A variant of what you asked for (title rules)',
    );
    expect(b.groups[2]?.rows[0]?.condition.text).toBe('Used, good');
  });

  // P2-C4: a page that says only "used", in the word its title has for it.
  it.each([
    ['used', undefined, 'Used'],
    ['used', 'open_box', 'Open box'],
    ['used', 'used', 'Used'],
    ['used_good', 'open_box', 'Used, good'],
    ['new', 'open_box', 'New'],
    ['unknown', 'open_box', 'Not stated by the store'],
  ])('a page that states %s with a title of %s reads "%s"', (condition, titleCondition, text) => {
    const its = row(4, 19_999, { condition, titleCondition, group: 'used' });
    const b = board({ run: run({ used: [its] }) });
    expect(b.groups[0]?.rows[0]?.condition).toEqual({ text, code: null });
  });

  it('leaves an empty group out and says when nothing was found', () => {
    const b = board({ run: run({ exact: [row(1, 39_999)] }) });
    expect(b.groups.map((g) => g.key)).toEqual(['exact']);
    expect(board({ run: run({ noHeadline: 'no_listings' }) }).groups).toEqual([]);
  });

  it('shows a row the stream described with its title as text, its link and its read path', () => {
    const b = board({
      live: live([candidate(1, 's1.example.ca', 39_999)]),
      run: run({ exact: [row(1, 39_999)] }),
    });
    const r = b.groups[0]?.rows[0];
    expect(r?.title).toBe('Sony WH-1000XM5 <b>Black</b> #1');
    expect(r?.url).toBe('https://s1.example.ca/p/1');
    expect(r?.readPath?.text).toBe("the page's structured data (JSON-LD)");
    expect(r?.tax).toBe('before tax');
    expect(r?.price).toBe('CA$399.99');
    expect(r?.trustTier).toBe('known');
    expect(r?.host).toBe('s1.example.ca');
  });

  it('shows a row the stream did not describe by its store, with no link and no read path', () => {
    const r = board({ run: run({ exact: [row(1, 39_999)] }) }).groups[0]?.rows[0];
    expect(r?.title).toBeNull();
    expect(r?.url).toBeNull();
    expect(r?.readPath).toBeNull();
    expect(r?.tax).toBeNull();
  });

  it('shows the delivered total only where the server gave one', () => {
    const b = board({
      run: run({ exact: [row(1, 39_999, { delivered: cad(41_499) }), row(2, 40_000)] }),
    });
    expect(b.groups[0]?.rows.map((r) => r.delivered)).toEqual(['CA$414.99', null]);
  });
});

describe('the headline', () => {
  it('names the price, the store and the stores that qualified', () => {
    const b = board({
      live: live([candidate(1, 's1.example.ca', 39_999)]),
      run: run({
        headline: {
          listingId: 1,
          observationId: 9001,
          basis: 'item',
          price: cad(39_999),
          delivered: null,
          group: 'exact',
          availability: 'in',
          qualifiedStores: 3,
          condition: 'new',
        },
        exact: [row(1, 39_999)],
      }),
    });
    expect(b.headline?.price).toBe('CA$399.99');
    expect(b.headline?.host).toBe('s1.example.ca');
    expect(b.headline?.title).toBe('Sony WH-1000XM5 <b>Black</b> #1');
    expect(b.headline?.lead).toBe(
      'Lowest verified price among the offers checked (3 stores qualified)',
    );
    expect(b.headline?.notes).toEqual(['exact match by title rules; no model confirmed it']);
    expect(b.noHeadline).toBeNull();
  });

  // P2-J2: with no answer the rules' `exact` stands, and the price that leads must say so too.
  it.each([
    ['rules', ['exact match by title rules; no model confirmed it']],
    ['model', []],
    ['identifier', []],
    ['person', []],
  ])('says that no model confirmed it only where title rules alone did: %s', (decidedBy, notes) => {
    const headline = {
      listingId: 1,
      basis: 'item',
      price: cad(39_999),
      delivered: null,
      availability: 'in',
      qualifiedStores: 2,
      condition: 'new',
    };
    // Another row's label says nothing of the headline's own.
    const other = row(2, 41_000, { decidedBy: decidedBy === 'rules' ? 'model' : 'rules' });
    const b = board({ run: run({ headline, exact: [row(1, 39_999, { decidedBy }), other] }) });
    expect(b.headline?.notes).toEqual(notes);
  });

  it('says when its condition is not stated and its stock not known', () => {
    const b = board({
      run: run({
        headline: {
          listingId: 1,
          observationId: 9001,
          basis: 'item',
          price: cad(39_999),
          delivered: null,
          group: 'exact',
          availability: 'unknown',
          qualifiedStores: 1,
          condition: 'unknown',
        },
        exact: [row(1, 39_999, { condition: 'unknown', availability: 'unknown' })],
      }),
    });
    expect(b.headline?.lead).toBe(
      'Lowest verified price among the offers checked (1 store qualified)',
    );
    expect(b.headline?.notes).toEqual([
      'condition not stated',
      'stock not known',
      'exact match by title rules; no model confirmed it',
    ]);
  });

  it('says why there is none, an unknown reason as the generic sentence with its code', () => {
    expect(board({ run: run({ noHeadline: 'none_qualifies' }) }).noHeadline?.text).toMatch(
      /^None of the offers found qualifies/,
    );
    expect(board({ run: run({ noHeadline: 'no_listings' }) }).noHeadline?.text).toBe(
      'No offer was found to compare.',
    );
    const odd = board({ run: run({ noHeadline: 'gremlins' }) }).noHeadline;
    expect(odd).toEqual({ text: 'There is no lowest price to show.', code: 'gremlins' });
  });
});

// Every state of the sentence that stands where no price leads, in the words a person reads.
describe('why there is no lowest price', () => {
  const NONE =
    'None of the offers found qualifies as the lowest verified price: that needs an exact match in a condition you asked for, with a verified price in your currency, not out of stock, at a store neither blocked nor marked caution, within your budget.';
  const said = (r: ResultShape) => board({ run: run(r) }).noHeadline;

  it('no offer at all', () => {
    const none = { text: 'No offer was found to compare.', code: null };
    expect(said({ noHeadline: 'no_listings' })).toEqual(none);
  });

  it('offers, and each misses a condition', () => {
    expect(said({ substitute: [inDoubt(1, 14_375)] })).toEqual({ text: NONE, code: null });
  });

  it('one offer has every condition and is apart for its price', () => {
    expect(said({ substitute: [inDoubt(1, 14_375)], apart: [cheap(1)] })).toEqual({
      text: `${NONE} One offer has all of that, but its price is far under what is asked elsewhere, so it is shown apart and not taken for the lowest.`,
      code: null,
    });
  });

  it('several are', () => {
    const apart = [cheap(1), { ...cheap(1), listingId: 6, storeId: 106 }];
    expect(said({ substitute: [inDoubt(1, 14_375)], apart })).toEqual({
      text: `${NONE} 2 offers have all of that, but their prices are far under what is asked elsewhere, so they are shown apart and not taken for the lowest.`,
      code: null,
    });
  });

  it.each([
    ['a store marked caution', ['outlier', 'caution_store']],
    ['a match not confirmed', ['relation', 'outlier']],
    ['another reason alone', ['caution_store']],
    ['no reason', []],
    ['reasons that were not stored', undefined],
  ])('an offer that also misses a condition is not named: %s', (_, exclusions) => {
    expect(said({ apart: [cheap(1, { exclusions })] })?.text).toBe(NONE);
  });

  it('another reason is not added to', () => {
    const apart = [cheap(1)];
    expect(said({ noHeadline: 'gremlins', apart })).toEqual({
      text: 'There is no lowest price to show.',
      code: 'gremlins',
    });
  });
});

// Every state of the note under a price that is apart, in the words a person reads.
describe('what a price apart was compared with', () => {
  const ONE = 'Under 50% of the price at 1 other store (CA$143.75).';
  const THREE = 'Under 60% of the median of the prices at 3 other stores (median CA$143.75).';
  const THAT = 'A model was asked about that offer and could not tell whether it is the product.';
  const SOME =
    'A model was asked about some of those offers and could not tell whether they are the product.';
  const ALL =
    'A model was asked about those offers and could not tell whether they are the product.';
  const exact = (id: number, over = {}) => row(id, 14_375, over);
  const doubt = (id: number, over = {}) => inDoubt(id, 14_375, over);
  type Rows = ReturnType<typeof row>[];
  const note = (own: ReturnType<typeof cheap>, exacts: Rows, doubts: Rows) =>
    board({ run: run({ exact: exacts, substitute: doubts, apart: [own] }) }).apart[0]?.outlier;

  it.each<[string, number, Rows, Rows, string]>([
    ['one store', 1, [exact(1)], [], ONE],
    ['one store, in doubt', 1, [], [doubt(1)], `${ONE} ${THAT}`],
    ['several stores', 3, [exact(1), exact(2), exact(3)], [], THREE],
    ['several, some in doubt', 3, [exact(1)], [doubt(2), doubt(3)], `${THREE} ${SOME}`],
    ['several, one in doubt', 3, [exact(1), exact(2)], [doubt(3)], `${THREE} ${SOME}`],
    ['several, all in doubt', 3, [], [doubt(1), doubt(2), doubt(3)], `${THREE} ${ALL}`],
    // The server counted no doubt: a row in doubt elsewhere on the board is not told of here.
    ['a doubt that was not counted', 1, [exact(1)], [doubt(2)], ONE],
    [
      'two offers of one store are one store',
      3,
      [exact(1), exact(2), exact(3, { storeId: 102 })],
      [doubt(4)],
      `${THREE} ${SOME}`,
    ],
  ])('%s', (_, stores, exacts, doubts, words) => {
    expect(note(cheap(stores), exacts, doubts)).toBe(words);
  });

  it.each<[string, Record<string, unknown>]>([
    ['its own store', { storeId: 105 }],
    ['a blocked store', { trustTier: 'blocked' }],
    ['another currency', { price: usd(14_375) }],
    ['no price', { price: null }],
    ['out of stock, while others are not', { availability: 'out' }],
    ['another condition', { condition: 'refurbished' }],
    ['a page that says only used', { condition: 'used' }],
    ['another variant', { relation: 'variant' }],
  ])('an offer that was not compared does not hide the doubt: %s', (_, over) => {
    expect(note(cheap(1), [exact(1, over)], [doubt(2)])).toBe(`${ONE} ${THAT}`);
  });

  it.each<[string, Record<string, unknown>, boolean, Record<string, unknown>]>([
    ['a condition not stated is new', {}, false, { condition: 'unknown' }],
    ['only offers out of stock were there', {}, true, { availability: 'out' }],
    ['out of stock itself, compared with all', { availability: 'out' }, false, {}],
    ['out of stock both', { availability: 'out' }, false, { availability: 'out' }],
    ['the title names another condition', { titleCondition: 'refurbished' }, false, {}],
    [
      'its page names the condition, whatever its title does',
      { titleCondition: 'refurbished' },
      false,
      { condition: 'refurbished', titleCondition: 'used' },
    ],
    [
      'its page says only used, and its title what the other is',
      { titleCondition: 'open_box' },
      false,
      { condition: 'used', titleCondition: 'open_box' },
    ],
    ['both pages say only used', { condition: 'used' }, false, { condition: 'used' }],
    [
      'both titles name one the pages do not',
      { titleCondition: 'refurbished', condition: 'unknown' },
      false,
      { condition: 'refurbished' },
    ],
  ])('an offer that was compared is no doubt: %s', (_, own, weak, over) => {
    expect(note(cheap(1, own, { weak }), [exact(1, over)], [doubt(2)])).toBe(ONE);
  });

  it('a row that is no outlier has no note', () => {
    const own = cheap(1, {}, { outlier: false });
    expect(note(own, [exact(1)], [])).toBeNull();
    expect(note(cheap(1, { outlier: null }), [exact(1)], [])).toBeNull();
  });

  it('a row in a group has its note too', () => {
    const own = cheap(1, { group: 'substitute', apart: null, relation: 'unknown' });
    const b = board({ run: run({ exact: [exact(1)], substitute: [own] }) });
    expect(b.groups[1]?.rows[0]?.outlier).toBe(ONE);
  });
});

describe('rows shown apart', () => {
  it('sets an outlier apart with its reason and the median the server computed', () => {
    const outlier = row(5, 9_999, {
      group: null,
      section: null,
      apart: 'outlier',
      outlier: {
        outlier: true,
        thresholdBp: 6000,
        median: cad(39_999),
        threshold: cad(24_000),
        poolStores: 4,
        above: 4,
        agree: 0,
        weak: false,
        far: false,
      },
    });
    const others = [1, 2, 3, 4].map((id) => row(id, 39_999));
    const b = board({ run: run({ exact: others, apart: [outlier] }) });
    expect(b.groups[0]?.rows.map((r) => r.listingId)).toEqual([1, 2, 3, 4]);
    expect(b.apart.map((r) => r.listingId)).toEqual([5]);
    expect(b.apart[0]?.apart?.text).toBe(
      'Shown apart: the price is far under what is asked elsewhere; check it before you trust it.',
    );
    expect(b.apart[0]?.outlier).toBe(
      'Under 60% of the median of the prices at 4 other stores (median CA$399.99).',
    );
  });

  it('shows a listing in another currency apart, in its own currency, never compared', () => {
    const other = row(6, 29_999, {
      group: null,
      section: null,
      apart: 'other_currency',
      price: usd(29_999),
    });
    const b = board({ run: run({ exact: [row(1, 39_999)], apart: [other] }) });
    expect(b.groups.flatMap((g) => g.rows.map((r) => r.listingId))).toEqual([1]);
    expect(b.apart[0]?.price).toBe('US$299.99');
    expect(b.apart[0]?.apart?.text).toBe(
      'Shown apart: priced in USD, which is never compared with prices in CAD.',
    );
  });

  it('words every apart reason, an unknown one with its code', () => {
    const apart = [
      'invalid_listing',
      'blocked_store',
      'not_the_product',
      'over_budget',
      'condition_not_asked',
      'mystery',
    ].map((reason, i) => row(10 + i, 100, { group: null, section: null, apart: reason }));
    const words = board({ run: run({ apart }) }).apart.map((r) => r.apart);
    expect(
      words.slice(0, 5).every((w) => w?.code === null && w.text.startsWith('Shown apart')),
    ).toBe(true);
    expect(words[5]).toEqual({ text: 'Shown apart from the results.', code: 'mystery' });
  });
});

describe('unknowns are values', () => {
  it('says unknown stock, an unpriced row, unknown and unnamed conditions', () => {
    const b = board({
      run: run({
        exact: [
          row(1, 39_999, { availability: 'unknown', condition: 'unknown' }),
          row(2, 39_999, { availability: 'out', section: 'out_of_stock' }),
          row(3, null, { condition: 'mint' }),
        ],
      }),
    });
    const [a, o, u] = b.groups[0]?.rows ?? [];
    expect(a?.stock?.text).toBe('Not known');
    expect(a?.condition.text).toBe('Not stated by the store');
    expect(o?.section?.text).toBe('Out of stock');
    expect(u?.price).toBeNull();
    expect(u?.section?.text).toBe('No verified price');
    expect(u?.stock).toBeNull();
    expect(u?.condition).toEqual({ text: 'Not known', code: 'mint' });
  });

  // P2-J2: by the row, not by the search: a model can have judged one row and not the next.
  it.each([true, false])(
    'says of each row who decided it, whatever the search as a whole (rules only: %s)',
    (rulesOnly) => {
      const said = (relation: string, decidedBy: string | null) =>
        board({ run: run({ exact: [row(1, 39_999, { relation, decidedBy })] }, { rulesOnly }) })
          .groups[0]?.rows[0]?.identity;
      const words = (text: string) => ({ text, code: null });
      expect(said('unknown', 'model')).toEqual(
        words('Unconfirmed: a model was asked and could not tell whether this is the product'),
      );
      const noModel = words(
        'Unconfirmed: the rules could not tell whether this is the product, and no model judged it',
      );
      expect(said('unknown', 'rules')).toEqual(noModel);
      expect(said('unknown', null)).toEqual(noModel);
      expect(said('exact', 'rules')).toEqual(
        words('Exact match by title rules; no model confirmed it'),
      );
      expect(said('exact', 'model')).toEqual(words('Exact match (judged by the model)'));
      expect(said('exact', 'identifier')).toEqual(words('Exact match (barcode or part number)'));
      expect(said('exact', 'person')).toEqual(words('Exact match (confirmed by you)'));
      expect(said('variant', 'rules')).toEqual(
        words('A variant of what you asked for (title rules)'),
      );
      expect(said('bundle', 'model')).toEqual(
        words('A bundle with more than the product (judged by the model)'),
      );
    },
  );

  // Before P2-J2 no search sent a title-rules `exact` to the judge, though a model judged other rows.
  it('reads true for a search stored before the judge confirmed anything', () => {
    const headline = {
      ...{ listingId: 1, basis: 'item', price: cad(39_999), delivered: null },
      ...{ availability: 'in', qualifiedStores: 1, condition: 'new' },
    };
    const b = board({
      run: run(
        {
          headline,
          exact: [row(1, 39_999), row(2, 41_000, { decidedBy: 'model' })],
          substitute: [
            row(3, 38_000, { relation: 'unknown', decidedBy: 'model', group: 'substitute' }),
            row(4, 38_500, { relation: 'unknown', group: 'substitute' }),
          ],
        },
        { rulesOnly: false },
      ),
    });
    expect(b.headline?.notes).toEqual(['exact match by title rules; no model confirmed it']);
    expect(b.groups.flatMap((g) => g.rows.map((r) => r.identity?.text))).toEqual([
      'Exact match by title rules; no model confirmed it',
      'Exact match (judged by the model)',
      'Unconfirmed: a model was asked and could not tell whether this is the product',
      'Unconfirmed: the rules could not tell whether this is the product, and no model judged it',
    ]);
  });

  it('and says the same of a row the stream described, before the result is stored', () => {
    const found = (relation: string, decidedBy: string) =>
      board({
        live: live(
          [candidate(1, 's1.example.ca', 39_999), { ...verdict(1, null), relation, decidedBy }],
          null,
        ),
      }).found[0]?.identity?.text;
    expect(found('exact', 'rules')).toBe('Exact match by title rules; no model confirmed it');
    expect(found('unknown', 'model')).toBe(
      'Unconfirmed: a model was asked and could not tell whether this is the product',
    );
    expect(found('unknown', 'rules')).toBe('Not confirmed yet');
  });
});

describe('the deal verdict', () => {
  it('says "cheapest of N" only where the server gave it, with its N and X', () => {
    const b = board({
      live: live([
        verdict(1, 'exact', { label: 'cheapest_of_n', storeCount: 6, underMedianBp: 1250 }),
        verdict(2, 'exact'),
        verdict(3, 'exact', { label: 'good_price' }),
      ]),
      run: run({ exact: [row(1, 39_999), row(2, 40_000), row(3, 41_000)] }),
    });
    expect(b.groups[0]?.rows.map((r) => r.deal)).toEqual([
      'Cheapest of 6 stores, 12.5% under the median',
      null,
      'Good price',
    ]);
  });

  it('shows the 90-day share as the server computed it', () => {
    const v = { ...verdict(1, 'exact'), shareAtOrBelow90dBp: 2500 };
    const b = board({ live: live([v]), run: run({ exact: [row(1, 39_999)] }) });
    expect(b.groups[0]?.rows[0]?.share90).toBe(
      '25% of the last 90 days were at or below this price',
    );
  });
});

describe('freshness', () => {
  it('says how old the read is against the clock it is given', () => {
    const at = (ms: number) => new Date(NOW - ms).toISOString();
    expect(freshText(at(30_000), NOW, time)).toBe('read just now');
    expect(freshText(at(60_000), NOW, time)).toBe('read 1 minute ago');
    expect(freshText(at(5 * 60_000), NOW, time)).toBe('read 5 minutes ago');
    expect(freshText(at(3 * 3_600_000), NOW, time)).toBe('read 3 hours ago');
    expect(freshText(at(2 * 86_400_000), NOW, time)).toBe('read on [2026-12-14]');
    expect(freshText(at(-30_000), NOW, time)).toBe('read just now');
    expect(freshText(at(-120_000), NOW, time)).toBe('read time not known');
    expect(freshText('not a time', NOW, time)).toBe('read time not known');
  });

  it('is on every priced row', () => {
    const r = board({ run: run({ exact: [row(1, 39_999)] }) }).groups[0]?.rows[0];
    expect(r?.freshness).toBe('read 5 minutes ago');
  });
});

describe('while the search runs', () => {
  it('lists what it found in the order it arrived, not ranked, with the reads', () => {
    const b = board({
      live: live(
        [
          plan,
          reading('a.example.ca'),
          candidate(2, 'b.example.ca', 50_000),
          candidate(1, 'a.example.ca', 40_000),
        ],
        null,
      ),
      run: { ...run({}), status: 'running', result: null },
    });
    expect(b.phase).toBe('running');
    expect(b.groups).toEqual([]);
    expect(b.found.map((r) => r.listingId)).toEqual([2, 1]);
    expect(b.found[0]?.price).toBe('CA$500.00');
    expect(b.progress).toBe('Searching: 1 page being read, 0 done so far.');
    expect(b.queries).toEqual(['Sony WH-1000XM5', 'Sony WH-1000XM5 Canada']);
    expect(b.reads[0]).toEqual({
      key: '2',
      host: 'a.example.ca',
      state: { text: 'reading…', code: null },
      price: null,
    });
  });

  it('says how it ended', () => {
    expect(board({ live: live([], 'cancelled') }).progress).toBe(
      'Search cancelled: what it found before it stopped is below.',
    );
    expect(board({ live: live([]) }).phase).toBe('ended');
    expect(board({}).phase).toBe('starting');
  });

  it('says of a live view it could not read no more than that (P2-W4)', () => {
    const at = live([plan, reading('a.example.ca')], null);
    const broken: LiveState = { ...at, broken: 'malformed' };
    const b = board({ live: broken });
    expect(b.notes).toEqual([
      'This page could not read all of this search’s live view, so some of what was streamed is missing here.',
    ]);
    // Neither a count nor a state of when it stopped is told as of now.
    expect(b.progress).toBe('The search is running, but this page does not follow it live.');
    expect(b.reads.map((r) => r.state.text)).toEqual([
      'not known: this page did not follow it to its end',
    ]);
    expect(board({ live: at }).reads.map((r) => r.state.text)).toEqual(['reading…']);
  });

  it('shows no page as being read once the search has ended (P2-W4e)', () => {
    const states = (b: ReturnType<typeof board>) => b.reads.map((r) => r.state);
    const log = [
      message(1, 'block', { blockId: 1, block: reading('a.example.ca') }),
      message(2, 'block', { blockId: 2, block: reading('b.example.ca') }),
      message(3, 'patch', { blockId: 2, ops: pricedOps(4, 9033, 39_999) }),
    ];
    const at = log.reduce(applyMessage, EMPTY_LIVE);
    const failed = {
      ...{ ...run({}), status: 'failed', coverage: { sources: [] } },
      result: { kind: 'failed', code: 'interrupted' },
    } as unknown as SearchRunResponse;
    // The server died while it read: the log has the end that the next start wrote, and no more.
    const end = message(4, 'end', { status: 'failed', coverage: { sources: [] } });
    const ended = applyMessage(at, end);
    const unfinished = { text: 'not finished: the search stopped first', code: null };
    const priced = { text: 'price read', code: null };
    expect(states(board({ live: ended, run: failed }))).toEqual([unfinished, priced]);
    expect(states(board({ live: ended }))).toEqual([unfinished, priced]);
    // The end came whole, whatever came after it.
    const after = applyMessage(ended, message(5, 'block', { blockId: 3, block: plan }));
    expect(after.broken).toBe('after_end');
    expect(states(board({ live: after }))).toEqual([unfinished, priced]);
    // Ended by the stored run, and its log not here to its end: how this read ended is not known.
    const unfollowed = { text: 'not known: this page did not follow it to its end', code: null };
    expect(states(board({ live: at, run: failed }))).toEqual([unfollowed, priced]);
    // While the page still takes its log in, that is on its way.
    const loading = { text: 'loading…', code: null };
    expect(states(board({ live: at, run: failed, following: true }))).toEqual([loading, priced]);
    for (const following of [true, false]) {
      const going = { live: at, run: { ...failed, status: 'running' as const }, following };
      expect(states(board(going))).toEqual([{ text: 'reading…', code: null }, priced]);
    }
  });

  // Its last events could not be written, and its end was, alone: the read may well have ended.
  it.each(['completed', 'cancelled'] as const)(
    'does not say of a page of a %s search that it was not finished (P2-W4e)',
    (status) => {
      const text = (input: Partial<BoardInput>) => board(input).reads.map((r) => r.state.text);
      const ranked = { ...run({ exact: [row(1, 40_000)] }), status };
      const ended = live([reading('a.example.ca')], status);
      const unrecorded = ['not known: how it ended was not recorded'];
      expect(text({ live: ended, run: ranked })).toEqual(unrecorded);
      expect(text({ live: ended })).toEqual(unrecorded);
      expect(text({ live: ended, following: true })).toEqual(unrecorded);
      const open = live([reading('a.example.ca')], null);
      expect(text({ live: open, run: ranked, following: true })).toEqual(['loading…']);
      expect(text({ live: open, run: ranked })).toEqual([
        'not known: this page did not follow it to its end',
      ]);
    },
  );
});

describe('the coverage strip', () => {
  it('counts checked, walled, no price, unverified and timed out from the record', () => {
    expect(coverageItems(coverageRecord)).toEqual([
      'Stores checked: 4 of 5',
      'Walled: 1',
      'No verified price: 3 stores',
      'Found without a verified price: 2',
      'Timed out: 2',
      'Search engine "web-search" did not answer in time',
    ]);
  });

  it('says so when the record leaves sources out, since each count can then be too low', () => {
    const line = (sourcesLeftOut: number) =>
      coverageItems({ ...coverageRecord, sourcesLeftOut })[5];
    expect(line(1)).toBe(
      'An error in this app left 1 source out of these counts, so they can be too low',
    );
    expect(line(12)).toBe(
      'An error in this app left 12 sources out of these counts, so they can be too low',
    );
  });

  // P2-W3b: a shop a cancel cut was counted as checked and as timed out.
  describe('of a cancelled search', () => {
    const cut = { completed: false, verified: 0 };
    const engine = {
      kind: 'web_search',
      engine: 'web-search',
      host: undefined,
      storeId: undefined,
    };
    const items = (stop: object) =>
      coverageItems({
        sources: [
          storeSource('www.bestbuy.ca'),
          storeSource('shop.example.ca', { ...cut, walled: true }),
          storeSource('slow.example.ca', { ...cut, ...stop }),
          storeSource('slower.example.ca', { ...cut, ...stop }),
          storeSource('cap.example.ca', { ...cut, attempted: false }),
          storeSource('x', { ...engine, ...cut, ...stop }),
          storeSource('x', { ...engine, kind: 'catalog', engine: undefined, ...cut, ...stop }),
          storeSource('x', {
            ...engine,
            kind: 'marketplace',
            engine: undefined,
            adapterId: 'kijiji',
            ...cut,
            ...stop,
          }),
        ],
      } as unknown as CoverageRecord);

    it('counts what was checked and what was stopped, which add up to what was asked', () => {
      expect(items({ stopped: true })).toEqual([
        'Stores checked: 2 of 5',
        'Stores stopped by the cancel before they were done: 2',
        'Walled: 1',
        'No verified price: 1 store',
        'Found without a verified price: 0',
        'Timed out: 0',
        'Search engine "web-search" was stopped by the cancel',
        'The Shopify catalog was stopped by the cancel',
        'Marketplace "kijiji" was stopped by the cancel',
      ]);
    });

    it('a record stored before the two were told apart is shown as it was, without an error', () => {
      expect(items({ timedOut: true })).toEqual([
        'Stores checked: 4 of 5',
        'Walled: 1',
        'No verified price: 3 stores',
        'Found without a verified price: 0',
        'Timed out: 5',
        'Search engine "web-search" did not answer in time',
        'The Shopify catalog did not answer in time',
        'Marketplace "kijiji" did not answer in time',
      ]);
    });
  });

  // A cancelled search said "stopped by the cancel" here and "the time limit or a cancel" of its pages.
  describe('and the list of pages say by what a search was cut (P2-W5)', () => {
    const ONE_OF_TWO = 'cut off by the time limit or a cancel';
    const CANCEL = 'stopped by the cancel';
    const LIMIT = 'cut off by the time limit';
    const asked = { completed: false, verified: 0 };
    const source = (over: object) => storeSource('slow.example.ca', { ...asked, ...over });
    /** What is said of the page cut and of the judge's step, which was cut with it. */
    const said = (status: string, sources: unknown[], from: 'stream' | 'stored') => {
      const coverage = { sources, modelSteps: [{ step: 'judge', ended: 'cut' }] };
      const block = { ...reading('slow.example.ca'), state: 'cut' };
      const first = message(1, 'block', { blockId: 1, block });
      const log = from === 'stream' ? [first, message(2, 'end', { status, coverage })] : [first];
      const stored = { ...run({}), status, coverage } as unknown as SearchRunResponse;
      const b = board({
        live: log.reduce(applyMessage, EMPTY_LIVE),
        run: from === 'stored' ? stored : null,
      });
      return [b.reads[0]?.state, b.coverage?.at(-1)];
    };
    it.each([
      ['a cancel', 'cancelled', [source({ stopped: true })], CANCEL],
      ['its time limit', 'completed', [source({ timedOut: true })], LIMIT],
      // From before P2-W3b, or cancelled just after its time had run out: the record is the same.
      ['a cancel, by an older record', 'cancelled', [source({ timedOut: true })], ONE_OF_TWO],
      ['its crash', 'failed', [source({ timedOut: true })], ONE_OF_TWO],
      ['a cancel, then crashed', 'failed', [source({ stopped: true })], CANCEL],
    ])('%s', (_what, status, sources, words) => {
      for (const from of ['stream', 'stored'] as const) {
        expect(said(status, sources, from), from).toEqual([
          { text: words, code: null },
          `AI model, judging which offers match: ${words}`,
        ]);
      }
    });
    it('and not before the search has ended', () => {
      const cut = live([{ ...reading('slow.example.ca'), state: 'cut' }], null);
      expect(board({ live: cut }).reads[0]?.state.text).toBe(ONE_OF_TWO);
    });
  });

  it('comes from the end event, else the stored run', () => {
    expect(board({ live: live([]) }).coverage).toHaveLength(6);
    expect(board({ run: run({}) }).coverage).toHaveLength(6);
    expect(board({}).coverage).toBeNull();
  });
});

describe('the summary', () => {
  it('joins the segments, values filled by code', () => {
    const segments = [
      { kind: 'text', text: 'The lowest verified price is ' },
      { kind: 'money', observationId: 9081, amount: cad(39_999) },
      { kind: 'text', text: ' at ' },
      { kind: 'store', host: 'www.bestbuy.ca' },
      { kind: 'text', text: ', the cheapest of ' },
      { kind: 'count', n: 6 },
      { kind: 'text', text: ' stores <i>checked</i>.' },
    ] as const;
    expect(summaryText(segments)).toBe(
      'The lowest verified price is CA$399.99 at www.bestbuy.ca, the cheapest of 6 stores <i>checked</i>.',
    );
    const b = board({ live: live([{ type: 'summary', segments }]) });
    expect(b.summary).toBe(summaryText(segments));
  });
});

describe('the clarifying chip', () => {
  const chip = {
    attribute: 'Storage',
    attributeKey: 'storage',
    options: [
      { value: '128 GB', offers: 3, stores: 2, median: cad(79_999) },
      { value: '256 GB', offers: 2, stores: 2, median: cad(99_999) },
    ],
    spreadBp: 2500,
    default: 'show_all_grouped',
  };

  it('offers each option with its offers, stores and median, from the stream', () => {
    const b = board({ live: live([{ type: 'clarify', ...chip }]) });
    expect(b.chip?.attribute).toBe('Storage');
    expect(b.chip?.spread).toBe('Their medians differ by 25%.');
    expect(b.chip?.options).toEqual([
      { value: '128 GB', text: '3 offers at 2 stores, median CA$799.99' },
      { value: '256 GB', text: '2 offers at 2 stores, median CA$999.99' },
    ]);
  });

  it('comes from the stored decision when the stream has none, and not when it asked nothing', () => {
    expect(board({ run: run({}, { clarify: { ask: true, ...chip } }) }).chip?.attribute).toBe(
      'Storage',
    );
    expect(
      board({ run: run({}, { clarify: { ask: false, reason: 'no_open_split' } }) }).chip,
    ).toBeNull();
  });
});

describe('codes in words', () => {
  it('words each refusal, an unknown one as the generic sentence with its code', () => {
    for (const code of [
      'invalid',
      'invalid_input',
      'not_found',
      'not_offered',
      'market_not_set',
      'market_changed',
      'too_many_streams',
      'busy',
      'storage_failed',
      'network',
    ]) {
      expect(errorText(code).code).toBeNull();
    }
    expect(errorText('teapot')).toEqual({
      text: 'The server refused the request.',
      code: 'teapot',
    });
  });

  it('words a failed run and an unknown status', () => {
    const failed = board({
      run: {
        ...run({}),
        status: 'failed',
        result: { kind: 'failed', code: 'crashed', message: 'x' },
      },
    });
    expect(failed.failure?.text).toBe('The search stopped on an internal error.');
    expect(board({ run: { ...run({}), status: 'paused' as never } }).status).toEqual({
      text: 'state not known',
      code: 'paused',
    });
  });

  it('notes listings the result could not place', () => {
    const b = board({ run: run({ leftOut: { count: 2, reason: 'no_usable_listing_id' } }) });
    expect(b.notes).toContain('2 listings could not be placed in the result.');
  });
});

describe('P2-F7-f1: why a read failed', () => {
  const failed = (failure: string) => ({ ...reading('a.example.ca'), state: 'failed', failure });
  const stateOf = (block: object) => board({ live: live([block], null) }).reads[0]?.state;

  it.each([
    ['timed_out', 'failed: the store’s answer did not arrive in time'],
    [
      'network_error',
      'failed: the store could not be reached, or the connection broke before its whole answer arrived',
    ],
    ['not_found', 'failed: the store says there is no such page'],
    ['server_error', 'failed: the store answered with an error of its own'],
    ['http_error', 'failed: the store answered, but not with the page'],
    ['rate_limited', 'failed: the store said it was getting too many requests'],
    ['login_required', 'failed: the store asks for a login first'],
    ['payment_required', 'failed: the store asks for a payment first'],
    ['empty', 'failed: there was nothing to read in the store’s answer'],
    ['currency_not_given', 'failed: the store gave no price in the currency it was asked for'],
    [
      'refused_by_policy',
      'failed: stopped by a safety rule or a request limit of this app, or by the store’s robots.txt',
    ],
    ['reader_error', 'failed: this app met an error of its own while reading'],
    ['too_much_work', 'failed: the page is too large or too complex for this app to read'],
  ])('%s has a sentence of its own', (failure, text) => {
    expect(stateOf(failed(failure))).toEqual({ text, code: null });
  });

  it('gives every reason a different one', () => {
    const texts = STORE_READ_FAILURES.map((failure) => stateOf(failed(failure))?.text);
    expect(new Set(texts).size).toBe(STORE_READ_FAILURES.length);
  });

  it('leaves the other states as they were', () => {
    const walled = { ...reading('a.example.ca'), state: 'walled', wallVendor: 'akamai' };
    expect(stateOf(walled)).toEqual({ text: 'stopped by a bot check (akamai)', code: null });
    expect(stateOf({ ...reading('a.example.ca'), state: 'no_price' })?.text).toBe(
      'no price on the page',
    );
  });
});

// P2-F7-f2 L1: beside "The page you pasted could not be read", "Store pages read (1)" was false. And
// beside "found no price it could use for the page you pasted", so was "(0 of 1 tried)" (P2-F7-f3): how
// a read ended does not tell whether the page was read, so no count of pages read is given.
describe('how many pages were tried', () => {
  const at = (state: string, extra: object = {}) => ({
    ...reading('a.example.ca'),
    state,
    ...extra,
  });
  const priced = at('priced', { observationId: 9, price: cad(1_000) });
  const failed = at('failed', { failure: 'not_found' });
  const heads = (...blocks: object[]) => {
    const { readsTitle, progress } = board({ live: live(blocks, null) });
    return [readsTitle, progress];
  };

  it('counts every one, whatever came of it', () => {
    expect(heads(priced, at('no_price'))).toEqual([
      'Store pages tried (2)',
      'Searching: 0 pages being read, 2 done so far.',
    ]);
    expect(heads(priced, at('no_price'), failed)).toEqual([
      'Store pages tried (3)',
      'Searching: 0 pages being read, 3 done so far.',
    ]);
  });

  it.each([
    ['failed', failed],
    ['refused', at('failed', { failure: 'refused_by_policy' })],
    ['walled', at('walled')],
    ['cut', at('cut')],
  ])('does not say of one that was %s that it was read, nor that it was not', (_, block) => {
    expect(heads(block)).toEqual([
      'Store pages tried (1)',
      'Searching: 0 pages being read, 1 done so far.',
    ]);
  });

  it('counts one still being read as tried, and not as done', () => {
    expect(heads(at('reading'))).toEqual([
      'Store pages tried (1)',
      'Searching: 1 page being read, 0 done so far.',
    ]);
    expect(heads(priced, failed, at('reading'))).toEqual([
      'Store pages tried (3)',
      'Searching: 1 page being read, 2 done so far.',
    ]);
  });
});

describe('P2-F7-f1: a model step that gave no answer', () => {
  const items = (...modelSteps: unknown[]) =>
    coverageItems({ ...coverageRecord, modelSteps } as CoverageRecord).slice(6);

  it('has a line in what was checked, by step and by how it ended', () => {
    expect(
      items(
        { step: 'interpret', ended: 'failed' },
        { step: 'judge', ended: 'cut' },
        { step: 'summary', ended: 'failed' },
      ),
    ).toEqual([
      'AI model, reading your request: gave no usable answer',
      'AI model, judging which offers match: cut off by the time limit or a cancel',
      'AI model, writing the summary: gave no usable answer',
    ]);
  });

  it('has none when every step that was due answered', () => {
    expect(coverageItems(coverageRecord)).toHaveLength(6);
  });

  it('never shows a code this screen does not know', () => {
    expect(items({ step: 'toString', ended: 'sideways' })).toEqual([
      'AI model, a step this screen cannot name: gave no answer',
    ]);
  });
});

describe('a pasted link that no other store was asked about', () => {
  const notes = (extra: object) => {
    const blocks = [{ ...plan, ...extra }];
    return buildBoard({ live: live(blocks), run: null, nowMs: NOW, time }).notes;
  };
  // So that its one offer does not read as the only one there is.
  it.each([
    [
      'page_title_not_plain',
      'No other store was asked, because the title of the page you pasted could not be used as a search.',
    ],
    [
      'page_has_no_title',
      'No other store was asked, because the page you pasted gave no title to search for.',
    ],
    [
      'page_gave_no_price',
      'This app found no price it could use for the page you pasted. No other store was asked.',
    ],
    ['page_not_read', 'The page you pasted could not be read. No other store was asked.'],
  ])('%s has a sentence of its own', (onlyPasted, text) => {
    expect(notes({ queries: [], onlyPasted })).toEqual([text]);
  });

  it('gives every reason a different one, and none to a search that asked the others', () => {
    const all = ONLY_PASTED_REASONS.map((onlyPasted) => notes({ onlyPasted }).join());
    expect(new Set(all).size).toBe(ONLY_PASTED_REASONS.length);
    expect(notes({})).toEqual([]);
  });

  it('gives no reason for a search stored before the reason was kept', () => {
    expect(notes({ queries: [], onlyPasted: true })).toEqual([
      'For the page you pasted, no other store was asked.',
    ]);
  });
});

describe('a recent search', () => {
  const item: SearchListItem = {
    id: 3,
    input: 'Sony WH-1000XM5',
    status: 'completed',
    createdAt: '2026-12-15T09:00:00.000Z',
    endedAt: '2026-12-15T09:00:31.000Z',
    headline: { price: cad(39_999), host: 'www.bestbuy.ca' },
    origin: 'user',
  };

  it('names its input, its state, when, and the headline the server gave', () => {
    expect(recentItem(item, time)).toEqual({
      id: 3,
      input: 'Sony WH-1000XM5',
      status: { text: 'finished', code: null },
      when: '[2026-12-15]',
      headline: 'CA$399.99 at www.bestbuy.ca',
    });
    expect(recentItem({ ...item, headline: null, input: null }, time).headline).toBeNull();
  });
});

describe('fix round 1', () => {
  it('says "not confirmed yet" while it is not known whether a model judged', () => {
    const b = board({
      live: live([candidate(1, 's1.example.ca', 39_999), verdict(1, null)], null),
      run: { ...run({}), status: 'running', result: null },
    });
    expect(b.found[0]?.identity?.text).toBe('Not confirmed yet');
  });

  it("shows a found row's delivered total, never its item price, as the delivered total", () => {
    const c = candidate(1, 's1.example.ca', 39_999);
    const landed = { ...c, observation: { ...c.observation, landed: cad(41_499) } };
    const b = board({ live: live([landed], null) });
    expect(b.found[0]?.price).toBe('CA$399.99');
    expect(b.found[0]?.delivered).toBe('CA$414.99');
    expect(board({ live: live([c], null) }).found[0]?.delivered).toBeNull();
  });

  it('puts the outlier note only on a row the server judged an outlier', () => {
    const judged = {
      outlier: false,
      thresholdBp: 6000,
      median: cad(39_999),
      threshold: cad(24_000),
      poolStores: 4,
      above: 0,
      agree: 3,
      weak: false,
      far: false,
    };
    const b = board({ run: run({ exact: [row(1, 39_999, { outlier: judged })] }) });
    expect(b.groups[0]?.rows[0]?.outlier).toBeNull();
  });

  it('counts listings without a verified price over stores only', () => {
    const record = {
      sources: [
        storeSource('a.example.ca', { foundUnverified: 2, verified: 0 }),
        storeSource('b.example.ca', { foundUnverified: 1 }),
        {
          kind: 'web_search',
          engine: 'web-search',
          enabled: true,
          attempted: true,
          completed: true,
          walled: false,
          timedOut: false,
          foundUnverified: 7,
          verified: 0,
        },
      ],
    } as CoverageRecord;
    expect(coverageItems(record)).toContain('Found without a verified price: 3');
  });

  it('never shows a no-headline reason beside a headline', () => {
    const headline = {
      listingId: 1,
      observationId: 9001,
      basis: 'item',
      price: cad(39_999),
      delivered: null,
      group: 'exact',
      availability: 'in',
      qualifiedStores: 1,
      condition: 'new',
    };
    const b = board({
      run: run({ headline, noHeadline: 'none_qualifies', exact: [row(1, 39_999)] }),
    });
    expect(b.headline).not.toBeNull();
    expect(b.noHeadline).toBeNull();
  });

  it('joins each stored row to the stream blocks of its own listing', () => {
    const b = board({
      live: live([
        candidate(1, 's1.example.ca', 39_999),
        candidate(2, 's2.example.ca', 41_000),
        verdict(2, 'exact', { label: 'good_price' }),
      ]),
      run: run({ exact: [row(2, 41_000), row(1, 39_999), row(3, 42_000)] }),
    });
    const rows = b.groups[0]?.rows ?? [];
    expect(rows.map((r) => [r.listingId, r.url, r.deal])).toEqual([
      [2, 'https://s2.example.ca/p/2', 'Good price'],
      [1, 'https://s1.example.ca/p/1', null],
      [3, null, null],
    ]);
  });

  it('words a code that names an inherited member as an unknown code', () => {
    const odd = row(1, 39_999, { decidedBy: 'constructor', section: 'toString' });
    const r = board({ run: run({ exact: [odd] }) }).groups[0]?.rows[0];
    expect(r?.identity).toEqual({ text: 'Exact match', code: 'constructor' });
    expect(r?.section).toEqual({
      text: 'In a part of the list this screen cannot name',
      code: 'toString',
    });
    const deal = verdict(1, 'exact', { label: 'good_price' });
    expect(
      board({ live: live([deal]), run: run({ exact: [row(1, 1)] }) }).groups[0]?.rows[0]?.deal,
    ).toBe('Good price');
  });

  it('words a relation code with no words in the generic sentence, then who decided', () => {
    const odd = row(1, 39_999, { relation: 'sibling_model', decidedBy: 'identifier' });
    const r = board({ run: run({ exact: [odd] }) }).groups[0]?.rows[0];
    expect(r?.identity).toEqual({
      text: 'Match not known (barcode or part number)',
      code: 'sibling_model',
    });
    const both = row(1, 39_999, { relation: 'sibling_model', decidedBy: 'oracle' });
    expect(board({ run: run({ exact: [both] }) }).groups[0]?.rows[0]?.identity).toEqual({
      text: 'Match not known',
      code: 'sibling_model',
    });
  });

  it('offers the chip as buttons only once the run has ended', () => {
    const chip = {
      type: 'clarify',
      attribute: 'Storage',
      attributeKey: 'storage',
      options: [
        { value: '128 GB', offers: 2, stores: 2, median: cad(79_999) },
        { value: '256 GB', offers: 2, stores: 2, median: cad(99_999) },
      ],
      spreadBp: 2500,
      default: 'show_all_grouped',
    };
    expect(board({ live: live([chip], null) }).chip?.canPick).toBe(false);
    expect(board({ live: live([chip]) }).chip?.canPick).toBe(true);
  });

  it("takes the end's coverage, else the stored run's, and the live block only without either", () => {
    const stored = { sources: [storeSource('stored.example.ca')] } as CoverageRecord;
    const block = {
      type: 'coverage',
      coverage: { sources: [storeSource('a.example.ca'), storeSource('b.example.ca')] },
    };
    const running = {
      ...run({}),
      status: 'running',
      coverage: stored,
      result: null,
    } as SearchRunResponse;
    expect(board({ live: live([block], null), run: running }).coverage?.[0]).toBe(
      'Stores checked: 1 of 1',
    );
    expect(board({ live: live([block], null) }).coverage?.[0]).toBe('Stores checked: 2 of 2');
    expect(board({ live: live([block]), run: running }).coverage?.[0]).toBe(
      'Stores checked: 4 of 5',
    );
  });
});

describe('the section line (P2-7a-f2)', () => {
  const sectionOf = (section: string | null) =>
    board({ run: run({ exact: [row(1, 39_999, { section })] }) }).groups[0]?.rows[0]?.section;

  it('shows no section line for a row in the ranked section: it is the list itself', () => {
    expect(sectionOf('ranked')).toBeNull();
    expect(sectionOf(null)).toBeNull();
  });

  it('words out of stock and unpriced', () => {
    expect(sectionOf('out_of_stock')).toEqual({ text: 'Out of stock', code: null });
    expect(sectionOf('unpriced')).toEqual({ text: 'No verified price', code: null });
  });

  it('keeps the unknown sentence with its code for any other section', () => {
    expect(sectionOf('sideways')).toEqual({
      text: 'In a part of the list this screen cannot name',
      code: 'sideways',
    });
  });

  it('agrees with a live row, which has no section line', () => {
    const found = board({ live: live([candidate(1, 's1.example.ca', 39_999)], null) });
    expect(found.found[0]?.section).toBeNull();
  });
});
