// P2-J2: a row that is `exact` by the title rules alone goes to the judge and is what the judge calls
// it; with no answer, for whatever reason, the rules' `exact` stands and says so (S§5.4). Whole
// searches through the real steps and the real harness, on a scripted model. No network.
import type { RunEvent } from '@agentic-dasher/agent';
import { decideMatch, type SearchResult } from '@agentic-dasher/core';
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
import { afterEach, describe, expect, it } from 'vitest';
import { createSqliteRunStore } from '../../src/runs/index.ts';
import { createSearchModels, type ModelEndpoint } from '../../src/search/model/index.ts';
import type { StoredResult } from '../../src/search/types.ts';
import { verdictKeys } from '../../src/sweep/identity.ts';
import { hits, SEC, World } from './harness.ts';

const NAME = 'Acme NV900 SSD';
/** `exact` by the title rules alone, and `unknown`: both checked below. */
const EXACT = 'Acme NV900 SSD';
const ORDINARY = 'Acme SSD';

interface Page {
  readonly title: string;
  readonly price: number;
  readonly mpn?: string;
  readonly gtin?: string;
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
  for (const [i, { title, price, mpn, gtin, variant = {} }] of pages.entries()) {
    const identifiers = {
      ...{ brand: mpn === undefined ? null : 'Acme', sku: null, externalId: null },
      ...{ mpn: mpn ?? null, gtin: gtin ?? null },
    };
    const delayMs = i === pages.length - 1 ? (options.lastReadMs ?? 0) : 0;
    world.reads.set(urls[i] as string, [
      { delayMs, read: { title, identifiers, variant, sticker: price, condition: 'new' } },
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
    result,
    rulesOnly: stored.rulesOnly,
    calls: judge.calls.length,
    /** The titles of the first call's listings. */
    sent: titlesIn(judge.calls[0]?.request),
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
  return (JSON.parse(data) as string).split('\n').map((l) => (JSON.parse(l) as Page).title);
}
/** What a person sees of a result: every row's verdict and place, and the headline. */
const shown = (result: SearchResult) => ({
  rows: rowsOf(result).map((r) => [r.host, r.relation, r.decidedBy, r.group, r.apart, r.section]),
  headline: result.headline && [result.headline.price, result.headline.qualifiedStores],
});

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
    await search(THREE.slice(0, 1), { judge: [says('exact')] });
    const world = w as World;
    const [row] = world.db.orm.select().from(schema.matchVerdict).all();
    const [listing] = world.db.orm.select().from(schema.listing).all();
    const [store] = world.db.orm.select().from(schema.store).all();
    if (!row || !listing || !store) throw new Error('nothing stored');
    const { id: _, ...verdict } = row;
    world.db.orm
      .insert(schema.matchVerdict)
      .values({
        ...{ ...verdict, relation, decidedBy: 'person', promptVersion: null, modelId: null },
        listingFp: verdictKeys(listing, store).primary,
      })
      .run();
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

it('a row that stops being exact changes how another one stands', async () => {
  const pages = [
    page(EXACT, 2_000),
    ...[10_000, 10_100, 10_200].map((price) => page(EXACT, price)),
  ];
  const all = await search(pages, { judge: [says('exact', 'exact', 'exact', 'exact')] });
  // Three stores say the first price is too low to be true.
  expect(all.at(0)).toMatchObject({ apart: 'outlier' });
  expect(all.headline).toBe(hostOf(1));
  expect(all.result.headline?.qualifiedStores).toBe(3);
  const some = await search(pages, { judge: [says('exact', 'variant', 'variant', 'variant')] });
  // They sell something else: they are no voices any more, and it headlines.
  expect(some.at(0)).toMatchObject({ relation: 'exact', apart: null });
  expect(some.headline).toBe(hostOf(0));
  expect(some.result.headline?.qualifiedStores).toBe(1);
});
