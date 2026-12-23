// P2-J2: a row that is `exact` by the title rules alone goes to the judge and is what the judge calls
// it; with no answer, for whatever reason, the rules' `exact` stands and says so (S§5.4). Whole
// searches through the real steps and the real harness, on a scripted model. No network.
import type { RunEvent } from '@agentic-dasher/agent';
import { decideMatch, MATCHER_VERSION, type SearchResult } from '@agentic-dasher/core';
import { schema } from '@agentic-dasher/db';
import { EndpointKey, wireFailure } from '@agentic-dasher/llm';
import { FakeAdapter, type FakeStep, fakeReply } from '@agentic-dasher/llm/testing';
import {
  type EndpointPrices,
  MATCH_RELATIONS,
  type MatchRelation,
  SearchIntent,
  UNKNOWN_CAPABILITIES,
} from '@agentic-dasher/shared';
import { eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { buildBoard } from '../../../web/src/search/board.ts';
import { EMPTY_LIVE } from '../../../web/src/search/live.ts';
import { createSqliteRunStore } from '../../src/runs/index.ts';
import { createSearchModels, type ModelEndpoint } from '../../src/search/model/index.ts';
import { JUDGE_MAX, prepare, recalled, specOf, verdictsOf } from '../../src/search/model/judge.ts';
import type { StoredResult } from '../../src/search/types.ts';
import { verdictKeys } from '../../src/sweep/identity.ts';
import { hits, SEC, World } from './harness.ts';

const NAME = 'Acme NV900 SSD';
/** `exact` by the title rules alone, and `unknown`: both checked below. */
const EXACT = 'Acme NV900 SSD';
const ORDINARY = 'Acme SSD';

interface Page {
  readonly title: string | null;
  readonly price: number;
  /** `Acme` with an MPN, else none stated. */
  readonly brand?: string;
  readonly mpn?: string;
  readonly gtin?: string;
  /** What the page states; `new` without it. */
  readonly condition?: 'new' | 'unknown';
  readonly variant?: Record<string, string>;
}
const page = (title: string, price: number, more: Partial<Page> = {}): Page => ({
  ...{ title, price },
  ...more,
});
/** The cheapest first: two shops the rules call exact, and one they cannot decide. */
const THREE = [page(EXACT, 9_000), page(EXACT, 10_000), page(ORDINARY, 11_000)];

const card = (perMTok: number): EndpointPrices => ({
  currency: 'USD',
  standard: {
    inputNanosPerMTok: perMTok,
    outputNanosPerMTok: perMTok * 5,
    cacheReadNanosPerMTok: perMTok / 10,
    cacheWriteNanosPerMTok: perMTok * 1.25,
  },
  longPrompt: null,
});
const CHEAP = card(100_000_000);

let w: World | undefined;
afterEach(() => {
  w?.dispose();
  w = undefined;
});

const says = (...relations: (MatchRelation | null)[]): FakeStep => ({
  reply: fakeReply(
    JSON.stringify({
      items: relations.flatMap((relation, i) =>
        relation === null
          ? []
          : [{ id: `L${i + 1}`, relation, differingAttrs: [], reason: 'as the title says' }],
      ),
    }),
  ),
});
/** One failure for every attempt the harness may make. */
const failing = (kind: Parameters<typeof wireFailure>[0]): FakeStep[] =>
  Array.from({ length: 9 }, () => ({ failure: wireFailure(kind) }));

interface Options {
  /** Null: no model is configured. */
  readonly judge: FakeStep[] | null;
  readonly prices?: EndpointPrices;
  readonly breakerOpen?: true;
  /** What the planner's answer is billed at; no planner without it. */
  readonly plannerInput?: number;
  readonly intent?: SearchIntent;
  /** How long the last page takes to be read. */
  readonly lastReadMs?: number;
  /** Called once the judge was asked. */
  readonly whileJudging?: (world: World, searchRunId: number) => void;
  /** Go on with the world of the search before. */
  readonly again?: true;
}

const endpointOf = (
  role: 'planner' | 'judge',
  adapter: FakeAdapter,
  prices: EndpointPrices,
  open = false,
): ModelEndpoint => ({
  ...{ adapter, role, prices, pricesIncomplete: false },
  endpoint: {
    baseUrl: 'https://api.example.test/v1',
    model: 'fake-model',
    key: new EndpointKey('sk-test-secret-key-0123456789'),
    capabilities: { ...UNKNOWN_CAPABILITIES, supportsJsonSchema: 'yes', supportsStrictMode: 'yes' },
  },
  breaker: { isOpen: () => open, recordSuccess: () => {}, recordFailure: () => {} },
});

const PLAN = {
  intent: {
    ...{ kind: 'exact', name: NAME, brand: null, model: null, mustHave: [], substitutes: [] },
    ...{ conditions: ['new'], packQuantity: null, fulfilment: ['delivery', 'pickup'] },
  },
  queries: [NAME, `${NAME} buy`, `${NAME} Canada`],
};

const hostOf = (i: number) => `shop-${i}.example.ca`;

/** A search that reads one page a shop, in this order. */
async function search(pages: readonly Page[], options: Options) {
  if (options.again === undefined) {
    w?.dispose();
    w = new World();
    // The fake adapter reads the real clock for its deadline: the search's clock runs ahead of it.
    w.clock.ms = Date.now() + 24 * 60 * 60 * SEC;
  }
  const world = w as World;
  const urls = pages.map((_, i) => `https://${hostOf(i)}/products/x`);
  for (const [i, one] of pages.entries()) {
    const { title, price, brand, mpn, gtin, variant = {}, condition = 'new' } = one;
    const identifiers = {
      ...{ brand: brand ?? (mpn === undefined ? null : 'Acme'), sku: null, externalId: null },
      ...{ mpn: mpn ?? null, gtin: gtin ?? null },
    };
    const delayMs = i === pages.length - 1 ? (options.lastReadMs ?? 0) : 0;
    world.reads.set(urls[i] as string, [
      { delayMs, read: { title, identifiers, variant, sticker: price, condition } },
    ]);
  }
  world.webAnswers.set(NAME, { outcome: { hits: hits('searxng:duckduckgo', ...urls) } });
  const judge = new FakeAdapter(options.judge ?? [], 'anthropic_messages');
  const usage = {
    'gen_ai.usage.input_tokens': options.plannerInput ?? 0,
    'gen_ai.usage.cache_read.input_tokens': 0,
    'gen_ai.usage.cache_write.input_tokens': 0,
    'gen_ai.usage.output_tokens': 10,
    'gen_ai.usage.reasoning.output_tokens': 0,
  };
  const planner = new FakeAdapter(
    [{ reply: fakeReply(JSON.stringify(PLAN), { usage }) }],
    'anthropic_messages',
  );
  const events: RunEvent[] = [];
  const service = world.build({
    modelsFor: createSearchModels({
      db: world.db,
      store: createSqliteRunStore({ db: world.db, now: world.clock.now, timers: world.timers }),
      endpointFor: (role) => {
        if (role === 'planner') {
          return options.plannerInput === undefined ? null : endpointOf(role, planner, CHEAP);
        }
        const { prices, breakerOpen } = options;
        if (options.judge === null) return null;
        return endpointOf(role, judge, prices ?? CHEAP, breakerOpen);
      },
      now: world.clock.now,
      timers: world.timers,
      log: (record) => world.logs.push(record),
      onEvent: (_, event) => events.push(event),
    }),
  });
  const { intent, whileJudging } = options;
  const started = service.start({ input: NAME, origin: 'user', ...(intent && { intent }) });
  if (!started.ok) throw new Error(started.code);
  const { searchRunId } = started;
  if (whileJudging !== undefined) {
    for (let i = 0; i < 100 && judge.calls.length === 0; i++) await world.advance(100);
    expect(judge.calls).toHaveLength(1);
    whileJudging(world, searchRunId);
  }
  await world.finish(searchRunId);
  const run = world.run(searchRunId);
  const stored = run?.result as StoredResult;
  if (stored.kind !== 'ranked') throw new Error(`not ranked: ${stored.kind}`);
  const { result } = stored;
  const rows = rowsOf(result);
  const at = (i: number) => rows.find((r) => r.host === hostOf(i));
  return {
    id: searchRunId,
    status: run?.status,
    intent: world.intent(searchRunId),
    result,
    /** What the results board makes of it. */
    board: () =>
      buildBoard({
        ...{ live: EMPTY_LIVE, nowMs: world.clock.ms, time: (iso: string) => iso },
        run: { status: run?.status, result: stored } as never,
      }),
    rulesOnly: stored.rulesOnly,
    calls: judge.calls.length,
    /** The titles of the first call's listings. */
    sent: titlesIn(judge.calls[0]?.request),
    clarify: stored.clarify,
    title: (i: number) => {
      const listingId = at(i)?.listingId;
      const all = world.db.orm.select().from(schema.listing).all();
      return all.find((l) => l.id === listingId)?.title;
    },
    at,
    says: (i: number) => `${at(i)?.relation} ${at(i)?.decidedBy}`,
    headline: rows.find((r) => r.listingId === result.headline?.listingId)?.host ?? null,
    modelSteps: (run?.coverage as { modelSteps?: unknown } | null)?.modelSteps ?? null,
    verdictBlocks: world.events(searchRunId).filter((e) => JSON.stringify(e).includes('"verdict"')),
  };
}

const rowsOf = ({ groups, apart }: SearchResult) => [
  ...groups.exact,
  ...groups.substitute,
  ...groups.used,
  ...apart,
];
/** The judge's listings as its prompt has them. */
function titlesIn(request: FakeAdapter['calls'][number]['request'] | undefined): string[] {
  const text = (request?.messages ?? [])
    .flatMap((m) => (m.role === 'user' ? m.content : []))
    .map((p) => (p.type === 'text' ? p.text : ''))
    .join('');
  const data = /<data name="listings">(.*)<\/data>/.exec(text)?.[1];
  if (data === undefined) return [];
  return (JSON.parse(data) as string)
    .split('\n')
    .map((l) => (JSON.parse(l) as { title: string }).title);
}
/** What a person sees of a result: every row's verdict and place, and the headline. */
const shown = (result: SearchResult) => ({
  rows: rowsOf(result).map((r) => [r.host, r.relation, r.decidedBy, r.group, r.apart, r.section]),
  headline: result.headline && [result.headline.price, result.headline.qualifiedStores],
});

/** A person's word on the one listing at a shop, for the product searched last. */
function personSays(i: number, relation: MatchRelation, intent: SearchIntent) {
  const { orm } = (w as World).db;
  const listing = orm
    .select()
    .from(schema.listing)
    .all()
    .find((l) => l.urlCanonical.includes(hostOf(i)));
  const store = orm
    .select()
    .from(schema.store)
    .all()
    .find((s) => s.id === listing?.storeId);
  if (!listing || !store) throw new Error('nothing stored');
  orm
    .insert(schema.matchVerdict)
    .values({
      ...{ specFp: specOf(intent), listingFp: verdictKeys(listing, store).primary },
      ...{ relation, differingAttrs: [], decidedBy: 'person', matcherVersion: MATCHER_VERSION },
      ...{ promptVersion: null, modelId: null, decidedAt: new Date().toISOString() },
    })
    .run();
}

it('the titles are what their names say', () => {
  const of = (title: string) =>
    decideMatch(
      {
        asked: {
          ...{ name: NAME, brand: null, model: null, mpn: null, gtin: null },
          ...{ mustHave: [], packQuantity: null },
        },
        listing: {
          ...{ title, brand: null, mpn: null, gtin: null },
          ...{ variant: {}, url: null },
        },
      },
      { openRejections: true },
    );
  expect(of(EXACT)).toMatchObject({ relation: 'exact', decidedBy: 'rules' });
  expect(of(ORDINARY)).toMatchObject({ relation: 'unknown', rule: 'unconfirmed' });
});

describe('the judge answered', () => {
  // The prompt has the ordinary row first, then the two exact ones: L1 is shop 2, L2 shop 0.
  it('exact: the row is exact by the model, and headlines', async () => {
    const s = await search(THREE, { judge: [says('other_line', 'exact', 'exact')] });
    expect(s.sent).toEqual([ORDINARY, EXACT, EXACT]);
    expect([s.says(0), s.says(1), s.says(2)]).toEqual([
      'exact model',
      'exact model',
      'other_line model',
    ]);
    expect(s).toMatchObject({ headline: hostOf(0), rulesOnly: false, modelSteps: null });
    expect(s.result.headline?.qualifiedStores).toBe(2);
  });

  it.each(MATCH_RELATIONS.filter((r) => r !== 'exact'))(
    '%s: the row is that by the model, and the next one headlines',
    async (relation) => {
      const s = await search(THREE, { judge: [says('unknown', relation, 'exact')] });
      expect(s.says(0)).toBe(`${relation} model`);
      expect(s.at(0)?.exclusions).not.toEqual([]);
      expect(s.headline).toBe(hostOf(1));
      expect(s.result.headline?.qualifiedStores).toBe(1);
    },
  );

  it('for some rows: a cheaper row it left out still headlines, by the rules', async () => {
    const s = await search(THREE, {
      judge: [says('unknown', null, 'exact'), says('unknown', null, 'exact')],
    });
    expect([s.says(0), s.says(1)]).toEqual(['exact rules', 'exact model']);
    // The step answered: it is not in the record as lost (as for an `unknown` row, P2-F7).
    expect(s).toMatchObject({ headline: hostOf(0), rulesOnly: false, modelSteps: null });
  });

  it('and no row is confirmed: there is no headline', async () => {
    const s = await search(THREE, { judge: [says('unknown', 'variant', 'other_line')] });
    expect(s.result).toMatchObject({ headline: null, noHeadline: 'none_qualifies' });
  });
});

describe('no answer: the rules’ exact stands, and says so', () => {
  const lost = (ended: string) => [{ step: 'judge', ended }];
  const hangs: FakeStep = { ...says('exact', 'exact', 'exact'), delayMs: 600 * SEC };
  const truncated: FakeStep = {
    reply: fakeReply('{"items":[{"id":"L1","rel', {
      stop: { kind: 'truncated', limit: 'max_output_tokens' },
    }),
  };
  it.each<[string, Options, unknown, Partial<Record<'calls' | 'status', unknown>>]>([
    ['no model is configured', { judge: null }, null, { calls: 0 }],
    ['the endpoint is down', { judge: failing('network') }, lost('failed'), {}],
    ['the breaker is open', { judge: [], breakerOpen: true }, lost('failed'), { calls: 0 }],
    ['the call failed', { judge: failing('server_error') }, lost('failed'), {}],
    ['the call timed out', { judge: failing('timeout') }, lost('failed'), {}],
    ['the reply was cut before its first item', { judge: [truncated] }, lost('failed'), {}],
    ['the money pays for no row', { judge: [], prices: card(1e11) }, lost('failed'), { calls: 0 }],
    [
      'the input tokens hold no row',
      { judge: [], plannerInput: 29_000 },
      lost('failed'),
      { calls: 0 },
    ],
    ['the call hung past its own limit', { judge: [hangs] }, lost('failed'), { calls: 1 }],
    [
      'the deadline came first',
      { judge: [hangs], lastReadMs: 35 * SEC },
      lost('cut'),
      { calls: 1 },
    ],
    [
      'the search was cancelled',
      { judge: [hangs], whileJudging: (world, id) => world.service?.cancel(id) },
      lost('cut'),
      { calls: 1, status: 'cancelled' },
    ],
  ])('%s', async (_, options, modelSteps, more) => {
    const without = await search(THREE, { judge: null });
    const s = await search(THREE, options);
    expect([s.says(0), s.says(1), s.says(2)]).toEqual([
      'exact rules',
      'exact rules',
      'unknown rules',
    ]);
    expect(s).toMatchObject({ headline: hostOf(0), rulesOnly: true, status: 'completed', ...more });
    expect(s.modelSteps).toEqual(modelSteps);
    expect(shown(s.result)).toEqual(shown(without.result));
  });

  it('the 16th row has no place, and one of an answered batch is what it was', async () => {
    const pages = Array.from({ length: 16 }, (_, i) => page(EXACT, 10_000 - i));
    const s = await search(pages, { judge: [says(...pages.slice(1).map(() => 'exact' as const))] });
    expect(s.sent).toHaveLength(15);
    expect(pages.map((_, i) => s.says(i))).toEqual([
      ...pages.slice(1).map(() => 'exact model'),
      'exact rules',
    ]);
    // It is the cheapest: it headlines, unconfirmed.
    expect(s).toMatchObject({ headline: hostOf(15), modelSteps: null });
  });

  it('a verdict the cache holds counts though the call for the other row failed', async () => {
    await search(THREE.slice(0, 1), { judge: [says('variant')] });
    const s = await search(THREE.slice(0, 2), { judge: failing('server_error'), again: true });
    expect([s.says(0), s.says(1)]).toEqual(['variant model', 'exact rules']);
    expect(s).toMatchObject({ headline: hostOf(1), rulesOnly: false, modelSteps: lost('failed') });
  });
});

describe('who is never asked about', () => {
  const GTIN = '04006381333931';
  const intent = (more: Partial<SearchIntent>) =>
    SearchIntent.parse({
      ...PLAN.intent,
      ...{ mpn: null, gtin: null, budget: null, currency: 'CAD' },
      location: { country: 'CA', postalCode: null },
      ...more,
    });
  it.each<[string, SearchIntent, Page]>([
    ['its GTIN', intent({ gtin: GTIN }), page(EXACT, 9_000, { gtin: GTIN })],
    [
      'its brand and MPN',
      intent({ brand: 'Acme', mpn: 'QQ-7710-A' }),
      page(EXACT, 9_000, { mpn: 'QQ-7710-A' }),
    ],
    ['a code in the asked name that is its MPN', intent({}), page(EXACT, 9_000, { mpn: 'NV900' })],
  ])('a row that is exact by %s', async (_, asked, one) => {
    const s = await search([one], { judge: [says('other_line')], intent: asked });
    expect(s).toMatchObject({ calls: 0, headline: hostOf(0), modelSteps: null });
    expect(s.says(0)).toBe('exact identifier');
  });

  it.each(['exact', 'other_model'] as const)('a row a person called %s', async (relation) => {
    const { intent } = await search(THREE.slice(0, 1), { judge: [says('exact')] });
    personSays(0, relation, intent);
    const s = await search(THREE.slice(0, 1), { judge: [says('bundle')], again: true });
    expect([s.calls, s.says(0)]).toEqual([0, `${relation} person`]);
  });
});

describe('a batch that is cut (the ruling on the cut, P2-J2)', () => {
  /** Rows of about 9,300 input tokens at the harness's bound: three fit in 30,000, four do not. */
  const wide = (title: string) => `${title} ${'\u786c'.repeat(300)}`;
  const variant = Object.fromEntries(
    Array.from({ length: 10 }, (_, i) => [`${i}${'\u786c'.repeat(99)}`, '\u786c'.repeat(100)]),
  );
  /** Four such rows, the `exact` one last in the prompt. */
  const PAGES = [
    ...[1, 2, 3].map((i) => page(wide(ORDINARY), 11_000 + i, { variant })),
    page(wide(EXACT), 9_000, { variant }),
  ];
  const kinds = (titles: readonly string[]) =>
    titles.map((t) => (t.startsWith(EXACT) ? 'e' : 'u')).join('');

  it('by the input tokens: the exact row stays, the last ordinary one goes', async () => {
    const s = await search(PAGES, { judge: [says('unknown', 'unknown', 'variant')] });
    expect(kinds(s.sent)).toBe('uue');
    expect((w as World).logs.filter((l) => l.event === 'judge_batch_cut')).toMatchObject([
      { asked: 4, sent: 3 },
    ]);
    // The row that was given up is as it was, and the step is not lost.
    expect([s.says(0), s.says(1), s.says(2), s.says(3)]).toEqual([
      'unknown model',
      'unknown model',
      'unknown rules',
      'variant model',
    ]);
    expect(s.modelSteps).toBeNull();
  });

  it('by the money left: the same order, down to the exact row alone', async () => {
    const orders: string[] = [];
    for (const price of [4.4e8, 6e8, 7.5e8, 1.4e9]) {
      const s = await search(PAGES, {
        ...{ judge: [says('variant', 'variant', 'variant')], prices: card(price) },
      });
      orders.push(kinds(s.sent));
    }
    expect(orders).toEqual(['uue', 'ue', 'e', '']);
  });

  it('what a first reply settled is the row it was sent for, not the row of that number before the cut', async () => {
    const hangs: FakeStep = { ...says('exact'), delayMs: 600 * SEC };
    const judge = [says(null, null, 'variant'), hangs];
    const s = await search(PAGES, { judge, lastReadMs: 25 * SEC });
    expect([kinds(s.sent), s.calls]).toEqual(['uue', 2]);
    expect(s.modelSteps).toEqual([{ step: 'judge', ended: 'cut' }]);
    expect([0, 1, 2, 3].map((i) => s.says(i))).toEqual([
      'unknown rules',
      'unknown rules',
      'unknown rules',
      'variant model',
    ]);
  });
});

describe('when the step is not started at all', () => {
  /** A search whose judge only counts how often it is asked. */
  async function asked(pages: readonly Page[], cancelAfterMs: number | null) {
    const world = new World();
    w = world;
    const urls = pages.map((_, i) => `https://${hostOf(i)}/products/x`);
    for (const [i, { title, price, mpn }] of pages.entries()) {
      const identifiers = {
        brand: 'Acme',
        mpn: mpn ?? null,
        gtin: null,
        sku: null,
        externalId: null,
      };
      const delayMs = i === pages.length - 1 && cancelAfterMs !== null ? 10 * SEC : 0;
      world.reads.set(urls[i] as string, [
        { delayMs, read: { title, identifiers, sticker: price } },
      ]);
    }
    world.webAnswers.set(NAME, { outcome: { hits: hits('searxng:duckduckgo', ...urls) } });
    let calls = 0;
    const judge = async () => {
      calls += 1;
      return [];
    };
    const service = world.build({ models: { judge } });
    const started = service.start({ input: NAME, origin: 'user' });
    if (!started.ok) throw new Error(started.code);
    if (cancelAfterMs !== null) {
      await world.advance(cancelAfterMs);
      service.cancel(started.searchRunId);
    }
    await world.finish(started.searchRunId);
    const result = world.run(started.searchRunId)?.result as StoredResult;
    if (result.kind !== 'ranked') throw new Error(result.kind);
    return { calls, rows: rowsOf(result.result).map((r) => `${r.relation} ${r.decidedBy}`) };
  }

  it('a search cancelled during its reads asks nothing, and its exact row stands', async () => {
    expect(await asked(THREE.slice(0, 2), 2 * SEC)).toEqual({ calls: 0, rows: ['exact rules'] });
    // The same two pages with time to read them are asked about.
    expect(await asked(THREE.slice(0, 2), null)).toMatchObject({ calls: 1 });
  });

  it('nor does one whose every row an identifier decides', async () => {
    const one = page(EXACT, 9_000, { mpn: 'NV900' });
    expect(await asked([one], null)).toEqual({ calls: 0, rows: ['exact identifier'] });
  });
});

describe('a price three dearer shops contradict (S§5.5)', () => {
  const PAGES = [2_000, 10_000, 10_100, 10_200].map((price) => page(EXACT, price));
  // L1 is the cheap row; a row the first reply leaves out is asked for once more.
  const twice = (...relations: (MatchRelation | null)[]) => [says(...relations), says()];
  /** Whether the cheap row is apart as an outlier, then the headline's shop and its stores. */
  type Stands = readonly [boolean, string | null, number | undefined];
  const APART: Stands = [true, hostOf(1), 3];
  const NOTHING: Stands = [true, null, undefined];
  const stands = (s: Awaited<ReturnType<typeof search>>): Stands => [
    s.at(0)?.apart === 'outlier',
    s.headline,
    s.result.headline?.qualifiedStores,
  ];
  it.each<[string, FakeStep[] | null, Stands]>([
    ['no model', null, APART],
    ['all four exact', [says('exact', 'exact', 'exact', 'exact')], APART],
    // Four offers and no headline: a model unsure of the others does not make a price plausible.
    ['it exact, they unknown', [says('exact', 'unknown', 'unknown', 'unknown')], NOTHING],
    ['it not answered, they unknown', twice(null, 'unknown', 'unknown', 'unknown'), NOTHING],
    // They sell something else: they are no voices any more.
    [
      'it exact, they another variant',
      [says('exact', 'variant', 'variant', 'variant')],
      [false, hostOf(0), 1],
    ],
    [
      'it exact, two of them unknown, one exact',
      [says('exact', 'unknown', 'unknown', 'exact')],
      [true, hostOf(3), 1],
    ],
    ['all four unknown', [says('unknown', 'unknown', 'unknown', 'unknown')], NOTHING],
  ])('%s', async (_, judge, expected) => {
    expect(stands(await search(PAGES, { judge }))).toEqual(expected);
  });

  // What a person reads of the first trial's case (49.99 beside 143.75, which a model doubted).
  it('the board says that the price is why nothing leads, and whose price it was measured by', async () => {
    const pages = [4_999, 14_375].map((price) => page(EXACT, price));
    const s = await search(pages, { judge: [says('exact', 'unknown')] });
    expect(s.result).toMatchObject({ headline: null, noHeadline: 'none_qualifies' });
    const { noHeadline, apart } = s.board();
    expect(noHeadline?.text).toMatch(
      /within your budget\. One offer has all of that, but its price is far under what is asked elsewhere, so it is shown apart and not taken for the lowest\.$/,
    );
    expect(apart.map((r) => [r.host, r.outlier])).toEqual([
      [
        hostOf(0),
        'Under 50% of the price at 1 other store (CA$143.75). A model was asked about that offer and could not tell whether it is the product.',
      ],
    ]);
  });

  it('a person confirmed it, they unknown: the word is on the product, not on the price', async () => {
    const { intent } = await search(PAGES, { judge: null });
    personSays(0, 'exact', intent);
    const s = await search(PAGES, { judge: [says('unknown', 'unknown', 'unknown')], again: true });
    expect([s.says(0), s.says(1)]).toEqual(['exact person', 'unknown model']);
    expect(stands(s)).toEqual(NOTHING);
  });

  it('a row in doubt no longer vouches: 10.00 is apart though 20.00 was near it', async () => {
    const pages = [1_000, 2_000, 3_000].map((price) => page(EXACT, price));
    expect(stands(await search(pages, { judge: null }))).toEqual([false, hostOf(0), 3]);
    const s = await search(pages, { judge: [says('exact', 'unknown', 'exact')] });
    expect(stands(s)).toEqual([true, hostOf(2), 1]);
  });
});

describe('the judge is shown what the page states now', () => {
  const FIRST = page(EXACT, 9_000);
  it.each([
    ['a title that names more', EXACT, `${EXACT} with bracket kit`],
    ['a title put right', `${EXACT} heatsink only`, EXACT],
    ['another product’s title put right', 'Acme gift card', EXACT],
  ])('%s: the stored title is not sent', async (_, before, now) => {
    await search([page(before, 9_000)], { judge: null });
    const s = await search([page(now, 9_000)], { judge: [says('exact')], again: true });
    expect(s.title(0)).toBe(before);
    expect(s.sent).toEqual([now]);
    expect(s.says(0)).toBe('exact model');
  });

  it('a page that states no title now is sent with none', async () => {
    await search([FIRST], { judge: null });
    const s = await search([{ ...FIRST, title: null }], { judge: [says('unknown')], again: true });
    expect([s.title(0), s.sent, s.says(0)]).toEqual([EXACT, [''], 'unknown model']);
  });

  it.each<[string, Page, number]>([
    ['nothing else', { ...FIRST, price: 5_000 }, 0],
    ['its title', { ...FIRST, title: `${EXACT} with bracket kit` }, 1],
    ['a brand it states', { ...FIRST, brand: 'Acme' }, 1],
    ['a part number it states', { ...FIRST, mpn: 'ZZ-1' }, 1],
    ['a barcode it states', { ...FIRST, gtin: '04006381333931' }, 1],
    ['its variant', { ...FIRST, variant: { Colour: 'Red' } }, 1],
  ])('a confirmation is kept for a page that changed %s', async (_, now, calls) => {
    await search([FIRST], { judge: [says('exact')] });
    const s = await search([now], { judge: [says('bundle')], again: true });
    expect([s.calls, s.says(0)]).toEqual([calls, calls === 0 ? 'exact model' : 'bundle model']);
    // Both are held: the page as it was has its own answer still.
    const back = await search([FIRST], { judge: [says('bundle')], again: true });
    expect([back.calls, back.says(0)]).toEqual([0, 'exact model']);
  });

  it('of a brand, a part number and a barcode, another part number alone is judged anew', async () => {
    const all = { ...FIRST, brand: 'Acme', mpn: 'ZZ-1', gtin: '04006381333931' };
    await search([all], { judge: [says('exact')] });
    const s = await search([{ ...all, mpn: 'ZZ-2' }], { judge: [says('bundle')], again: true });
    expect([s.calls, s.says(0)]).toEqual([1, 'bundle model']);
  });

  // P2-J3a: version 1 took another condition for another product.
  it('a verdict made under the prompt before this one is not held: the row is judged anew', async () => {
    await search([FIRST], { judge: [says('variant')] });
    const { orm } = (w as World).db;
    const v = schema.matchVerdict;
    const held = () =>
      orm
        .select()
        .from(v)
        .all()
        .map((r) => `${r.relation} ${r.promptVersion}`)
        .sort();
    expect(held()).toEqual(['variant search-judge-2']);
    orm.update(v).set({ promptVersion: 'search-judge-1' }).run();
    const s = await search([FIRST], { judge: [says('exact')], again: true });
    expect([s.calls, s.says(0)]).toEqual([1, 'exact model']);
    expect(held()).toEqual(['exact search-judge-2', 'variant search-judge-1']);
  });

  it('a verdict is kept without a term', async () => {
    await search([FIRST], { judge: [says('variant')] });
    (w as World).clock.ms += 400 * 24 * 3_600 * SEC;
    const s = await search([FIRST], { judge: [says('exact')], again: true });
    expect([s.calls, s.says(0)]).toEqual([0, 'variant model']);
  });
});

describe('a verdict this search holds counts, whatever becomes of the call', () => {
  const TWO = THREE.slice(0, 2);
  const cut = [{ step: 'judge', ended: 'cut' }];
  const hangs: FakeStep = { ...says('exact'), delayMs: 600 * SEC };
  /** The first shop's row was judged a variant in an earlier search. */
  const heldRejection = () => search(TWO.slice(0, 1), { judge: [says('variant')] });

  it('a first reply rejects a row and the repair runs into the deadline', async () => {
    const judge = [says('other_line', null), hangs];
    const s = await search(TWO, { judge, lastReadMs: 25 * SEC });
    expect([s.calls, s.says(0), s.says(1)]).toEqual([2, 'other_line model', 'exact rules']);
    expect(s).toMatchObject({ headline: hostOf(1), rulesOnly: false, modelSteps: cut });
  });

  it('a repair that contradicts the first reply leaves the row to the rules', async () => {
    const s = await search(TWO, { judge: [says('other_line', null), says('exact', 'exact')] });
    expect([s.calls, s.says(0), s.says(1)]).toEqual([2, 'exact rules', 'exact model']);
    expect(s.modelSteps).toBeNull();
  });

  // The whole answer came and nothing in it stood: what the first reply alone said is not taken.
  it('a repair that leaves no answer standing takes the first reply with it', async () => {
    const item = (id: string, relation: MatchRelation) => ({
      ...{ id, relation, differingAttrs: [], reason: 'as the title says' },
    });
    const items = [item('L1', 'exact'), item('L2', 'exact'), item('L2', 'variant')];
    const repair: FakeStep = { reply: fakeReply(JSON.stringify({ items })) };
    const s = await search(TWO, { judge: [says('other_line', null), repair] });
    expect([s.calls, s.says(0), s.says(1)]).toEqual([2, 'exact rules', 'exact rules']);
    const failed = [{ step: 'judge', ended: 'failed' }];
    expect(s).toMatchObject({ headline: hostOf(0), rulesOnly: true, modelSteps: failed });
  });

  it('a held rejection, and the deadline cuts the call for another row', async () => {
    await heldRejection();
    const s = await search(TWO, { judge: [hangs], lastReadMs: 35 * SEC, again: true });
    expect([s.sent, s.says(0), s.says(1)]).toEqual([[EXACT], 'variant model', 'exact rules']);
    expect(s).toMatchObject({ headline: hostOf(1), rulesOnly: false, modelSteps: cut });
  });

  it('a held rejection, and a slow page reaches the deadline before the judge', async () => {
    await heldRejection();
    const s = await search(TWO, { judge: [says('exact')], lastReadMs: 60 * SEC, again: true });
    expect([s.calls, s.says(0)]).toEqual([0, 'variant model']);
    // Nothing was left to ask about: no step is lost.
    expect(s).toMatchObject({ headline: null, rulesOnly: false, modelSteps: null });
  });

  it('a held rejection takes no place: sixteen exact rows are all judged', async () => {
    const pages = Array.from({ length: 16 }, (_, i) => page(EXACT, 10_000 - i));
    const alone = pages.map((p, i) => (i === 15 ? p : { ...p, title: 'Zentro QX1 Kettle' }));
    expect((await search(alone, { judge: [says('variant')] })).sent).toEqual([EXACT]);
    const judge = [says(...pages.slice(1).map(() => 'exact' as const))];
    const s = await search(pages, { judge, again: true });
    expect([s.sent.length, s.says(14), s.says(15)]).toEqual([15, 'exact model', 'variant model']);
    expect(s.headline).toBe(hostOf(14));
  });

  it('beyond the fifteen places too: twenty held rejections, all of them stand', async () => {
    const pages = Array.from({ length: 20 }, (_, i) => page(EXACT, 10_000 - i));
    const judge = () => [says(...pages.slice(0, 15).map(() => 'variant' as const))];
    await search(pages, { judge: judge() });
    await search(pages, { judge: judge(), again: true });
    const s = await search(pages, { judge: [], again: true });
    expect([s.calls, new Set(pages.map((_, i) => s.says(i)))]).toEqual([
      0,
      new Set(['variant model']),
    ]);
  });

  it('with no model configured the search is by the rules, whatever a model said before', async () => {
    await heldRejection();
    const s = await search(TWO, { judge: null, again: true });
    expect([s.says(0), s.says(1)]).toEqual(['exact rules', 'exact rules']);
    expect(s).toMatchObject({ headline: hostOf(0), rulesOnly: true, modelSteps: null });
  });
});

describe('the cache and the batch, asked directly', () => {
  const VERSIONS = { promptVersion: 'p', modelId: 'm' };
  async function one() {
    const s = await search([page(EXACT, 9_000)], { judge: [says('variant')] });
    const listing = {
      ...{ listingId: s.at(0)?.listingId as number, title: EXACT, variant: {} },
      ...{ brand: null, mpn: null, gtin: null },
    };
    return { s, listing, db: (w as World).db };
  }

  it('a person’s verdict comes before a model’s', async () => {
    const { s, listing, db } = await one();
    const { promptVersion, modelId } = db.orm.select().from(schema.matchVerdict).get() ?? {};
    const versions = { promptVersion: promptVersion ?? '', modelId: modelId ?? '' };
    const { listingId } = listing;
    expect(recalled(db, s.intent, [listing], versions)).toEqual([
      { listingId, relation: 'variant', decidedBy: 'model', source: 'cache' },
    ]);
    expect(recalled(db, s.intent, [listing], VERSIONS)).toEqual([]);
    personSays(0, 'exact', s.intent);
    expect(recalled(db, s.intent, [listing], versions)).toEqual([
      { listingId, relation: 'exact', decidedBy: 'person', source: 'person' },
    ]);
  });

  it('a verdict of an older matcher, or for another product, is not held', async () => {
    const { s, listing, db } = await one();
    const v = schema.matchVerdict;
    const { promptVersion, modelId } = db.orm.select().from(v).get() ?? {};
    const versions = { promptVersion: promptVersion ?? '', modelId: modelId ?? '' };
    const held = (intent: SearchIntent) => recalled(db, intent, [listing], versions).length;
    expect(held(s.intent)).toBe(1);
    expect(held({ ...s.intent, name: 'Acme NV901 SSD' })).toBe(0);
    db.orm
      .update(v)
      .set({ matcherVersion: `${MATCHER_VERSION}-older` })
      .run();
    expect(held(s.intent)).toBe(0);
  });

  it('a batch has at most fifteen listings, and an id that was not sent answers for none', async () => {
    const { s, listing, db } = await one();
    const many = Array.from({ length: JUDGE_MAX + 1 }, () => listing);
    const { send } = prepare(db, s.intent, many);
    expect(send.map(({ id }) => id)).toEqual(many.slice(1).map((_, i) => `L${i + 1}`));
    const item = { relation: 'exact' as const, differingAttrs: [], reason: 'x' };
    expect(verdictsOf(send.slice(0, 1), [{ ...item, id: 'L2' }])).toEqual([]);
  });

  it('a cache that cannot be read is no verdict held: the search goes on, and logs it', async () => {
    const { db } = await one();
    db.orm.run('ALTER TABLE match_verdict RENAME TO match_verdict_gone');
    const s = await search([page(EXACT, 9_000)], { judge: [says('exact')], again: true });
    expect([s.status, s.calls, s.says(0)]).toEqual(['completed', 1, 'exact model']);
    expect((w as World).logs.map((l) => l.event)).toContain('verdicts_unread');
  });

  it('one held verdict that cannot be read is one listing asked anew: the others stand', async () => {
    await search(THREE, { judge: [says('other_line', 'variant', 'bundle')] });
    const { orm } = (w as World).db;
    const v = schema.matchVerdict;
    // A damaged file: what is held for the first shop is no JSON any more.
    orm.run('PRAGMA ignore_check_constraints = ON');
    orm.update(v).set({ differingAttrs: sql`'{'` }).where(eq(v.relation, 'variant')).run();
    const s = await search(THREE, { judge: [says('exact')], again: true });
    expect([s.calls, s.sent]).toEqual([1, [EXACT]]);
    expect([s.says(0), s.says(1), s.says(2)]).toEqual([
      'exact model',
      'bundle model',
      'other_line model',
    ]);
    const unread = (w as World).logs.filter((l) => l.event === 'verdicts_unread');
    expect(unread).toMatchObject([{ failed: 1, error: 'SyntaxError' }]);
  });
});

describe('the clarifying question and the judge (S§5.4)', () => {
  const PAGES = [9_000, 9_100, 14_000, 14_200].map((price, i) =>
    page(EXACT, price, { variant: { Storage: i < 2 ? '1 TB' : '2 TB' } }),
  );
  it.each<[string, FakeStep[] | null, object]>([
    ['no model: it is asked', null, { ask: true }],
    [
      'the dear pair is another variant: asked',
      [says('exact', 'exact', 'variant', 'variant')],
      { ask: true },
    ],
    // No row in doubt is a side of the question: one storage is left, and nothing to choose.
    [
      'the dear pair is unknown: not asked',
      [says('exact', 'exact', 'unknown', 'unknown')],
      { ask: false, reason: 'no_open_split' },
    ],
  ])('%s', async (_, judge, clarify) => {
    expect((await search(PAGES, { judge })).clarify).toMatchObject(clarify);
  });
});

// The judge is told that condition is no part of identity (search-judge-2), so its `exact` says
// nothing of it: what keeps such a row out of a headline for new is the code's own signal.
describe('a condition stated in an option or by a title word, and the judge calls the row exact', () => {
  const odd = (title: string, condition: 'new' | 'unknown', variant: Record<string, string> = {}) =>
    page(title, 5_000, { condition, variant });
  const CONDITIONED: [string, Page][] = [
    ['option Condition: Refurbished, page new', odd(EXACT, 'new', { Condition: 'Refurbished' })],
    [
      'option Condition: Refurbished, page unknown',
      odd(EXACT, 'unknown', { Condition: 'Refurbished' }),
    ],
    ['title Newopenbox, page new', odd(`Newopenbox ${EXACT}`, 'new')],
  ];
  const ANSWERS = ['no model', 'exact', 'variant'] as const;
  it.each(CONDITIONED.flatMap(([name, one]) => ANSWERS.map((a) => [name, a, one] as const)))(
    '%s, %s: the clean row headlines',
    async (_, answer, one) => {
      // The odd row is the cheaper, so it is asked about first.
      const judge = answer === 'no model' ? null : [says(answer, 'exact')];
      const s = await search([one, page(EXACT, 9_000)], { judge });
      const relation = answer === 'no model' ? 'exact rules' : `${answer} model`;
      expect([s.says(0), s.at(0)?.condition]).toEqual([relation, one.condition]);
      expect(s.at(0)?.exclusions).toContain('condition_not_asked');
      expect(s.at(0)?.group).toBe('used');
      expect(s.headline).toBe(hostOf(1));
    },
  );

  // The rule for an option called a condition must not cost a new product its place.
  const NOT_USED: [string, string][] = [
    ['Zustand', 'Neugerät'],
    ['Condition', 'N/A'],
    ['Condition', 'Not specified'],
  ];
  it.each(NOT_USED.flatMap(([name, value]) => ANSWERS.map((a) => [name, value, a] as const)))(
    'option %s: %s, %s: takes no place from the row',
    async (name, value, answer) => {
      const judge = answer === 'no model' ? null : [says(answer, 'exact')];
      const one = odd(EXACT, 'new', { [name]: value });
      const s = await search([one, page(EXACT, 9_000)], { judge });
      expect(s.at(0)?.titleCondition).toBeNull();
      expect(s.at(0)?.exclusions).toEqual(answer === 'variant' ? ['not_exact'] : []);
      expect(s.headline).toBe(hostOf(answer === 'variant' ? 1 : 0));
    },
  );

  // A known over-reading (S§5.5), pinned: under such a name any other unknown value counts as used.
  it.each(ANSWERS)('option Condition: Original, %s: the row loses the headline', async (answer) => {
    const judge = answer === 'no model' ? null : [says(answer, 'exact')];
    const one = odd(EXACT, 'new', { Condition: 'Original' });
    const s = await search([one, page(EXACT, 9_000)], { judge });
    expect(s.at(0)).toMatchObject({ titleCondition: 'used', group: 'used' });
    expect(s.headline).toBe(hostOf(1));
  });

  // Known misses (S§5.5), pinned: no real title was read with either word, and new products say
  // both ("Pure Maple Syrup - Grade A", a garment called a CPO). To push one of those out of the
  // headline is a wrong answer too, so such a row is not set apart, whatever it really is.
  it.each([
    [`${EXACT} - Grade A`, 'no model'],
    [`${EXACT} - Grade A`, 'exact'],
    [`${EXACT} CPO`, 'no model'],
    [`${EXACT} CPO`, 'exact'],
  ] as const)('a known miss: "%s", %s, headlines a search for new', async (title, answer) => {
    const judge = answer === 'no model' ? null : [says(answer, 'exact')];
    const s = await search([odd(title, 'unknown'), page(EXACT, 9_000)], { judge });
    expect(s.at(0)).toMatchObject({ titleCondition: null, group: 'exact', exclusions: [] });
    expect(s.headline).toBe(hostOf(0));
  });
});
