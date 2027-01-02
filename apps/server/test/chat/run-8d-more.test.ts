// P2-8d-f5: what a later turn is given of earlier calls beyond their records and stubs, from a room of
// its own (carried-more.ts): what every search made of a listing looked at, calls that did not fit even
// as stubs, further offers of a search that is a stub. It takes nothing from the records and stubs.
import { type Message, toolCall } from '@agentic-dasher/llm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { asOfNow, SHORT } from '../../src/chat/carried.ts';
import {
  CARRIED_MAX_BYTES,
  CARRIED_MORE_BYTES,
  CARRIED_RESULT_MAX_BYTES,
  type Carried,
  fitCarried,
  type Made,
} from '../../src/chat/carried-fit.ts';
import { withFacts, withMore } from '../../src/chat/carried-more.ts';
import { noteBytes } from '../../src/chat/untold.ts';
import { urlOf } from './harness.ts';
import { asks, type Call, PRICES, says, Talk } from './run-harness.ts';

interface Record {
  // biome-ignore lint/suspicious/noExplicitAny: a parsed tool result, read freely by the tests
  readonly [field: string]: any;
}
const search = (query: string): Call => ['search_products', { query }];
const look = (listing: number): Call => ['get_listing', { listing_id: listing }];
const quoted = (name: string, text: string) =>
  `<data name="${name}">${JSON.stringify(text)}</data>`;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

const parsedOf = (messages: readonly Message[]) =>
  messages.flatMap((m): [string, Record][] =>
    m.role === 'tool_result' ? [[m.callId, JSON.parse(m.content)]] : [],
  );

/** A row of a search as the tool gives it, of one that a model judged. */
const row = (n: number, its: object = {}) => ({
  ...{
    listing_id: n,
    store: quoted('store', `s${n}.example`),
    title: quoted('title', `Acme ${n}`),
  },
  ...{ condition: 'new', title_condition: null, availability: 'in', trust: 'unknown' },
  ...{
    match: 'exact',
    match_decided_by: 'model',
    section: 'ranked',
    set_apart_because: null,
    ...its,
  },
});
const found = (id: number, rows: readonly Record[]) => ({
  ...{ search_id: id, status: 'completed', partial: false },
  headline: rows[0] ? { ...rows[0], qualified_stores: 3 } : null,
  exact: { rows, left_out: 0 },
});
const judged = (id: number, its: object = {}) => ({
  ...{ by_search: id, looked_for: quoted('query', `Acme ${id}`) },
  ...{ match: 'exact', match_decided_by: 'rules', ...its },
});
/** A look at a listing as the tool gives it since P2-8d-f5, the newest search first. */
const looked = (
  n: number,
  searches: readonly Record[],
  its: object = {},
  titleCondition: string | null = null,
) => ({
  ...{ no_page_was_read: 'x', listing_id: n, store: quoted('store', `s${n}.example`) },
  ...{ title: quoted('title', `Acme ${n}`), condition_when_read: 'new', condition_read_at: 't' },
  ...{ trust: 'unknown', currency: 'CAD', page_confirmed_gone: false },
  last_search: searches[0] && {
    ...{ search_id: searches[0].by_search, price: null, trust: 'unknown' },
    title_condition: titleCondition,
    ...{ availability_when_read: 'in', availability_read_at: 't' },
  },
  ...{ searches, a_match_is: 'x', watches: [], watches_left_out: 0, ...its },
});
/** One call of an answer; `id`: its answer and its place there. */
function made(id: string, result: Record, named: readonly number[] = [], query = 30): Made {
  const name = result.search_id === undefined ? 'get_listing' : 'search_products';
  const args = name === 'get_listing' ? { listing_id: 1 } : { query: 'q'.repeat(query) };
  const call = toolCall(`kept_${id}`, name, JSON.stringify(args));
  const handles = (n: number) => ({ asked_for: `{asked:${n}} is the only way to name it` });
  const short = SHORT[name]?.(result, handles, new Set(named));
  if (!call.argumentsParsed || !short) throw new Error('not a call');
  return { id, call, short };
}
/** The records and stubs of these answers, and what they are given beyond them. */
function given(
  answers: readonly (readonly Made[])[],
  untold: (c: Carried) => string | null = () => null,
  limit?: number,
) {
  const { sent, cut } = fitCarried(answers, limit);
  const base: Carried = new Map(sent.flatMap((m, i) => (m.length ? [[i, m] as const] : [])));
  const all = answers.map((calls, id) => ({ id, made: calls }));
  const { cut: cutMore, calls } = withMore(all, base, cut, untold);
  const more = { cut: cutMore, calls: withFacts(answers.flat(), calls, untold(calls)) };
  const flat = (calls: Carried) => [...calls.values()].flat();
  return {
    ...{ base, cut, more },
    was: new Map(parsedOf(flat(base))),
    now: new Map(parsedOf(flat(more.calls))),
    // Of what `withMore` gives. The facts after it take what is left of the 20 KiB, as the list does.
    added: bytes(flat(calls)) - bytes(flat(base)),
    // As the transcript counts them, answer by answer: past the bound it leaves out the oldest answer's.
    total: [...more.calls.values()].reduce((n, those) => n + bytes(those), 0),
  };
}

/** The same without who started each search (P2-8d-f27), which is given after everything else. */
const unmarked = (records: readonly Record[]): Record[] =>
  JSON.parse(JSON.stringify(records).replaceAll(',"started_by":"the chat"', ''));

/** A record without the facts that go in last (`withFacts`), which may only be added to what `was` there. */
function withoutFacts(now: Record, was: Record): Record {
  const {
    availability_then: stock,
    availability_read_at: at,
    headline,
    last_search,
    ...rest
  } = now;
  const added = Object.keys(headline ?? {}).filter((k) => !(k in (was.headline ?? {})));
  for (const k of added)
    expect(['condition', 'cond_then', 'availability_then', 'match']).toContain(k);
  expect(stock === undefined).toBe(at === undefined);
  // The stock of a look stood under its newest search, and is said once.
  const read = stock === undefined ? last_search : { ...last_search, availability_then: stock };
  return {
    ...rest,
    ...(last_search !== undefined && { last_search: read }),
    ...(headline !== undefined && {
      headline:
        headline &&
        Object.fromEntries(Object.entries(headline).filter(([k]) => !added.includes(k))),
    }),
  };
}

describe('withMore, over calls of any size', () => {
  let seed = 5;
  const random = (n: number) => {
    seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  };
  const some = <T>(all: readonly T[]) => all[random(all.length)] as T;

  it('changes nothing that is sent already, and spends four KiB at most', () => {
    const seen = { looks: 0, titles: 0, back: 0, notAll: 0, offers: 0, none: 0, full: 0 };
    for (let i = 0; i < 300; i++) {
      let n = 0;
      const named = Array.from({ length: random(5) }, () => 1 + random(60));
      const answers = Array.from({ length: 1 + random(10) }, (_, a) =>
        Array.from({ length: random(8) }, (_, c) => {
          n += 1;
          const match = () => some(['exact', 'exact', 'other_model', 'accessory_or_part']);
          const rows = Array.from({ length: random(9) }, () =>
            row(1 + random(60), { match: match(), section: some(['ranked', 'unpriced']) }),
          );
          const searches = Array.from({ length: 1 + random(4) }, (_, s) =>
            judged(n - s, { match: match(), ...(random(5) ? {} : { section: 'unpriced' }) }),
          );
          const title = some([null, 'refurbished']);
          const result = random(3) ? found(n, rows) : looked(1 + random(60), searches, {}, title);
          return made(`${a}_${c}`, result, named, 1 + random(300));
        }),
      );
      const { base, cut, more, was, now, added } = given(answers);
      const ids = answers.flat().map((m) => m.id);

      // Every record and stub stands as it was, but for what is added to it and, of a look, where the
      // verdict of the newest search stands.
      for (const [callId, before] of was) {
        const plain = withoutFacts(now.get(callId) ?? {}, before);
        const { other_offers, searches, searches_left_out: _, ...after } = plain;
        const { older_calls: __, last_search: then, ...rest } = before;
        const { older_calls: ___, last_search: read, ...same } = after;
        expect(same).toEqual(rest);
        if (searches === undefined) expect(read).toEqual(then);
        else {
          const own = searches.find((s: Record) => s.by_search === then?.search_id);
          if (then) expect(own?.match).toBe(then.match ?? 'exact');
          if ('cut_to_fit' in before) {
            const { match: ____, set_apart_because: _____, ...page } = then ?? {};
            expect(read).toEqual(then && page);
            seen.titles += read?.title_condition ? 1 : 0;
          } else {
            const { search_id, title_condition, availability_then, trust } = then;
            expect(read).toEqual({ search_id, title_condition, availability_then, trust });
          }
          seen.looks += 1;
        }
        if (other_offers) expect(before).toHaveProperty('cut_to_fit');
        seen.offers += other_offers ? 1 : 0;
      }
      // In the order they were made; back come the newest of those that had not fitted, with no gap.
      const sent = [...now.keys()].map((id) => id.slice('kept_'.length));
      expect(sent).toEqual(ids.slice(ids.length - sent.length));
      expect(more.cut.dropped).toEqual(ids.slice(0, ids.length - sent.length));
      expect(more.cut.stubs.length - cut.stubs.length).toBe(now.size - was.size);
      expect(more.cut.shortened).toEqual(cut.shortened);
      expect([...now.values()].map((r) => 'older_calls' in r)).toEqual(
        sent.map((_, k) => k === 0 && more.cut.dropped.length > 0),
      );
      seen.back += now.size > was.size ? 1 : 0;
      seen.notAll += more.cut.dropped.length > 0 ? 1 : 0;

      expect(added).toBeLessThanOrEqual(CARRIED_MORE_BYTES);
      expect(bytes([...more.calls.values()].flat())).toBeLessThanOrEqual(
        CARRIED_MAX_BYTES + CARRIED_MORE_BYTES,
      );
      for (const m of [...more.calls.values()].flat()) {
        if (m.role !== 'tool_result') continue;
        expect(Buffer.byteLength(m.content)).toBeLessThanOrEqual(CARRIED_RESULT_MAX_BYTES);
      }
      seen.full += added > CARRIED_MORE_BYTES - 200 ? 1 : 0;
      // And a run whose money is short finds the same without it.
      if (more.calls === base) seen.none += 1;
      else expect(more.calls.withoutMore).toBe(base);
    }
    // Each happened, or this would show nothing.
    expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(10);
  });
});

describe('the list of untold ids', () => {
  it('is paid from the room for what it grows by', () => {
    // The more calls stand there, the longer this list: 300 bytes for each.
    const growing = (calls: Carried) => {
      const ids = [...calls.values()].flat().filter((m) => m.role === 'tool_result');
      return `Note ${JSON.stringify(ids.map((_, i) => ({ listing_id: 1000 + i, store: 'x'.repeat(280) })))}`;
    };
    const rows = [1, 2, 3, 4].map((n) => row(n));
    const history = Array.from({ length: 9 }, (_, a) =>
      Array.from({ length: 5 }, (_, c) => made(`${a}_${c}`, found(10 * a + c + 1, rows))),
    );
    const [plain, grown] = [given(history), given(history, growing)];
    const back = ({ cut, more }: typeof plain) => cut.dropped.length - more.cut.dropped.length;
    const list = (calls: Carried) => bytes({ type: 'text', text: growing(calls) });
    expect(grown.added + list(grown.more.calls) - list(grown.base)).toBeLessThanOrEqual(
      CARRIED_MORE_BYTES,
    );
    expect(back(grown)).toBeGreaterThan(0);
    expect(back(grown)).toBeLessThan(back(plain));
  });
});

describe('what goes first where the room does not hold all of it', () => {
  // Nine answers of three searches and a look each, their queries this long: more than fits in all.
  const history = (query: number, each = 3) =>
    Array.from({ length: 9 }, (_, a) => [
      ...Array.from({ length: each }, (_, c) => {
        const from = 100 * a + 10 * c;
        const rows = [1, 2, 3, 4].map((n) => row(from + n));
        return made(`${a}_${c}`, found(10 * a + c + 1, rows), [from + 4], query);
      }),
      made(`${a}_9`, looked(100 * a + 1, [judged(2, { match: 'other_model' }), judged(1)])),
    ]);
  const kinds = (query: number, each?: number) => {
    const { was, now, more } = given(history(query, each));
    const [stubs, looks] = [
      [...now.values()].filter((r) => r.search_id !== undefined && 'cut_to_fit' in r),
      [...now.values()].filter((r) => r.listing_id !== undefined),
    ];
    const offers = stubs.flatMap((r): Record[] => r.other_offers ?? []);
    const of = (some: readonly Record[]) => some.reduce((n, o) => n + bytes(JSON.stringify(o)), 0);
    const [named, next] = [offers.filter((o) => o.match), offers.filter((o) => !o.match)];
    return {
      looks: looks.filter((r) => r.searches).length === looks.length,
      ...{ back: now.size - was.size, gone: more.cut.dropped.length, stubs: stubs.length },
      ...{ named: named.length, next: next.length, ofNamed: of(named), ofNext: of(next) },
    };
  };

  it('the next offers, then the offers replies named, then the calls, then what searches made of a look', () => {
    const few = kinds(1, 1);
    expect(few).toMatchObject({ looks: true, gone: 0, named: few.stubs, next: few.stubs });
    const all = [1, 2, 3, 4, 5].flatMap((each) =>
      [10, 60, 120, 200].map((query) => ({ query, ...kinds(query, each) })),
    );
    for (const { query, looks, gone, stubs, named, next, ofNamed, ofNext } of all) {
      // What stands later in the order has at most what was too little for one of those before it.
      if (named < stubs) expect(ofNext).toBeLessThan(150);
      if (gone > 0) expect(ofNamed + ofNext).toBeLessThan(2 * query + 700);
      if (!looks) expect([gone > 0, named, next]).toEqual([true, 0, 0]);
    }
    expect(all.some((k) => k.named === k.stubs && k.next < k.stubs)).toBe(true);
    expect(all.some((k) => k.gone === 0 && k.named < k.stubs)).toBe(true);
    expect(all.some((k) => k.back > 0 && k.gone > 0)).toBe(true);
  });

  it('of each kind the newest call has it first', () => {
    for (const query of [60, 120, 200]) {
      const { now } = given(history(query, 2));
      const stubs = [...now.values()].filter((r) => r.search_id !== undefined && 'cut_to_fit' in r);
      const count = stubs.map((r) => r.other_offers?.length ?? 0);
      expect(count).toEqual([...count].sort((a, b) => a - b));
    }
  });
});

// P2-W4a: what is given was counted over all calls at once, and the transcript counts each answer's by
// themselves, a byte more for each after the first: with the list they passed the bound by some bytes.
describe('the 20 KiB, where what is given fills them to the last bytes', () => {
  const most = CARRIED_MAX_BYTES + CARRIED_MORE_BYTES;
  // Nine answers of three searches, whose records and stubs take the 16 KiB with the list to the byte.
  const filled = (name: number) => {
    const history = Array.from({ length: 9 }, (_, a) =>
      Array.from({ length: 3 }, (_, c) => {
        const from = 100 * a + 10 * c;
        const store = quoted('store', `${'s'.repeat(name)}.example`);
        const rows = [1, 2, 3, 4].map((n) => row(from + n, { store }));
        return made(`${a}_${c}`, found(10 * a + c + 1, rows), [from + 4]);
      }),
    );
    const note = (n: number) => `Note [{"listing_id":1,"store":"${'x'.repeat(n)}"}]`;
    const { base } = given(history, () => null, CARRIED_MAX_BYTES - 1_000);
    const list = note(CARRIED_MAX_BYTES - bytes([...base.values()].flat()) - noteBytes(note(0)));
    return { ...given(history, () => list, CARRIED_MAX_BYTES - 1_000), list };
  };

  it('hold with the list as the transcript counts them', () => {
    const past: number[] = [];
    for (let name = 1; name <= 60; name++) {
      const { total, list } = filled(name);
      past.push(total + noteBytes(list) - most);
    }
    expect(past.filter((n) => n > 0)).toEqual([]);
    // It was filled, or this would show nothing.
    expect(Math.max(...past)).toBeGreaterThan(-10);
  });
});

describe('what of a look goes along', () => {
  const four = [
    judged(9, { match: 'other_model' }),
    judged(8, { match: 'accessory_or_part', set_apart_because: 'not_the_product' }),
    judged(7, { group: 'used', section: 'unpriced' }),
    judged(6),
  ];

  it('what every search made of it, whole where its record is whole', () => {
    const { now, was } = given([[made('0_0', looked(3, four))]]);
    expect(now.get('kept_0_0')).toMatchObject({ searches: four });
    expect(now.get('kept_0_0')).not.toHaveProperty('searches_left_out');
    // And before it the record had what the newest one made of it, as the builds before did.
    expect(was.get('kept_0_0')?.last_search).toEqual({
      ...{ search_id: 9, group: 'substitute', condition: 'new', title_condition: null },
      ...{ availability_then: 'in', trust: 'unknown', match: 'other_model' },
      ...{ match_decided_by: 'rules', section: 'ranked', set_apart_because: null },
    });
  });

  it('fewer where its record leaves less of its 3 KiB, and what the newest one made where it leaves none', () => {
    const titled = (title: string) => given([[made('0_0', looked(3, four, { title }))]]);
    const long = (spare: number) => {
      const least = bytes(titled('').was.get('kept_0_0'));
      return titled('x'.repeat(CARRIED_RESULT_MAX_BYTES - least - spare));
    };
    const said = [2000, 330, 5].map((spare) => {
      const { was, now, more } = long(spare);
      const record = now.get('kept_0_0');
      expect(bytes(was.get('kept_0_0'))).toBe(CARRIED_RESULT_MAX_BYTES - spare);
      expect(bytes(record)).toBeLessThanOrEqual(CARRIED_RESULT_MAX_BYTES);
      expect(record?.title).toBe(was.get('kept_0_0')?.title);
      if (record?.searches === undefined) {
        expect(record).toEqual(was.get('kept_0_0'));
        expect(more.calls.withoutMore).toBeUndefined();
      }
      return [record?.searches?.length, record?.searches_left_out, record?.last_search.match];
    });
    expect(said[0]).toEqual([4, undefined, undefined]);
    expect(said[1]?.[0]).toBeGreaterThan(0);
    expect(said[1]?.[0] + said[1]?.[1]).toBe(4);
    expect(said[1]?.[1]).toBeGreaterThan(0);
    expect(said[2]).toEqual([undefined, undefined, 'other_model']);
  });

  it.each<[string, Record, object]>([
    ['set apart', { set_apart_because: 'outlier' }, { group: 'set_apart', section: null }],
    ['among the used ones', { group: 'used' }, { group: 'used', section: 'ranked' }],
    ['with no price', { section: 'unpriced' }, { group: 'exact', section: 'unpriced' }],
    ['a similar one', { match: 'other_model' }, { group: 'substitute', section: 'ranked' }],
  ])('and cut as the builds before cut it: %s', (_, its, then) => {
    const { was } = given([[made('0_0', looked(3, [judged(9, its), judged(8)]))]]);
    expect(was.get('kept_0_0')?.last_search).toMatchObject({ search_id: 9, ...then });
  });

  /** The stub of a look behind so many searches that nothing more of it fits in the 16 KiB. */
  const stubOf = (searches: readonly Record[], its: object = {}, title: string | null = null) => {
    const rows = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => row(n));
    const after = Array.from({ length: 12 }, (_, i) => made(`1_${i}`, found(20 + i, rows)));
    const { now, was } = given([[made('0_0', looked(3, searches, its, title))], after]);
    expect(was.get('kept_0_0')).toHaveProperty('cut_to_fit');
    return now.get('kept_0_0');
  };

  it('in a stub too, without who decided it', () => {
    const stub = stubOf(four);
    // Of the newest one its id, which could be named before too; its match stands among these.
    expect(stub?.last_search).toEqual({ search_id: 9 });
    expect(stub?.searches).toEqual(four.map(({ match_decided_by: _, ...said }) => said));
  });

  it('in a stub what its title states of its condition stays', () => {
    const of = (searches: readonly Record[]) => stubOf(searches, {}, 'refurbished');
    const title = { search_id: 9, title_condition: 'refurbished' };
    // Such a one is among the used ones, so each search says something out of the ordinary of it.
    const used = [judged(9, { group: 'used' }), judged(8, { group: 'used', match: 'variant' })];
    expect(of(used)).toMatchObject({ last_search: title, searches: { length: 2 } });
    expect(of(used)?.last_search).toEqual(title);
    // Also where nothing is said of the searches, and where the newest one's match is.
    expect(of([judged(9)])).toMatchObject({ last_search: title });
    expect(of(four)?.last_search).toEqual(title);
  });

  it('in a stub not at all where every search found it exact and in its ordinary place', () => {
    expect(stubOf([judged(9), judged(8)])).toEqual({
      ...{ cut_to_fit: 'less than this tool gave you', listing_id: 3 },
      store: quoted('store', 's3.example'),
    });
    // Out of the ordinary is also a place below the ranked offers.
    expect(stubOf([judged(9), judged(8, { section: 'unpriced' })])?.searches).toHaveLength(2);
  });

  it('says how many searches are not said, those the tool left out counted', () => {
    expect(stubOf(four, { searches_left_out: 2 })?.searches_left_out).toBe(2);
    // Four texts of 360 bytes do not go into the 3 KiB beside a store and title this long.
    const wide = quoted('query', '\\'.repeat(170));
    const wideFour = four.map((s) => ({ ...s, looked_for: wide }));
    const long = { title: quoted('title', '\\'.repeat(400)), searches_left_out: 2 };
    const { now } = given([[made('0_0', looked(3, wideFour, long))]]);
    const { searches, searches_left_out: out } = now.get('kept_0_0') ?? {};
    expect(searches.length).toBeLessThan(4);
    expect(searches.length + out).toBe(6);
    // The newest search's stands always: without the others it is what the record had.
    expect(searches[0].by_search).toBe(9);
  });
});

describe('what the stub of a search is given', () => {
  /** What is offered to the stub of a search with these rows, the first of which is its first offer. */
  const offers = (rows: readonly Record[], named: readonly number[] = []) =>
    made('0_0', found(1, rows), named).short.offers;
  const at = (n: number, its: object = {}) => ({
    ...{ listing_id: n, store: quoted('store', `s${n}.example`), ...its },
  });

  it('the listings that replies named, each with its match, and the next offer besides', () => {
    const rows = [row(1), row(2), row(3), row(4, { match: 'other_model', section: null })];
    expect(offers(rows, [4, 1, 3, 77])).toEqual({
      named: [at(3, { match: 'exact' }), at(4, { match: 'other_model' })],
      next: [at(2)],
    });
  });

  it('as next none that a reply named, which stands there already', () => {
    expect(offers([row(1), row(2), row(3), row(4)], [2])).toEqual({
      ...{ named: [at(2, { match: 'exact' })], next: [at(3)] },
    });
    expect(offers([row(1), row(2)], [2])?.next).toEqual([]);
  });

  it('as next none where the search has no first offer: what none qualified for is not said of the next', () => {
    const none = { listing_id: null, none_because: 'none_qualifies' };
    const result = { ...found(1, [row(1), row(2)]), headline: none };
    expect(made('0_0', result).short.offers).toEqual({ named: [], next: [] });
    // One that a reply named stands there all the same.
    expect(made('0_0', result, [2]).short.offers?.named).toEqual([at(2, { match: 'exact' })]);
  });

  it('what is out of the ordinary of each, and no price, no time and no title', () => {
    const its = { condition: 'refurbished', title_condition: 'refurbished' };
    const rows = [row(1), row(2, { ...its, price: { amount_minor: 1 } }), row(3, { ...its })];
    expect(offers(rows, [3])).toEqual({
      named: [at(3, { ...its, match: 'exact' })],
      next: [at(2, its)],
    });
  });

  it('as next the first at another shop that is exact, ranked and not one to be careful with', () => {
    const [same, careful] = [{ store: row(1).store }, { trust: 'caution' }];
    const rows = [
      ...[row(1), row(2, same), row(3, careful), row(4, { match: 'other_model' })],
      ...[row(5, { section: 'unpriced' }), row(6, { section: 'out_of_stock' }), row(7), row(8)],
    ];
    expect(offers(rows)?.next).toEqual([at(7)]);
    expect(offers(rows.slice(0, 6))?.next).toEqual([]);
    // One and no more: where the two best are both to be left out, none is there (a known gap).
    expect(offers([row(1), row(2), row(3)])?.next).toEqual([at(2)]);
  });
});

describe('the condition, the stock and the match of a first offer, in the stub of its search', () => {
  /** The stub of a search with this first offer, behind so many calls that its own record does not fit. */
  const later = (query = 30) =>
    Array.from({ length: 12 }, (_, i) =>
      made(
        `1_${i}`,
        found(
          20 + i,
          [5, 6, 7, 8, 9, 10, 11, 12].map((n) => row(n)),
        ),
        [],
        query,
      ),
    );
  const stubOf = (its: Record, last?: ReadonlyMap<unknown, unknown>) => {
    const one = made('0_0', found(1, [row(1, its), row(2)]));
    const dated = { ...one, short: asOfNow(one.short, last ?? new Map(), new Set()) };
    const { now, was } = given([[dated], later()]);
    expect(was.get('kept_0_0')).toHaveProperty('cut_to_fit');
    return { was: was.get('kept_0_0')?.headline, now: now.get('kept_0_0')?.headline };
  };
  const at = { listing_id: 1, store: row(1).store };

  it('each as of then', () => {
    const { was, now } = stubOf({});
    expect(was).toEqual(at);
    expect(now).toEqual({ ...at, cond_then: 'new', availability_then: 'in', match: 'exact' });
  });

  it('a condition that the shop did not state as not stated, which is neither new nor silence', () => {
    for (const condition of ['unknown', null]) {
      const { now } = stubOf({ condition });
      expect(now).toEqual({
        ...{ ...at, cond_then: 'not stated', availability_then: 'in', match: 'exact' },
      });
    }
    // Known by now to be another, it is still what was not stated then.
    expect(stubOf({ condition: 'unknown' }, new Map([[1, 'used']])).now).toEqual({
      ...{ ...at, cond_was: 'not stated', availability_then: 'in', match: 'exact' },
    });
    // Of a result that has no such field nothing is said.
    expect(stubOf({ condition: undefined, availability: undefined }).now).toEqual({
      ...at,
      match: 'exact',
    });
  });

  it('a condition that a read has stated otherwise since as one that was', () => {
    const last = new Map([[1, 'refurbished']]);
    expect(stubOf({}, last).now).toMatchObject({ cond_was: 'new' });
    expect(stubOf({ condition: 'used' }, last).now).toMatchObject({ cond_was: 'used' });
    expect(stubOf({ condition: 'refurbished' }, last).now).toMatchObject({
      cond_then: 'refurbished',
    });
  });

  it('none where no offer came first', () => {
    const none = { ...found(1, [row(1)]), headline: { listing_id: null, none_because: 'none' } };
    const { now } = given([[made('0_0', none)], later()]);
    expect(now.get('kept_0_0')?.headline).toEqual({ listing_id: null, none_because: 'none' });
  });

  it('last of all, and in no more room than there was: nothing else gives way', () => {
    const seen = { all: 0, some: 0, none: 0, noMatch: 0 };
    for (let each = 1; each <= 5; each++) {
      for (let query = 5; query <= 205; query += 10) {
        const history = Array.from({ length: 9 }, (_, a) =>
          Array.from({ length: each }, (_, c) => {
            const from = 100 * a + 10 * c;
            const rows = [1, 2, 3, 4].map((n) => row(from + n));
            const one = made(`${a}_${c}`, found(10 * a + c + 1, rows), [from + 4], query);
            return { ...one, short: asOfNow(one.short, new Map(), new Set()) };
          }),
        );
        const bare = history.map((calls) =>
          calls.map((m) => ({ ...m, short: { ...m.short, first: [] } })),
        );
        const [without, now] = [given(bare), given(history)];
        const strip = ({ headline, ...rest }: Record) => ({
          ...rest,
          headline: headline && { listing_id: headline.listing_id, store: headline.store },
        });
        expect([...now.now.values()].map(strip)).toEqual([...without.now.values()].map(strip));
        expect(now.total).toBeLessThanOrEqual(CARRIED_MAX_BYTES + CARRIED_MORE_BYTES);
        const stubs = [...now.now.values()].filter((r) => 'cut_to_fit' in r).map((r) => r.headline);
        const facts = stubs.map((h) => 'availability_then' in h);
        // The newest have them first, and a match only beside them.
        expect(facts).toEqual([...facts].sort((a, b) => Number(a) - Number(b)));
        expect(stubs.every((h) => !('match' in h) || 'cond_then' in h)).toBe(true);
        const count = facts.filter(Boolean).length;
        const matches = stubs.filter((h) => 'match' in h).length;
        if (matches > 0) expect(count).toBe(stubs.length);
        seen.all += count === stubs.length ? 1 : 0;
        seen.some += count > 0 && count < stubs.length ? 1 : 0;
        seen.none += count === 0 && stubs.length > 0 ? 1 : 0;
        seen.noMatch += count === stubs.length && matches < count ? 1 : 0;
      }
    }
    expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(0);
  });
});

describe('the facts that go in last', () => {
  it('take nothing from the list of ids, whose words on searches come before them', () => {
    const history = Array.from({ length: 9 }, (_, a) => [
      made(`${a}_0`, found(a + 1, [row(10 * a + 1), row(10 * a + 2)]), [], 200),
      made(`${a}_1`, looked(10 * a + 1, [judged(a + 1)])),
    ]);
    const { sent, cut } = fitCarried(history);
    const base: Carried = new Map(sent.flatMap((m, i) => (m.length ? [[i, m] as const] : [])));
    const all = history.map((calls, id) => ({ id, made: calls }));
    const { calls } = withMore(all, base, cut, () => null);
    const size = (c: Carried, list: string | null) =>
      [...c.values()].reduce((n, those) => n + bytes(those), 0) + noteBytes(list);
    const left = CARRIED_MAX_BYTES + CARRIED_MORE_BYTES - size(calls, null);
    const seen = new Set<number>();
    const listOf = (of: number) =>
      `Note ${JSON.stringify([{ listing_id: 1, store: 'x'.repeat(of) }])}`;
    for (let of = 0; noteBytes(listOf(of)) <= left; of += 10) {
      const list = listOf(of);
      const now = withFacts(history.flat(), calls, list);
      expect(size(now, list)).toBeLessThanOrEqual(CARRIED_MAX_BYTES + CARRIED_MORE_BYTES);
      seen.add(bytes([...now.values()].flat()));
      // Without room it is what it was, and with it what it was can be had back.
      expect(now === calls || now.withoutFacts === calls).toBe(true);
    }
    expect(seen.size).toBeGreaterThan(2);
    expect(seen).toContain(bytes([...calls.values()].flat()));
  });
});

describe('the stock of a listing looked at', () => {
  const T = ['2026-12-01T10:00:00.000Z', '2026-12-02T10:00:00.000Z'] as const;
  const read = (stock: string, at: string | null) => ({
    ...{ availability_when_read: stock, availability_read_at: at },
  });
  const look = (search: Record | null, watches: readonly Record[] = [], its: object = {}) => {
    const { last_search: found, ...rest } = looked(3, [judged(9, { match: 'other_model' })]);
    const last_search = search && { ...found, ...search };
    return { ...rest, last_search, watches, ...its };
  };
  const recordOf = (result: Record) => given([[made('0_0', result)]]).now.get('kept_0_0');

  it('stands at its own level with the time it was read, and not under the search that read it', () => {
    const record = recordOf(look(read('in', T[0])));
    expect(record).toMatchObject({ availability_then: 'in', availability_read_at: T[0] });
    expect(record?.last_search).toEqual({
      ...{ search_id: 9, title_condition: null, trust: 'unknown' },
    });
    const keys = Object.keys(record ?? {});
    expect(keys.indexOf('availability_read_at')).toBe(keys.indexOf('availability_then') + 1);
  });

  it('is the one read last, of the search and of the watches', () => {
    const watch = (n: number, stock: string, at: string | null) => ({
      ...{ watch_id: n, role: 'tracked', ...read(stock, at) },
    });
    const newer = recordOf(look(read('in', T[0]), [watch(1, 'out', T[1]), watch(2, 'in', null)]));
    expect(newer).toMatchObject({ availability_then: 'out', availability_read_at: T[1] });
    // What the search read stays where it was another: an answer can rest on it.
    expect(newer?.last_search).toMatchObject({ availability_then: 'in' });
    expect(newer?.watches).toMatchObject([
      { watch_id: 1, availability_then: 'out' },
      { watch_id: 2, availability_then: 'in' },
    ]);
    const older = recordOf(look(read('in', T[1]), [watch(1, 'out', T[0])]));
    expect(older).toMatchObject({ availability_then: 'in', availability_read_at: T[1] });
    const watched = recordOf(look(null, [watch(1, 'out', T[0])], { searches: [] }));
    expect(watched).toMatchObject({ availability_then: 'out', last_search: null });
  });

  it('is not given to a look cut to its stub, though there is room', () => {
    // Of a page that is gone the stub says so, beside which the stock would stand.
    const gone = { page_confirmed_gone: true };
    const rows = [5, 6, 7, 8, 9, 10, 11, 12].map((n) => row(n));
    const later = Array.from({ length: 12 }, (_, i) => made(`1_${i}`, found(20 + i, rows)));
    const { was, now, total } = given([[made('0_0', look(read('in', T[0]), [], gone))], later]);
    const stub = now.get('kept_0_0');
    expect(was.get('kept_0_0')).toHaveProperty('cut_to_fit');
    expect(total).toBeLessThan(CARRIED_MAX_BYTES + CARRIED_MORE_BYTES - 200);
    expect(stub).toHaveProperty('searches');
    expect(JSON.stringify(stub)).not.toContain('availability');
  });

  it('stays where it was with no time to say beside it, and where the room does not hold it', () => {
    for (const result of [look(read('in', null)), look(null)]) {
      expect(recordOf(result)).not.toHaveProperty('availability_then');
    }
    const titled = (title: string) => given([[made('0_0', look(read('in', T[0]), [], { title }))]]);
    const least = bytes(titled('').now.get('kept_0_0'));
    const most = CARRIED_RESULT_MAX_BYTES - least;
    expect(titled('x'.repeat(most)).now.get('kept_0_0')).toHaveProperty('availability_then');
    const past = titled('x'.repeat(most + 1)).now.get('kept_0_0');
    expect(past).not.toHaveProperty('availability_then');
    expect(past?.last_search).toMatchObject({ availability_then: 'in' });
  });
});

describe('what would take a word of the list of untold ids away is not given', () => {
  // The list says these; a record that tells the shop of listing 4 takes its entry away.
  const listOf = (entry: object) => (calls: Carried) => {
    const told = JSON.stringify([...calls.values()]).includes('\\"listing_id\\":4,');
    return `Note ${JSON.stringify([...(told ? [] : [{ listing_id: 4, ...entry }]), { listing_id: 50 }])}`;
  };
  const stub = (entry: object, its: object = {}, id = 1) => {
    const rows = [1, 2, 3, 4].map((n) => row(n, n === 4 ? its : {}));
    const later = [5, 6, 7, 8, 9, 10, 11, 12].map((n) => row(n));
    const after = Array.from({ length: 12 }, (_, i) => made(`1_${i}`, found(20 + i, later)));
    const { now, was } = given([[made('0_0', found(id, rows), [4])], after], listOf(entry));
    expect(was.get('kept_0_0')).toHaveProperty('cut_to_fit');
    return (now.get('kept_0_0')?.other_offers ?? []).map((o: Record) => o.listing_id);
  };

  it('unless a record says the same', () => {
    expect(stub({ store: row(4).store })).toEqual([4, 2]);
    // The page says used now, and the search had read new.
    expect(stub({ store: row(4).store, condition: 'used' })).toEqual([2]);
    expect(stub({ store: row(4).store, condition: 'used' }, { condition: 'used' })).toEqual([4, 2]);
  });

  it('a condition as of then says what the list says of a condition stated last', () => {
    const dated = (its: object, last?: string) => {
      const one = made('0_0', found(1, [row(1), row(2), row(3), row(4, its)]), [4]);
      const known = new Map(last === undefined ? [] : [[4, last]]);
      const later = [5, 6, 7, 8, 9, 10, 11, 12].map((n) => row(n));
      const after = Array.from({ length: 12 }, (_, i) => made(`1_${i}`, found(20 + i, later)));
      const short = asOfNow(one.short, known, new Set());
      const { now } = given(
        [[{ ...one, short }], after],
        listOf({ store: row(4).store, condition: 'used' }),
      );
      return (now.get('kept_0_0')?.other_offers ?? []).map((o: Record) => o.listing_id);
    };
    expect(dated({ condition: 'used' })).toEqual([4, 2]);
    // What was another condition then says nothing of the one stated last.
    expect(dated({ condition: 'refurbished' }, 'used')).toEqual([2]);
    // Nor does one named as one that was, though it is the list's word.
    expect(dated({ condition: 'used' }, 'refurbished')).toEqual([2]);
  });

  it('and of a match only one that says it of the same search', () => {
    const entry = { store: row(4).store, by_search: 1, match: 'other_model' };
    expect(stub(entry, { match: 'other_model' }, 1)).toEqual([4, 2]);
    expect(stub(entry, { match: 'other_model' }, 2)).toEqual([2]);
    expect(stub(entry, { match: 'accessory_or_part' }, 1)).toEqual([2]);
  });

  it('of a look too, where each match stands under the search that made it', () => {
    const list = (by: number) => (calls: Carried) => {
      const said = JSON.stringify([...calls.values()]).includes('\\"by_search\\":');
      const entry = { listing_id: 4, store: row(4).store, by_search: by, match: 'variant' };
      return `Note ${JSON.stringify([...(said ? [] : [entry]), { listing_id: 50 }])}`;
    };
    const its = looked(4, [judged(9, { match: 'other_model' }), judged(7, { match: 'variant' })]);
    const by = (search: number) =>
      given([[made('0_0', its)]], list(search)).now.get('kept_0_0')?.searches?.length;
    expect(by(7)).toBe(2);
    expect(by(8)).toBeUndefined();
  });
});

describe('in a conversation', () => {
  let t: Talk;
  let id: number;
  beforeEach(async () => {
    t = new Talk();
    id = await t.open();
  });
  afterEach(() => t.dispose());

  const shops = Array.from({ length: 8 }, (_, i) => `shop-${i}`);
  function shelf(query: string): void {
    const key = query.replace(/\W/g, '').toLowerCase();
    const pages = shops.map((s) => [urlOf(`${s}-${key}`), { read: { title: query } }] as const);
    t.script(query, Object.fromEntries(pages));
  }
  async function answer(queries: readonly string[], reply = 'Found.', more: readonly Call[] = []) {
    for (const query of queries) shelf(query);
    const last = more.length ? [asks(more)] : [];
    await t.ask(id, 'find', ...queries.map((q) => asks([search(q)])), ...last, says(reply));
  }
  async function next() {
    t.requests.length = 0;
    t.logs.length = 0;
    await t.ask(id, 'and?', says('Ok.'));
    return parsedOf(t.requests[0]?.messages ?? []).map(([, r]) => r);
  }
  const three = (k: string) => ['Aurora', 'Borealis', 'Corona'].map((name) => `Acme ${name} ${k}`);

  it.each([3, 6, 8])(
    'an offer a reply named is there with its match %i answers of three searches later',
    async (later) => {
      await answer(['Acme ZX100'], 'Take {listing:5}.');
      for (const k of 'abcdefgh'.slice(0, later)) await answer(three(k));
      const [first] = await next();
      expect(first).toMatchObject({
        ...{ cut_to_fit: expect.any(String), search_id: 1, headline: { listing_id: 1 } },
        other_offers: expect.arrayContaining([
          { listing_id: 5, store: quoted('store', 'shop-4-acmezx100.example.ca'), match: 'exact' },
        ]),
      });
    },
  );

  it('an offer at another shop than the first is there eight answers later, though none named it', async () => {
    // Live, P2-8d-f2: "with that shop left out" was answered with the shop, or with "there is no other".
    await answer(['Acme ZX100'], 'The best is {headline:1}.');
    for (const k of 'abcdefgh') await answer([`Acme Aurora ${k}`]);
    const [first] = await next();
    expect(first).toMatchObject({ search_id: 1, headline: { listing_id: 1 } });
    expect(first?.other_offers).toEqual([
      { listing_id: 2, store: quoted('store', 'shop-1-acmezx100.example.ca') },
    ]);
  });

  it('an offer refurbished by its title alone: the stub of a look at it says so', async () => {
    const pages = [...'01234567'].map((s) => {
      const title = `Acme Zed kettle${s === '0' ? ', refurbished' : ''}`;
      return [urlOf(`shop-${s}-z`), { read: { title, condition: 'new' } }] as const;
    });
    t.script('Acme Zed', Object.fromEntries(pages));
    await t.ask(id, 'find the Acme Zed', asks([search('Acme Zed')]), says('Found.'));
    const its = t.listing(urlOf('shop-0-z')).id;
    await t.ask(id, 'look at it', asks([look(its)]), says('That one.'));
    for (const k of 'ab') await answer(three(k));
    const stub = (await next()).find((r) => r.listing_id === its);
    expect(stub).toMatchObject({
      cut_to_fit: expect.any(String),
      last_search: { search_id: 1, title_condition: 'refurbished' },
      searches: [{ by_search: 1, match: 'exact', group: 'used' }],
    });
  });

  it('a look makes no search nameable but the newest that found it: its shop is not told', async () => {
    const shop = (host: string, k: string) => urlOf(`${host}-${k}`);
    const set = { read: { title: 'Acme ZX set' } };
    t.script('Acme ZX set', { [shop('north-audio', 'a')]: set, [shop('east', 'b')]: set });
    // Made on the search page: search 1, whose first offer is at the shop to be left out.
    const page = t.search.start({ input: 'Acme ZX set', profileId: 1, origin: 'user' });
    if (!page.ok) throw new Error(page.code);
    await t.world.finish(page.searchRunId);
    t.script('Acme ZX100', { [shop('east', 'b')]: { read: { title: 'Acme ZX100' } } });
    await t.ask(id, 'the ZX100, never at North Audio', asks([search('Acme ZX100')]), says('Ok.'));
    const its = t.listing(shop('east', 'b')).id;
    const best = says('The best is {headline:1}.');
    const refused = await t.ask(id, 'look at that one', asks([look(its)]), best, best);
    expect(JSON.stringify(refused.messages.at(-1))).not.toContain('north-audio');
    const unknown = expect.objectContaining({ event: 'reply_left_out', rule: 'unknown_id' });
    expect(t.logs).toContainEqual(unknown);
    t.logs.length = 0;
    // The model has its verdict all the same, and the newest one can be named as before.
    const { searches } = t.results(t.requests.length - 1).at(-1) as Record;
    expect(searches.map((s: Record) => s.by_search)).toEqual([2, 1]);
    const named = await t.ask(id, 'so?', asks([look(its)]), says('The best is {headline:2}.'));
    expect(named.messages.at(-1)).toMatchObject({ ending: null });
    // Nor does the look a turn later.
    const later = await t.ask(id, 'and?', best, best);
    expect(JSON.stringify(later.messages.at(-1))).not.toContain('north-audio');
    expect(t.logs).toContainEqual(unknown);
  });

  /** What the next turn of the same talk is given at rising prices, each change of it once. */
  async function atPrices(prices: readonly number[], talk: () => Promise<void>) {
    const seen: { records: Record[]; unpaid: number; nanos: number }[] = [];
    for (const nanos of prices) {
      t.dispose();
      t = new Talk();
      id = await t.open();
      await talk();
      const dear = { inputNanosPerMTok: nanos, outputNanosPerMTok: 5 * nanos };
      const standard = { ...PRICES.standard, ...dear, cacheWriteNanosPerMTok: 1.25 * nanos };
      t.prices = { ...PRICES, standard };
      const records = await next();
      if (JSON.stringify(seen.at(-1)?.records) !== JSON.stringify(records)) {
        const unpaid = (t.logs[0]?.unpaid as string[] | undefined)?.length ?? 0;
        seen.push({ records, unpaid, nanos });
      }
    }
    return seen;
  }

  it('where the money is short all of it goes before any record or stub does', async () => {
    const wide = 'of steel '.repeat(9).trim();
    const talk = async () => {
      for (const k of 'abc') {
        const queries = [...'uvwxy'].map((n) => `Acme ${k} ${n} ${wide}`);
        await answer(queries, 'Take {listing:1}.', [look(1), look(2)]);
      }
    };
    const prices = Array.from({ length: 24 }, (_, i) => 100_000_000 + 50_000_000 * i);
    const [full, plain, ...less] = await atPrices(prices, talk);
    // Between those two, in smaller steps: what goes first takes little room, and so little money.
    const finer = (to: number, step: number) =>
      atPrices(
        Array.from({ length: 20 }, (_, i) => to - step * (20 - i)),
        talk,
      );
    const [, whole] = await finer(plain?.nanos ?? 0, 2_500_000);
    // Who started each search takes least: it goes first of all, alone (P2-8d-f27).
    const [marked, second] = await finer(whole?.nanos ?? 0, 125_000);
    expect(marked?.records).toEqual(full?.records);
    expect(JSON.stringify(full?.records)).toContain('"started_by":"the chat"');
    const all = unmarked(full?.records ?? []);
    expect(second?.records).toEqual(all);
    // Then the facts that were given last, alone.
    expect(JSON.stringify(full?.records)).toMatch(/"headline":\{[^}]*"cond_then"/);
    expect(JSON.stringify(full?.records)).toContain('"availability_read_at"');
    expect(JSON.stringify(whole?.records)).not.toContain('"availability_read_at"');
    expect(JSON.stringify(whole?.records)).not.toMatch(/"headline":\{[^}]*"cond_then"/);
    expect(all.map((r, i) => withoutFacts(r, whole?.records[i] ?? {}))).toEqual(whole?.records);
    expect(full?.unpaid).toBe(0);
    const isMore = (r: Record) => 'other_offers' in r || (r.listing_id && 'searches' in r);
    expect(whole?.records.some(isMore)).toBe(true);
    expect(whole?.unpaid).toBe(0);
    // First what the room gave, and nothing else: every record and stub is there as it was.
    expect(plain?.records.some(isMore)).toBe(false);
    const bare = ({
      other_offers: _,
      searches: __,
      last_search: ___,
      older_calls: ____,
      ...r
    }: Record) => r;
    const kept = whole?.records.slice(-(plain?.records.length ?? 0)).map(bare);
    expect(plain?.records.map(bare)).toEqual(kept);
    // What came back as a stub in that room is told to the log as not paid.
    expect(plain?.unpaid).toBe((whole?.records.length ?? 0) - (plain?.records.length ?? 0));
    // Then the oldest answers' calls, with nothing added to those that stay.
    expect(less.length).toBeGreaterThan(1);
    for (const { records } of less) {
      expect(records.some(isMore)).toBe(false);
      expect(records.length).toBeLessThan(plain?.records.length ?? 0);
    }
  }, 60_000);
});
