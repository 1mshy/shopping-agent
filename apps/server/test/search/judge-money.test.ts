// The judge's batch against the money left (S§5.6, P2-M1 fix round 3): cut from its end until the
// call fits, so that opened rows never cost an ordinary row the judge it would have had. Through
// the real steps and the real harness, on a scripted model. "Uncut" below is the step without this
// cut: it is told that every call can be paid for, and the harness's own gate still decides.
import { Run, type RunEvent } from '@agentic-dasher/agent';
import { schema } from '@agentic-dasher/db';
import { EndpointKey, type WireAdapter } from '@agentic-dasher/llm';
import { fakeReply } from '@agentic-dasher/llm/testing';
import {
  type EndpointPriceCard,
  type EndpointPrices,
  UNKNOWN_CAPABILITIES,
} from '@agentic-dasher/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decideMatch as mainDecides } from '../../../../packages/core/test/matching/main/match.ts';
import { createSqliteRunStore } from '../../src/runs/index.ts';
import { createSearchModels, type ModelEndpoint } from '../../src/search/model/index.ts';
import type { JudgeListing, StoredResult } from '../../src/search/types.ts';
import { hits, SEC, World } from './harness.ts';

const NAME = 'WD_BLACK SN850X 2 TB NVMe SSD';
const TITLES = {
  ordinary: 'WD_BLACK NVMe SSD 2TB',
  takenBack: 'WD_BLACK SN850 2TB NVMe SSD',
  opened: 'WD_BLACK SN850X WDS200T2X0E - SSD - 2 TB',
} as const;
type Kind = keyof typeof TITLES;
const WORDS =
  'alder birch cedar dogwood elm fir ginkgo hazel ivy juniper katsura larch maple nutmeg oak'.split(
    ' ',
  );
/** Brings a title to about 250 characters. */
const LONG = ' solid state drive for desktop and laptop computers with fast storage'.repeat(3);
/** Past the 300-character cut, in a script of three bytes a character. */
const WIDE = ` ${'固態硬碟'.repeat(80)}`;

/** A title of its own for each place, so a request says which rows it holds. */
const title = (kind: Kind, place: number, tail = '') => `${TITLES[kind]} - ${WORDS[place]}${tail}`;
/** `opened` rows read first, then the ordinary ones. */
const mix = (ordinary: number, opened: number, tail = '') =>
  Array.from({ length: opened + ordinary }, (_, i) =>
    title(i < opened ? 'opened' : 'ordinary', i, tail),
  );

/** USD for a million tokens in and out, cache writes at 1.25 times the input price. */
const card = (input: number, output: number) => ({
  inputNanosPerMTok: Math.round(input * 1e9),
  outputNanosPerMTok: Math.round(output * 1e9),
  cacheReadNanosPerMTok: Math.round(input * 1e8),
  cacheWriteNanosPerMTok: Math.round(input * 1.25e9),
});
const usd = (input: number, output: number): EndpointPrices => ({
  currency: 'USD',
  standard: card(input, output),
  longPrompt: null,
});

const PLAN = JSON.stringify({
  intent: {
    ...{ kind: 'exact', name: NAME, brand: null, model: null, mustHave: [], substitutes: [] },
    ...{ conditions: ['new'], packQuantity: null, fulfilment: ['delivery', 'pickup'] },
  },
  queries: [NAME, `${NAME} buy`, `${NAME} Canada`],
});

interface Line {
  readonly id: string;
  readonly title: string;
}
/** A judge that calls every listing `exact`, and what it was asked, one entry a call. */
function judgeAdapter() {
  const asked: Line[][] = [];
  const adapter: WireAdapter = {
    wire: 'anthropic_messages',
    call: async (_, request) => {
      const text = request.messages
        .flatMap((m) => (m.role === 'user' ? m.content : []))
        .map((p) => (p.type === 'text' ? p.text : ''))
        .join('');
      const data = /<data name="listings">(.*)<\/data>/.exec(text)?.[1];
      if (data === undefined) throw new Error('no listings in the request');
      const lines = (JSON.parse(data) as string).split('\n').map((l) => JSON.parse(l) as Line);
      asked.push(lines);
      const items = lines.map(({ id }) => ({
        ...{ id, relation: 'exact', differingAttrs: [], reason: 'the title names it' },
      }));
      return { ok: true, reply: fakeReply(JSON.stringify({ items })) };
    },
  };
  return { adapter, asked };
}

/** A planner whose one answer is billed at this usage. */
function plannerAdapter(input: number, output: number): WireAdapter {
  const usage = {
    'gen_ai.usage.input_tokens': input,
    'gen_ai.usage.cache_read.input_tokens': 0,
    'gen_ai.usage.cache_write.input_tokens': 0,
    'gen_ai.usage.output_tokens': output,
    'gen_ai.usage.reasoning.output_tokens': 0,
  };
  return {
    wire: 'anthropic_messages',
    call: async () => ({ ok: true, reply: fakeReply(PLAN, { usage }) }),
  };
}

function endpointOf(
  role: 'planner' | 'judge',
  adapter: WireAdapter,
  prices: EndpointPrices | null,
  schemaOutput = true,
): ModelEndpoint {
  return {
    ...{ adapter, role, prices, pricesIncomplete: false },
    endpoint: {
      baseUrl: 'https://api.example.test/v1',
      model: 'fake-model',
      key: new EndpointKey('sk-test-secret-key-0123456789'),
      capabilities: {
        ...UNKNOWN_CAPABILITIES,
        ...(schemaOutput ? { supportsJsonSchema: 'yes', supportsStrictMode: 'yes' } : {}),
      },
    },
    breaker: { isOpen: () => false, recordSuccess: () => {}, recordFailure: () => {} },
  };
}

interface Planner {
  readonly prices: EndpointPrices;
  readonly input: number;
  readonly output: number;
}

let w: World | undefined;
afterEach(() => {
  vi.restoreAllMocks();
  w?.dispose();
  w = undefined;
});

/** The step as it was before the money cut. */
async function uncut<T>(work: () => Promise<T>): Promise<T> {
  const spy = vi.spyOn(Run.prototype, 'affords').mockReturnValue(true);
  try {
    return await work();
  } finally {
    spy.mockRestore();
  }
}

const modelsOn = (
  world: World,
  judge: ModelEndpoint,
  planner: ModelEndpoint | null,
  events: RunEvent[],
) =>
  createSearchModels({
    db: world.db,
    store: createSqliteRunStore({ db: world.db, now: world.clock.now, timers: world.timers }),
    endpointFor: (role) => (role === 'judge' ? judge : planner),
    now: world.clock.now,
    timers: world.timers,
    log: (record) => world.logs.push(record),
    onEvent: (_, event) => events.push(event),
  });

/** A whole search that reads one listing a shop, in this order. */
async function search(titles: readonly string[], prices: EndpointPrices, planner?: Planner) {
  w?.dispose();
  const world = new World();
  w = world;
  const urls = titles.map((_, i) => `https://shop-${i}.example.ca/products/x`);
  for (const [i, url] of urls.entries()) {
    world.reads.set(url, [
      { read: { title: titles[i] as string, sticker: 20_000 + i, condition: 'new' } },
    ]);
  }
  world.webAnswers.set(NAME, { outcome: { hits: hits('searxng:duckduckgo', ...urls) } });
  const { adapter, asked } = judgeAdapter();
  const events: RunEvent[] = [];
  const service = world.build({
    modelsFor: modelsOn(
      world,
      endpointOf('judge', adapter, prices),
      planner
        ? endpointOf('planner', plannerAdapter(planner.input, planner.output), planner.prices)
        : null,
      events,
    ),
  });
  const started = service.start({ input: NAME, origin: 'user' });
  if (!started.ok) throw new Error('not started');
  await world.finish(started.searchRunId);
  const run = world.run(started.searchRunId);
  const stored = run?.result as StoredResult;
  if (stored.kind !== 'ranked') throw new Error(`not ranked: ${stored.kind}`);
  const { groups, apart } = stored.result;
  const rows = [...groups.exact, ...groups.substitute, ...groups.used, ...apart];
  return {
    /** The titles of each call to the judge. */
    asked: asked.map((lines) => lines.map((l) => l.title)),
    /** How a row ended, by its place in the read order. */
    row: (place: number) => rows.find((r) => r.host === `shop-${place}.example.ca`),
    hits: events.flatMap((e) => (e.type === 'budget_hit' ? [e.budget] : [])),
    /** All that is kept of the search. */
    record: {
      result: run?.result,
      coverage: run?.coverage,
      runs: world.db.orm.select().from(schema.run).all(),
      steps: world.db.orm.select().from(schema.runStep).all(),
      logs: world.logs,
      events,
    },
  };
}

it('the rows are what their names say: main leaves one undecided and rejects the other', () => {
  const relation = (kind: Kind, tail: string) =>
    mainDecides({
      asked: {
        ...{ name: NAME, brand: null, model: null, mpn: null, gtin: null },
        ...{ mustHave: [], packQuantity: null },
      },
      listing: {
        ...{ title: title(kind, 0, tail), brand: null, mpn: null, gtin: null },
        ...{ variant: {}, url: null },
      },
    }).relation;
  for (const tail of ['', LONG, WIDE]) {
    expect([relation('ordinary', tail), relation('opened', tail)]).toEqual([
      'unknown',
      'other_model',
    ]);
  }
});

describe('a batch the money left does not cover is cut from its end', () => {
  it.each([
    ['(a) 1.1 and 5.5, ordinary titles', usd(1.1, 5.5), ''],
    ['(b) 0.9 and 4.5, long titles', usd(0.9, 4.5), LONG],
    ['(b) 1 and 5, long titles', usd(1, 5), LONG],
  ])('%s: the ordinary row is judged, with the opened rows that fit', async (_, prices, tail) => {
    const titles = mix(1, 14, tail);
    // The judge's order: the ordinary row, read last, then the opened ones.
    const order = [titles[14] as string, ...titles.slice(0, 14)];
    const now = await search(titles, prices);
    expect(now.asked).toHaveLength(1);
    const sent = now.asked[0] as string[];
    expect(sent).toEqual(order.slice(0, sent.length));
    expect(sent.length).toBeLessThan(15);
    expect(now.row(14)).toMatchObject({ relation: 'exact', decidedBy: 'model' });
    // An opened row that was cut is left as it was.
    expect(now.row(13)).toMatchObject({ relation: 'unknown', decidedBy: 'rules' });
    expect(now.hits).toEqual([]);
    expect(now.record.logs.filter((l) => l.event === 'judge_batch_cut')).toMatchObject([
      { asked: 15, sent: sent.length },
    ]);
    // Not one row fewer than the harness would have let through.
    const more = await uncut(() => search(order.slice(0, sent.length + 1), prices));
    expect([more.asked, more.hits]).toEqual([[], ['spend']]);
  });

  it.each([
    ['ordinary titles', ''],
    ['titles past the 300-character cut', WIDE],
  ])('(c) 0.1 and 0.5, %s: all 15 rows, the request as it was', async (_, tail) => {
    const titles = mix(1, 14, tail);
    const now = await search(titles, usd(0.1, 0.5));
    expect(now.asked.map((a) => a.length)).toEqual([15]);
    const before = await uncut(() => search(titles, usd(0.1, 0.5)));
    expect(now.record).toEqual(before.record);
  });

  it('(d) not one row fits: no call, and the record is the one it was', async () => {
    const titles = mix(1, 14);
    const now = await search(titles, usd(2, 10));
    expect([now.asked, now.hits]).toEqual([[], ['spend']]);
    expect(now.record.coverage).toMatchObject({ modelSteps: [{ step: 'judge', ended: 'failed' }] });
    expect(now.record.logs.filter((l) => l.step === 'judge')).toMatchObject([
      { event: 'model_step_absent', code: 'no_reply:budget_spend' },
    ]);
    const before = await uncut(() => search(titles, usd(2, 10)));
    expect(now.record).toEqual(before.record);
  });

  it('(e) what the planner spent is gone: the cut goes by the money left, not by the cap', async () => {
    const titles = mix(1, 14);
    const order = [titles[14] as string, ...titles.slice(0, 14)];
    expect((await search(titles, usd(0.5, 2.5))).asked.map((a) => a.length)).toEqual([15]);
    // USD 0.016 of the 0.03 on the planner's answer.
    const planner = { prices: usd(0.5, 8), input: 100, output: 2_000 };
    const now = await search(titles, usd(0.5, 2.5), planner);
    expect(now.asked).toHaveLength(1);
    const sent = now.asked[0] as string[];
    expect(sent).toEqual(order.slice(0, sent.length));
    expect(sent.length).toBeLessThan(15);
    expect(now.row(14)).toMatchObject({ relation: 'exact', decidedBy: 'model' });
    const more = await uncut(() => search(order.slice(0, sent.length + 1), usd(0.5, 2.5), planner));
    expect([more.asked, more.hits]).toEqual([[], ['spend']]);
  });
});

describe('(f) on random prices, rows and titles', () => {
  it.each([1, 2, 3, 4])(
    "main's rows are judged whenever main's own batch could be paid for (seed %i)",
    async (seed) => {
      // A small generator with a fixed seed (mulberry32), so a failure can be repeated.
      let state = seed;
      const random = () => {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
      };
      const below = (n: number) => Math.floor(random() * n);
      const world = new World();
      w = world;
      // One stored listing a place, and the search the steps are run for.
      const urls = WORDS.map((_, i) => `https://shop-${i}.example.ca/products/x`);
      for (const url of urls) world.reads.set(url, [{ read: { title: 'x', sticker: 20_000 } }]);
      world.webAnswers.set(NAME, { outcome: { hits: hits('searxng:duckduckgo', ...urls) } });
      const started = world.build().start({ input: NAME, origin: 'user' });
      if (!started.ok) throw new Error('not started');
      const { searchRunId } = started;
      await world.finish(searchRunId);
      const ids = world.db.orm
        .select()
        .from(schema.listing)
        .all()
        .map((l) => l.id);
      expect(ids).toHaveLength(15);

      /** Mostly near the price at which `bytes` of rows take the `usdLeft`, else any. */
      const randomCard = (usdLeft: number, bytes: number) => {
        const ratio = 3 + 2.5 * random();
        const near = (usdLeft * 1e6) / ((5_000 + bytes) * 1.25 + 4_096 * ratio);
        const input = random() < 0.8 ? near * (0.85 + 0.5 * random()) : 0.1 * 20 ** random();
        return card(input, input * ratio);
      };
      /** Only the standard card can lack a price. */
      const standardCard = (usdLeft: number, bytes: number): EndpointPriceCard => {
        const whole = randomCard(usdLeft, bytes);
        const lacks = random();
        if (lacks < 0.04) return { ...whole, inputNanosPerMTok: null };
        return lacks < 0.08 ? { ...whole, outputNanosPerMTok: null } : whole;
      };
      const randomPrices = (usdLeft: number, bytes: number): EndpointPrices | null =>
        random() < 0.05
          ? null
          : {
              currency: random() < 0.05 ? 'EUR' : 'USD',
              standard: standardCard(usdLeft, bytes),
              longPrompt:
                random() < 0.6
                  ? null
                  : { aboveInputTokens: 4_000 + below(6_000), card: randomCard(usdLeft, bytes) },
            };

      const seen = { cut: 0, whole: 0, none: 0, mainOnly: 0 };
      for (let round = 0; round < 60; round++) {
        const schemaOutput = random() < 0.7;
        const planner =
          random() < 0.6
            ? null
            : { prices: usd(0.5, 5), input: below(22_000), output: below(2_500) };
        const ordinary = random() < 0.6 ? 1 + below(4) : below(16);
        const listings = ids.slice(0, Math.max(ordinary, 1 + below(15))).map(
          (listingId, i): JudgeListing => ({
            listingId,
            title: title(
              i < ordinary ? 'ordinary' : 'opened',
              i,
              [LONG, WIDE, '', '', ''][below(5)],
            ),
            ...{ brand: null, mpn: null, gtin: null, variant: {} },
          }),
        );
        const usdLeft =
          0.03 - (planner === null ? 0 : (planner.input * 0.5 + planner.output * 5) / 1e6);
        const some = listings.slice(0, 1 + below(listings.length));
        const bytes = some.reduce(
          (sum, l) => sum + Buffer.byteLength(l.title.slice(0, 300)) + 90,
          0,
        );
        const prices = randomPrices(usdLeft, bytes);
        /** The judge step on these rows, after the planner's call if there is one. */
        const judge = async (rows: readonly JudgeListing[]) => {
          world.db.orm.delete(schema.matchVerdict).run();
          const { adapter, asked } = judgeAdapter();
          const events: RunEvent[] = [];
          const steps = modelsOn(
            world,
            endpointOf('judge', adapter, prices, schemaOutput),
            planner &&
              endpointOf('planner', plannerAdapter(planner.input, planner.output), planner.prices),
            events,
          )({
            ...{ searchRunId, profileId: 1, cancelled: new AbortController().signal },
            deadline: world.clock.ms + 30 * SEC,
          });
          const signal = new AbortController().signal;
          const deadline = world.clock.ms + 30 * SEC;
          await steps.interpret?.({
            text: NAME,
            market: { country: 'CA', currency: 'CAD', language: 'en' },
            ...{ signal, deadline },
          });
          await steps.judge?.({
            ...{ intent: world.intent(searchRunId), listings: rows, signal, deadline },
          });
          await steps.end?.('completed');
          expect(asked.length).toBeLessThanOrEqual(1);
          return {
            sent: asked[0] ?? [],
            refused: events.some((e) => e.type === 'budget_hit' && e.budget === 'spend'),
          };
        };
        const label = `round ${round}: ${ordinary} of ${listings.length}, ${JSON.stringify({ prices, planner })}`;
        const now = await judge(listings);
        // Main's batch, under main's rule.
        const main = await uncut(() => judge(listings.slice(0, ordinary)));
        expect(now.sent.slice(0, main.sent.length), label).toEqual(main.sent);
        const n = now.sent.length;
        if (n === 0) {
          // Nothing shorter could have been sent either.
          for (let k = 1; k <= listings.length; k++) {
            const shorter = await uncut(() => judge(listings.slice(0, k)));
            expect(shorter.sent, `${label}, ${k} rows`).toEqual([]);
          }
          seen.none += 1;
        } else {
          expect(now.refused, label).toBe(false);
          if (n < listings.length) {
            const longer = await uncut(() => judge(listings.slice(0, n + 1)));
            expect(longer.sent.length, label).toBeLessThanOrEqual(n);
          }
          seen[n < listings.length ? 'cut' : 'whole'] += 1;
          const before = await uncut(() => judge(listings));
          if (main.sent.length > 0 && before.sent.length === 0) seen.mainOnly += 1;
        }
      }
      // Every outcome came up, the one this rule is for included.
      expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(0);
    },
    30_000,
  );
});
