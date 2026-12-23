// P2-8d-f2: what a later turn is given of earlier calls when all of it does not fit (carried-fit.ts):
// a stub for each call at least, which names a search's first offer with its shop, then the records.
import { toolCall } from '@agentic-dasher/llm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SHORT } from '../../src/chat/carried.ts';
import { CARRIED_MAX_BYTES, fitCarried, type Made } from '../../src/chat/carried-fit.ts';
import { urlOf } from './harness.ts';
import { asks, type Call, PRICES, says, Talk, wordsOf } from './run-harness.ts';

const search = (query: string): Call => ['search_products', { query }];
const look = (listing: number): Call => ['get_listing', { listing_id: listing }];
const STUB = 'less than this tool gave you';
const shops = Array.from({ length: 8 }, (_, i) => `shop-${i}`);

let t: Talk;
let id: number;
beforeEach(async () => {
  t = new Talk();
  id = await t.open();
});
afterEach(() => t.dispose());

/** Scripts what a search of `query` finds: eight shops, each at a page of this search's own. */
function shelf(query: string, title = `${query} kettle, black, new`): void {
  const key = (query.match(/\b\w/g) ?? []).join('').toLowerCase();
  const pages = shops.map((s) => [urlOf(`${s}-${key}`), { read: { title } }] as const);
  t.script(query, Object.fromEntries(pages));
}
/** One answer that rests on these searches, and then on these other calls. */
async function answer(queries: readonly string[], more: readonly Call[] = []): Promise<void> {
  for (const query of queries) shelf(query);
  const calls = queries.map((query) => asks([search(query)]));
  await t.ask(id, 'find them', ...calls, ...(more.length ? [asks(more)] : []), says('Found.'));
}
interface Record {
  // biome-ignore lint/suspicious/noExplicitAny: a parsed tool result, read freely by the tests
  readonly [field: string]: any;
}
/** What the next turn is given of all calls so far, each result parsed. */
async function next(reply = 'Ok.') {
  t.requests.length = 0;
  const view = await t.ask(id, 'and?', says(reply));
  const messages = t.requests[0]?.messages ?? [];
  const kept = messages.filter(
    (m) =>
      m.role === 'tool_result' || (m.role === 'assistant' && m.content[0]?.type === 'tool_call'),
  );
  return {
    words: wordsOf(view),
    records: kept.flatMap((m): Record[] =>
      m.role === 'tool_result' ? [JSON.parse(m.content)] : [],
    ),
    bytes: Buffer.byteLength(JSON.stringify(kept)),
  };
}
/** Whether a search's record says at which shop its first offer is, beside its id or in its row. */
const saysShop = ({ headline, listings = [] }: Record) =>
  typeof headline.store === 'string' ||
  listings.some((l: Record) => l.listing_id === headline.listing_id && typeof l.store === 'string');

const THREE = ['Acme Aurora', 'Acme Borealis', 'Acme Corona'];
/** Nine answers of `each` searches: with the question, the twenty messages that go along hold them. */
async function nine(each: number, turns = 'abcdefghi'): Promise<void> {
  for (const k of turns) await answer(THREE.slice(0, each).map((name) => `${name} ${k}`));
}

describe('no call goes missing where its stub fits', () => {
  it.each([
    [3, 12],
    [3, 13],
    [0, 16],
  ])('%i searches and %i listings of one answer, and the search before them', async (s, g) => {
    // Before, none of the records went along: neither this answer's nor any older one's.
    await answer(['Acme First']);
    await answer(
      THREE.slice(0, s),
      Array.from({ length: g }, (_, i) => look((i % 8) + 1)),
    );
    const { records, bytes } = await next();
    expect(records).toHaveLength(1 + s + g);
    expect(bytes).toBeLessThanOrEqual(CARRIED_MAX_BYTES);
    // The newest answer has records of its own, not stubs alone.
    expect(records.slice(1).some((r) => !('cut_to_fit' in r))).toBe(true);
    expect(records.slice(0, 1 + s).every(saysShop)).toBe(true);
  });

  it.each([1, 3])('nine answers of %i searches, each first offer with its shop', async (each) => {
    await nine(each);
    const { records, bytes } = await next();
    expect(records.map((r) => r.search_id)).toEqual(
      Array.from({ length: 9 * each }, (_, i) => i + 1),
    );
    expect(bytes).toBeLessThanOrEqual(CARRIED_MAX_BYTES);
    expect(records.every(saysShop)).toBe(true);
    // The newest answer's are no stubs, and what is a stub is older than what is not.
    const stubs = records.map((r) => 'cut_to_fit' in r);
    expect(stubs.slice(-each)).toEqual(Array(each).fill(false));
    expect(stubs).toEqual([...stubs].sort((a, b) => Number(b) - Number(a)));
    expect(records.some((r) => 'older_calls' in r)).toBe(false);
  });

  it('and all of them go as they are where they fit', async () => {
    await answer(THREE.slice(0, 2));
    const { records } = await next();
    expect(records).toHaveLength(2);
    // The shop stands in the row of the first offer and is not said twice.
    for (const r of records) {
      expect(r).not.toHaveProperty('cut_to_fit');
      expect(r.headline).not.toHaveProperty('store');
      expect(r.listings[0].listing_id).toBe(r.headline.listing_id);
      expect(r.what_this_is).toMatch(/^what a tool gave you before the reply below\./);
    }
    expect(t.logs).toEqual([]);
  });
});

describe('what a stub says', () => {
  it('of a search: its id, its first offer and that offer\u2019s shop, how it may be named', async () => {
    await nine(1);
    const { records, words } = await next('{headline:1} at {store:1}, of {asked:1}.');
    expect(records[0]).toEqual({
      cut_to_fit: STUB,
      search_id: 1,
      headline: { listing_id: 1, store: expect.stringContaining('shop-') },
      // The words of its query are typed by nobody here, and hold no number.
      asked_for: '{asked:1}',
    });
    // And its ids may be named, though no earlier answer named one.
    expect(words).toBe('<headline> at <store>, of <asked>.');
  });

  it('of a search with no offer to put first: why there is none', async () => {
    t.script('Acme None', {});
    await t.ask(id, 'find it', asks([search('Acme None')]), says('None.'));
    await nine(1, 'abcdefgh');
    const { records } = await next();
    const { none_because: why } = records[0]?.headline ?? {};
    expect(why).toEqual(expect.any(String));
    expect(records[0]).toMatchObject({ cut_to_fit: STUB, headline: { listing_id: null } });
  });

  it('of a listing: its id and shop', async () => {
    await answer(['Acme First'], [look(1)]);
    await nine(3, 'abcdefgh');
    const { records } = await next();
    const store = expect.stringContaining('shop-');
    expect(records[1]).toEqual({ cut_to_fit: STUB, listing_id: 1, store });
  });

  it('of a watch list: that it was cut, or that there was no watch where there was none', () => {
    const stub = (result: object) => SHORT.list_watches?.({ ...result }, () => ({})).stub;
    expect(stub({ watches: [{ watch_id: 1, status: 'active' }], left_out: 0 })).toEqual({
      cut_to_fit: STUB,
    });
    expect(stub({ watches: [], left_out: 2 })).toEqual({ cut_to_fit: STUB });
    // Of an empty list nothing was cut, and saying so would be false.
    expect(stub({ watches: [], left_out: 0 })).toEqual({ watches_then: 'none' });
  });

  it('no price, no time and no figure but the ids', async () => {
    await answer(['Acme First'], [['list_watches', {}], look(1)]);
    await nine(1);
    const { records } = await next();
    const stubs = records.filter((r) => 'cut_to_fit' in r);
    expect(stubs.length).toBeGreaterThan(3);
    for (const stub of stubs) {
      JSON.stringify(stub, (key, value) => {
        expect(key).not.toMatch(/price|target|minor|currency|_at$|as_of|count|qualified|left_out/);
        if (typeof value === 'number') expect(key).toMatch(/^(?:search|listing)_id$/);
        // The host is the shop's own name.
        if (typeof value === 'string' && key !== 'store') {
          expect(value.replace(/^\{asked:\d+\}$/, '')).not.toMatch(/\p{N}/u);
        }
        return value;
      });
    }
  });
});

describe('what is cut is told, to the model and to the log', () => {
  it('a record with no row left says that none of its list is here', async () => {
    await nine(3);
    const { records } = await next();
    const last = records.at(-1);
    expect(last).toMatchObject({ listings: [], left_out: 8 });
    expect(last?.list_is_cut).toBe('none of its list is here');
  });

  it('and the log says which calls, by run and step, with no word of a shop or a person', async () => {
    await nine(1);
    t.logs.length = 0;
    const { records } = await next();
    const [told, ...rest] = t.logs;
    expect(rest).toEqual([]);
    expect(told).toMatchObject({ event: 'carried_cut', conversationId: id, sent: 9 });
    const stubs = records.filter((r) => 'cut_to_fit' in r).length;
    expect(told?.stubs).toHaveLength(stubs);
    expect([told?.dropped, told?.unpaid]).toEqual([[], []]);
    for (const ids of [told?.stubs, told?.shortened] as string[][]) {
      for (const one of ids) expect(one).toMatch(/^\d+_\d+$/);
    }
    expect(JSON.stringify(told)).not.toMatch(/shop|Acme|kettle|find/);
  });

  it('also of what the money did not cover', async () => {
    await answer(THREE);
    const nanos = 1_200_000_000;
    const dear = { inputNanosPerMTok: nanos, outputNanosPerMTok: 5 * nanos };
    const standard = { ...PRICES.standard, ...dear, cacheWriteNanosPerMTok: 1.25 * nanos };
    t.prices = { ...PRICES, standard };
    const { records } = await next();
    expect(records).toEqual([]);
    expect(t.logs).toMatchObject([
      { event: 'carried_cut', sent: 0, stubs: [], dropped: [], unpaid: expect.any(Array) },
    ]);
    expect(t.logs[0]?.unpaid).toHaveLength(3);
  });
});

describe('fitCarried, over calls of any size', () => {
  let seed = 8;
  const random = (n: number) => {
    seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;
    return seed % n;
  };
  /** A search of `rows` listings, its query and its texts of these lengths. */
  const made = (n: number, rows: number, query: number, text: number): Made => {
    const call = toolCall(`kept_1_${n}`, 'search_products', `{"query":"${'é'.repeat(query)}"}`);
    if (!call.argumentsParsed) throw new Error('not a call');
    const listings = Array.from({ length: rows }, () => ({ title: 'w'.repeat(text) }));
    return {
      id: `1_${n}`,
      call,
      short: {
        rows: listings,
        with: (kept) => ({ n, listings: kept, left_out: rows - kept.length }),
        stub: { cut_to_fit: STUB, n },
      },
    };
  };

  it('stays in 16 KiB, keeps the order, and lets only the oldest go, which the first then says', () => {
    let [all, dropping, stubbed] = [0, 0, 0];
    for (let i = 0; i < 400; i++) {
      let n = 0;
      const [query, text] = [1 + random(200), random(200)];
      const answers = Array.from({ length: 1 + random(10) }, () =>
        Array.from({ length: random(17) }, () => made(n++, random(9), random(query), text)),
      );
      const { sent, cut } = fitCarried(answers);
      const bytes = sent.reduce((sum, m) => sum + Buffer.byteLength(JSON.stringify(m)), 0);
      const empty = sent.filter((m) => m.length === 0).length;
      expect(bytes - 2 * empty).toBeLessThanOrEqual(CARRIED_MAX_BYTES);
      const records: Record[] = sent
        .flat()
        .flatMap((m) => (m.role === 'tool_result' ? [JSON.parse(m.content)] : []));
      const gone = cut.dropped.length;
      expect(records.map((r) => r.n)).toEqual(Array.from({ length: n - gone }, (_, k) => gone + k));
      expect(records.map((r) => 'older_calls' in r)).toEqual(
        records.map((_, k) => gone > 0 && k === 0),
      );
      for (const r of records) {
        const rows = r.listings?.length ?? 0;
        const words =
          rows > 0 ? 'there are more: do not call these all' : 'none of its list is here';
        expect(r.list_is_cut).toBe(r.left_out > 0 ? words : undefined);
      }
      expect(records.filter((r) => 'cut_to_fit' in r)).toHaveLength(cut.stubs.length);
      if (n > 0) expect(records.length).toBeGreaterThan(0);
      all += gone === 0 && cut.stubs.length === 0 ? 1 : 0;
      dropping += gone > 0 ? 1 : 0;
      stubbed += cut.stubs.length > 0 ? 1 : 0;
    }
    // Each happened, or this would show nothing.
    expect(Math.min(all, dropping, stubbed)).toBeGreaterThan(20);
  });

  const recordsOf = (all: ReturnType<typeof fitCarried>['sent']): Record[][] =>
    all.map((ms) => ms.flatMap((m) => (m.role === 'tool_result' ? [JSON.parse(m.content)] : [])));
  const sixteen = (from: number, query: number) =>
    Array.from({ length: 16 }, (_, i) => made(from + i, 8, query, 40));

  it('the newest answer may take more than the share of the older ones, and its last calls go whole', () => {
    // Its sixteen stubs fill nearly all of the 16 KiB: there is room for one record more.
    const { sent, cut } = fitCarried([sixteen(0, 165)]);
    const [records = []] = recordsOf(sent);
    expect([records.length, cut.dropped]).toEqual([16, []]);
    const stubs = records.map((r) => 'cut_to_fit' in r);
    expect([stubs[0], stubs.at(-1)]).toEqual([true, false]);
  });

  it('the older ones leave the newest room for a record of its own', () => {
    const { sent, cut } = fitCarried([sixteen(0, 160), [made(16, 8, 160, 40)]]);
    const [older = [], newest = []] = recordsOf(sent);
    expect(cut.dropped.length).toBeGreaterThan(0);
    expect(older.length + cut.dropped.length).toBe(16);
    expect(newest[0]?.listings.length).toBeGreaterThan(0);
  });

  it('nothing at all of no calls', () => {
    const none = { shortened: [], stubs: [], dropped: [] };
    expect(fitCarried([])).toEqual({ sent: [], cut: none });
    expect(fitCarried([[]])).toEqual({ sent: [[]], cut: none });
  });
});
