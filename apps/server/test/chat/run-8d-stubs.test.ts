// P2-8d-f2: what a later turn is given of earlier calls when all of it does not fit (carried-fit.ts):
// a stub for each call at least, which names a search's first offer with its shop, then the records.
import { toolCall } from '@agentic-dasher/llm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SHORT } from '../../src/chat/carried.ts';
import {
  CARRIED_MAX_BYTES,
  CARRIED_MORE_BYTES,
  fitCarried,
  type Made,
} from '../../src/chat/carried-fit.ts';
import { quotedText } from '../../src/chat/tools/common.ts';
import { urlOf } from './harness.ts';
import { asks, type Call, PRICES, says, Talk, wordsOf } from './run-harness.ts';

const search = (query: string): Call => ['search_products', { query }];
const look = (listing: number): Call => ['get_listing', { listing_id: listing }];
const STUB = 'less than this tool gave you';
/** What a request carries at most: the records and stubs, and what is given after them (carried-more.ts). */
const MOST_BYTES = CARRIED_MAX_BYTES + CARRIED_MORE_BYTES;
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
    expect(bytes).toBeLessThanOrEqual(MOST_BYTES);
    // The newest answer has records of its own, not stubs alone.
    expect(records.slice(1).some((r) => !('cut_to_fit' in r))).toBe(true);
    expect(records.slice(0, 1 + s).every(saysShop)).toBe(true);
  });

  it.each([
    [1, 9],
    // Twenty of them fit in 16 KiB; the seven before come back in the room that is spent after it.
    [3, 27],
  ])(
    'nine answers of %i searches: the newest %i calls, each first offer with its shop',
    async (each, here) => {
      await nine(each);
      const { records, bytes } = await next();
      expect(records.map((r) => r.search_id)).toEqual(
        Array.from({ length: here }, (_, i) => 9 * each - here + i + 1),
      );
      expect(bytes).toBeLessThanOrEqual(MOST_BYTES);
      expect(records.every(saysShop)).toBe(true);
      // The newest answer's are no stubs, and what is a stub is older than what is not.
      const stubs = records.map((r) => 'cut_to_fit' in r);
      expect(stubs.slice(-each)).toEqual(Array(each).fill(false));
      expect(stubs).toEqual([...stubs].sort((a, b) => Number(b) - Number(a)));
      expect(records.map((r) => 'older_calls' in r)).toEqual(
        records.map((_, i) => i === 0 && here < 9 * each),
      );
    },
  );

  it('only the calls of the newest 20 messages, which alone take up the room', async () => {
    await nine(1, 'abcdefghijklmn');
    t.logs.length = 0;
    const { records } = await next();
    expect(records.map((r) => r.search_id)).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14]);
    // Those of an answer that is not sent are not made short, nor told as lost.
    const stubs = records.filter((r) => 'cut_to_fit' in r).length;
    expect(t.logs).toMatchObject([{ level: 'info', sent: 9, dropped: [], unpaid: [] }]);
    expect(t.logs[0]?.stubs).toHaveLength(stubs);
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
      // No judge is there in these tests, and it is said here as in the whole record.
      identity_checked_by_rules_only: true,
      headline: {
        ...{ listing_id: 1, store: expect.stringContaining('"shop-0-aaa.') },
        // Without these a model said that the search had stated no condition (live, P2-8d-f16).
        ...{ cond_then: 'new', availability_then: 'in', match: 'exact' },
      },
      // The next offer, at another shop: with one alone a model said there was no other (live, P2-8d-f2).
      other_offers: [{ listing_id: 2, store: expect.stringContaining('"shop-1-aaa.') }],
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
    await nine(1, 'abcdefgh');
    const { records } = await next();
    const store = expect.stringContaining('shop-');
    expect(records[1]).toEqual({ cut_to_fit: STUB, listing_id: 1, store });
  });

  it('of a refurbished listing, first offer or not, that it is refurbished', async () => {
    const pages = shops.map(
      (s) =>
        [
          urlOf(`${s}-z`),
          { read: { title: 'Acme Zed kettle', condition: 'refurbished' } },
        ] as const,
    );
    t.script('Acme Zed', Object.fromEntries(pages));
    await t.ask(id, 'find it', asks([search('Acme Zed')]), asks([look(1)]), says('Found.'));
    await nine(1, 'abcdefgh');
    const { records, words } = await next('Buy {listing:1} at {store:1}.');
    expect(words).toBe('Buy <listing> at <store>.');
    const store = expect.stringContaining('shop-');
    expect(records[1]).toEqual({
      cut_to_fit: STUB,
      listing_id: 1,
      store,
      cond_then: 'refurbished',
      // The search placed it among the used ones, which a look at it says too.
      searches: [
        {
          ...{ by_search: 1, looked_for: '<data name="query">"Acme Zed"</data>' },
          ...{ match: 'exact', group: 'used', started_by: 'the chat' },
        },
      ],
    });
    expect(records[0]?.headline ?? {}).toMatchObject(
      records[0]?.headline?.listing_id ? { cond_then: 'refurbished' } : { listing_id: null },
    );
  });

  /** The stub of a result, with this placeholder for its search. */
  const stubOf = (tool: string, result: object, asked = '{asked:7} is the only way to name it') =>
    SHORT[tool]?.({ ...result }, () => ({ asked_for: asked })).stub;
  const of = { listing_id: 9, store: 's.example' };
  const ordinary = {
    ...{ condition: 'new', title_condition: null },
    ...{ match: 'exact', set_apart_because: null, page_gone: false },
  };

  it('of a search that was cut, or checked by rules only, that it was, and else nothing of it', () => {
    const whole = { search_id: 7, partial: false, identity_checked_by_rules_only: false };
    const plain = { cut_to_fit: STUB, search_id: 7, headline: of, asked_for: '{asked:7}' };
    const headline = { ...of, ...ordinary };
    expect(stubOf('search_products', { ...whole, headline })).toEqual(plain);
    const cut = { ...whole, partial: true, headline };
    expect(stubOf('search_products', cut)).toEqual({ ...plain, partial: true });
    // Read off the offers, whatever the field said when the result was stored (rules-alone.test.ts).
    const byRules = { ...headline, match_decided_by: 'rules' };
    for (const stored of [true, false]) {
      const its = { ...whole, identity_checked_by_rules_only: stored };
      expect(stubOf('search_products', { ...its, headline })).toEqual(plain);
      expect(stubOf('search_products', { ...its, headline: byRules })).toEqual({
        ...plain,
        identity_checked_by_rules_only: true,
      });
    }
  });

  it('of a search that has no result that there is none, and of one without a placeholder so', () => {
    const none = 'no placeholder for this search: say what was searched for';
    expect(stubOf('search_products', { search_id: 7, no_result: true }, none)).toEqual({
      ...{ cut_to_fit: STUB, search_id: 7, no_result: true, asked_for: none },
    });
  });

  it.each<[string, object, object]>([
    ['used', { condition: 'used' }, { condition: 'used' }],
    ['of a condition nobody knows', { condition: 'unknown' }, { condition: 'unknown' }],
    [
      'refurbished by its title',
      { title_condition: 'refurbished' },
      { title_condition: 'refurbished' },
    ],
    ['another product', { match: 'accessory' }, { match: 'accessory' }],
    ['set apart', { set_apart_because: 'outlier' }, { set_apart_because: 'outlier' }],
    ['gone', { page_gone: true }, { page_gone_then: true }],
    ['ordinary', {}, {}],
  ])('of a listing that was %s so much and no more', (_, its, said) => {
    const { condition, page_gone, ...judged } = { ...ordinary, ...its };
    const own = { condition, page_gone };
    const result = {
      ...{ ...of, title: 't', ...own, watches: [] },
      last_search: { search_id: 7, group: 'exact', condition, ...judged },
    };
    // What a search made of it stands with the id of that search: it may have looked for another product.
    const { condition: is, page_gone_then: gone, ...made } = said as Record;
    const page = { ...(is && { condition: is }), ...(gone && { page_gone_then: gone }) };
    const by = (what: object) =>
      Object.keys(what).length ? { last_search: { search_id: 7, ...what } } : {};
    expect(stubOf('get_listing', result)).toEqual({
      cut_to_fit: STUB,
      ...of,
      ...page,
      ...by(made),
    });
    // As the tool names it since P2-8d-f2.
    const { page_gone: was, ...others } = result;
    const dated = { ...others, page_confirmed_gone: was };
    expect(stubOf('get_listing', dated)).toEqual(stubOf('get_listing', result));
    // Where only that search knew the condition.
    expect(stubOf('get_listing', { ...result, condition: 'new' })).toEqual({
      ...{ cut_to_fit: STUB, ...of },
      ...(gone && { page_gone_then: gone }),
      ...by({ ...(is && { condition: is }), ...made }),
    });
    // The first offer of a search the same, in a stub and where its row is cut.
    const row = { ...of, ...own, ...judged };
    const result2 = {
      search_id: 7,
      headline: { ...of, ...own },
      exact: { rows: [row], left_out: 0 },
    };
    const short = SHORT.search_products?.(result2, () => ({}));
    if (short === undefined) throw new Error('no such tool');
    const { page_gone_then: __, ...inSearch } = said as Record;
    const stub: Record = short.stub;
    expect(stub.headline).toMatchObject({ ...of, ...inSearch });
    expect(short.with([]).headline).toEqual(stub.headline);
    expect(short.with([row]).headline).toEqual({ listing_id: 9 });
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
  it('and the log says which calls, by run and step, with no word of a shop or a person', async () => {
    await nine(1);
    t.logs.length = 0;
    const { records } = await next();
    const [told, ...rest] = t.logs;
    expect(rest).toEqual([]);
    // The ordinary way of a long conversation is no warning.
    expect(told).toMatchObject({
      level: 'info',
      event: 'carried_cut',
      conversationId: id,
      sent: 9,
    });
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
      { level: 'warn', sent: 0, stubs: [], dropped: [], unpaid: expect.any(Array) },
    ]);
    expect(t.logs[0]?.unpaid).toHaveLength(3);
  });

  it('a warning where a call did not go at all, and no call in it twice', async () => {
    // Seven more than fit in 16 KiB, which the room after it brings back: nothing to warn of.
    await nine(3);
    t.logs.length = 0;
    await next();
    expect(t.logs).toMatchObject([{ level: 'info', sent: 27, dropped: [], unpaid: [] }]);
    // With queries this long that room does not hold them all either.
    id = await t.open();
    const long = 'of steel '.repeat(20).trim();
    for (const k of 'abcdefghi') await answer(THREE.map((name) => `${name} ${k} ${long}`));
    t.logs.length = 0;
    const { records: some } = await next();
    expect(t.logs).toMatchObject([{ level: 'warn', sent: some.length, unpaid: [] }]);
    expect(t.logs[0]?.dropped).toHaveLength(27 - some.length);
    expect(some.length).toBeLessThan(27);
    expect(some[0]).toHaveProperty('older_calls');
    // The same with less money: what was made short for its size and then not paid is unpaid only.
    const nanos = 700_000_000;
    const dear = { inputNanosPerMTok: nanos, outputNanosPerMTok: 5 * nanos };
    const standard = { ...PRICES.standard, ...dear, cacheWriteNanosPerMTok: 1.25 * nanos };
    t.prices = { ...PRICES, standard };
    t.logs.length = 0;
    const { records } = await next();
    const [told] = t.logs;
    const ids = [told?.shortened, told?.stubs, told?.dropped, told?.unpaid].flat() as string[];
    expect(told?.unpaid).toContainEqual(expect.any(String));
    expect(records.length).toBeGreaterThan(0);
    expect(records[0]).toHaveProperty('older_calls');
    expect(ids).toHaveLength(new Set(ids).size);
    expect(told?.level).toBe('warn');
    // Up to three seconds alone; the default five is too near to that on a busy machine.
  }, 60_000);
});

describe('whose rows give way: the newest answer\u2019s first rows, the older stubs, then the rest', () => {
  // Titles of 60 characters, shops of 18, queries of 30 and ids of 4 digits: the sizes at which the
  // rule was chosen.
  const all = (n: number) => ({ enabled: n, attempted: n, completed: n, walled: 0, timed_out: 0 });
  const coverage = {
    ...{ stores: all(24), web_search_engines: all(2), catalog: all(1), marketplaces: all(1) },
    ...{ listings_verified: 31, listings_without_verified_price: 12 },
  };
  const row = (n: number) => ({
    ...{ listing_id: 1000 + n, store: quotedText('store', `sssssssss${n % 10}.example`) },
    ...{ title: quotedText('title', 'a'.repeat(60)), condition: 'new', title_condition: null },
    ...{ availability: 'in', trust: 'unknown', match: 'exact', match_decided_by: 'model' },
    ...{ section: 'exact', set_apart_because: null },
  });
  const found = (n: number) => ({
    ...{ search_id: 1000 + n, status: 'completed', partial: false, coverage },
    headline: { ...row(n * 40), qualified_stores: 7 },
    exact: { rows: Array.from({ length: 8 }, (_, i) => row(n * 40 + i)), left_out: 0 },
  });
  const opened = (n: number) => ({
    ...{ ...row(n), page_gone: false, last_search: { search_id: 1000, group: 'exact', ...row(n) } },
    watches: Array.from({ length: n % 3 }, (_, i) => ({
      ...{ watch_id: 1000 + i, role: 'tracked', availability: 'in' },
    })),
    watches_left_out: 0,
  });
  const handles = (n: number) => ({
    asked_for: `{asked:${n}} is the only way to name what this search looked for`,
    counts: {
      ...{ shops_read: `{shops:${n}}`, shops_that_qualified: `{qualified:${n}}` },
      listings_found_other_products_included: `{found:${n}}`,
    },
  });
  /** Answers of so many searches and listings each, and what goes along of them. */
  function sentOf(shape: readonly (readonly [number, number])[]) {
    let n = 0;
    const answers = shape.map(([searches, listings], run) =>
      Array.from({ length: searches + listings }, (_, i): Made => {
        const isSearch = i < searches;
        const name = isSearch ? 'search_products' : 'get_listing';
        const args = isSearch ? { query: 'a'.repeat(30) } : { listing_id: 1000 + i };
        const id = `${1000 + run}_${i * 2 + 1}`;
        const call = toolCall(`kept_${id}`, name, JSON.stringify(args));
        const short = SHORT[name]?.(isSearch ? found(n++) : opened(i), handles);
        if (!call.argumentsParsed || !short) throw new Error('not a call');
        return { id, call, short };
      }),
    );
    const { sent, cut } = fitCarried(answers);
    const parsed = sent.map((ms) =>
      ms.flatMap((m): Record[] => (m.role === 'tool_result' ? [JSON.parse(m.content)] : [])),
    );
    expect(Buffer.byteLength(JSON.stringify(sent.flat()))).toBeLessThanOrEqual(CARRIED_MAX_BYTES);
    const newest = parsed.at(-1)?.filter((r) => r.search_id !== undefined) ?? [];
    return {
      rows: newest.map((r) => r.listings?.length ?? 'stub'),
      here: parsed.flat().length,
      dropped: cut.dropped.length,
    };
  }
  const times = (n: number, searches: number) =>
    Array.from({ length: n }, () => [searches, 0] as const);

  // Room that is left is one more row for the last call.
  it.each<[string, (readonly [number, number])[], number[], number, number]>([
    ['7 of 3 searches', times(7, 3), [3, 3, 4], 19, 21],
    ['8 of 3 searches', times(8, 3), [3, 3, 4], 19, 24],
    ['9 of 3 searches', times(9, 3), [3, 3, 4], 19, 27],
    ['5 of 3, then 3 searches and 4 listings', [...times(5, 3), [3, 4]], [3, 3, 3], 17, 22],
    // Four KiB are left to the older ones whatever the newest answer needs.
    ['5 of 3, then 3 searches and 8 listings', [...times(5, 3), [3, 8]], [1, 1, 1], 18, 26],
    // And twelve at most: with more, the newest answer has fewer rows and one more old call is here.
    ['8 of 3, then 1 search', [...times(8, 3), [1, 0]], [6], 23, 25],
  ])('answers: %s', (_, shape, rows, here, made) => {
    expect(sentOf(shape)).toEqual({ rows, here, dropped: made - here });
  });
});

describe('fitCarried, over calls of any size', () => {
  let seed = 8;
  const random = (n: number) => {
    seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;
    return seed % n;
  };
  /** A search of `rows` listings, its query and its texts of these lengths, and a title of its own. */
  const made = (n: number, rows: number, query: number, text: number, own = 0): Made => {
    const call = toolCall(`kept_1_${n}`, 'search_products', `{"query":"${'é'.repeat(query)}"}`);
    if (!call.argumentsParsed) throw new Error('not a call');
    const listings = Array.from({ length: rows }, () => ({ title: 'w'.repeat(text) }));
    return {
      id: `1_${n}`,
      call,
      short: {
        rows: listings,
        with: (kept) => ({
          ...{ n, listings: kept, left_out: rows - kept.length },
          ...(own > 0 ? { title: 'é'.repeat(own) } : {}),
        }),
        stub: { cut_to_fit: STUB, n },
      },
    };
  };

  it('stays in 16 KiB, keeps the order, and lets only the oldest go, which the first then says', () => {
    let [all, dropping, stubbed, bare] = [0, 0, 0, 0];
    for (let i = 0; i < 400; i++) {
      let n = 0;
      const [query, text] = [1 + random(200), random(200)];
      const answers = Array.from({ length: 1 + random(10) }, () =>
        Array.from({ length: random(17) }, () =>
          made(n++, random(9), random(query), text, random(4) === 0 ? random(400) : 0),
        ),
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
          rows > 0 ? 'there are more: do not call these all' : 'no row of its list is here';
        expect(r.list_is_cut).toBe(r.left_out > 0 ? words : undefined);
      }
      expect(records.filter((r) => 'cut_to_fit' in r)).toHaveLength(cut.stubs.length);
      // Made shorter is each that alone would have held more, a title of its own counted, and no other.
      const calls = answers.flat();
      const less = records.filter((r) => {
        const [, alone] = fitCarried([calls.slice(r.n, r.n + 1)]).sent.flat();
        if (alone?.role !== 'tool_result') throw new Error('no record of one call');
        const whole: Record = JSON.parse(alone.content);
        return (
          !('cut_to_fit' in r) &&
          (r.listings.length < whole.listings.length || ('title' in whole && !('title' in r)))
        );
      });
      expect(cut.shortened).toEqual(less.map((r) => `1_${r.n}`));
      // The newest answer is never without a row while an older call has more than its stub.
      const from = n - (answers.findLast((made) => made.length > 0)?.length ?? 0);
      const [older, newest] = [
        records.filter((r) => r.n < from),
        records.filter((r) => r.n >= from),
      ];
      const had = calls.slice(from).some((c) => c.short.rows.length > 0);
      if (had && !newest.some((r) => r.listings?.length > 0)) {
        bare += 1;
        expect(older.every((r) => 'cut_to_fit' in r)).toBe(true);
      }
      if (n > 0) expect(records.length).toBeGreaterThan(0);
      all += gone === 0 && cut.stubs.length === 0 ? 1 : 0;
      dropping += gone > 0 ? 1 : 0;
      stubbed += cut.stubs.length > 0 ? 1 : 0;
    }
    // Each happened, or this would show nothing.
    expect(Math.min(all, dropping, stubbed, bare)).toBeGreaterThan(20);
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

  it('no older call has more than a stub while a call of the newest answer has one', () => {
    // An older search that found nothing needs less room than a call of the newest answer does: at some
    // of these sizes what is left would hold its record and no other.
    let seen = 0;
    for (let query = 180; query < 200; query++) {
      const calls = Array.from({ length: 14 }, (_, i) => made(1 + i, 8, query, 10));
      const [older = [], newest = []] = recordsOf(fitCarried([[made(0, 0, 1, 1)], calls]).sent);
      const stubs = newest.filter((r) => 'cut_to_fit' in r).length;
      if (older.length === 0 || stubs === 0 || stubs === newest.length) continue;
      seen += 1;
      expect(older[0]).toHaveProperty('cut_to_fit');
    }
    expect(seen).toBeGreaterThan(5);
  });

  it('an answer that made no call is not the newest whose rows come first', () => {
    const [all] = fitCarried([sixteen(0, 165)]).sent;
    expect(fitCarried([sixteen(0, 165), []]).sent).toEqual([all, []]);
  });

  it('nothing at all of no calls', () => {
    const none = { shortened: [], stubs: [], dropped: [] };
    expect(fitCarried([])).toEqual({ sent: [], cut: none });
    expect(fitCarried([[]])).toEqual({ sent: [[]], cut: none });
  });
});
