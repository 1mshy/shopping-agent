// P2-8d-f5, the third part: of a listing that a reply named, the list beside the person's new message
// gives what every search made of it, each with what it looked for (untold.ts), and a condition is said
// of now only while it is the one a read stated last (carried.ts, list-watches.ts).
import { schema } from '@agentic-dasher/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { carriedBy } from '../../src/chat/carried.ts';
import { CARRIED_MAX_BYTES, CARRIED_MORE_BYTES, CONDITION } from '../../src/chat/carried-fit.ts';
import { knownIds } from '../../src/chat/reply.ts';
import { type Judgement, SEARCHES_PER_PAGE, storedReads } from '../../src/chat/stored.ts';
import { noteBytes, UNTOLD_MAX_BYTES, untoldBy } from '../../src/chat/untold.ts';
import { A_MATCH_IS } from '../../src/chat/verdicts.ts';
import { A, B, urlOf } from './harness.ts';
import { asks, type Call, PRICES, says, Talk } from './run-harness.ts';

interface Fields {
  // biome-ignore lint/suspicious/noExplicitAny: parsed results and lists, read freely by the tests
  readonly [field: string]: any;
}
const DAY = 24 * 3_600_000;
const NOTE = 'Note from code: these ids stand above';
const NO_ROOM =
  'Of some listings that a reply above named, what the searches made of them is left out for want of room: get_listing gives it. ';
const search = (query: string): Call => ['search_products', { query }];
const look = (listing: number): Call => ['get_listing', { listing_id: listing }];
const quoted = (name: string, text: string) =>
  `<data name="${name}">${JSON.stringify(text)}</data>`;
const listIn = (note: string | null | undefined): Fields[] =>
  note == null ? [] : JSON.parse(note.slice(note.indexOf('[{')));

describe('what every search made of a listing that a reply named', () => {
  const its = (searchId: number, input: string, more: Partial<Judgement> = {}): Judgement => ({
    ...{ searchId, input, partial: false, match: 'exact', decidedBy: 'rules', apart: null },
    ...{ group: 'exact', section: 'ranked', titleCondition: null, observationId: null, ...more },
  });
  const other = { match: 'other_model', group: 'substitute' } as const;
  const shown = (searchId: number, input: string, more: object = {}) => ({
    ...{ by_search: searchId, looked_for: quoted('query', input), match: 'exact', ...more },
  });
  /** What a pin says search 7 made of a listing. */
  const pin = (listingId: number, relation: string) => ({
    ...{ listingId, observationId: null },
    judged: { searchId: 7, observationId: null, relation, apart: null, titleCondition: null },
  });
  const store = (n: number) => quoted('store', `shop-${n}.example`);
  /**
   * The list for these replies, each with its pins, over these results and these searches' verdicts.
   * `isApart`: each result before an answer of its own, else all before the first.
   */
  function listOf(
    replies: readonly (readonly [string, ...ReturnType<typeof pin>[]])[],
    verdicts: Readonly<Record<number, readonly Judgement[]>>,
    results: readonly object[] = [],
    isApart = false,
  ) {
    const listing = (id: number) => ({ id, host: `shop-${id}.example`, condition: 'new' });
    const stored = {
      ownsSearch: () => true,
      ownListings: (_: number, ids: readonly number[]) =>
        new Map(ids.map((n) => [n, { listing: { ...listing(n), gone: false } }])),
      lastStated: () => new Map(),
      judged: (_: number, ids: readonly number[]) =>
        new Map(ids.map((n) => [n, verdicts[n] ?? []])),
    };
    const none = { kind: 'no_result' };
    const services = { stored, search: { get: () => ({ result: none }) } };
    const messages = ([[''], ...replies] as const).map(([text, ...listings], id) => ({
      ...{ id, author: 'assistant', text, pins: { listings, headlines: [] } },
    }));
    const given = results.map((r) => ({
      ...{ role: 'tool_result', callId: 'c', name: 'n' },
      ...{ content: JSON.stringify(r), isError: false },
    }));
    const untold = untoldBy(services as never, 1);
    const calls = new Map(isApart ? given.map((g, i) => [i, [g]]) : [[0, given]]);
    const args = [messages, calls] as unknown as Parameters<typeof untold>;
    return { plain: untold(...args), note: untold.withSearches(...args), given };
  }

  it('stands after what the list says without it, the listing named last first, with no shop that a record says', () => {
    const verdicts = {
      1: [its(8, 'ZX200', other), its(7, 'ZX100')],
      2: [its(7, 'ZX100', { group: 'used' })],
      3: [its(7, 'ZX100', other)],
      4: [its(9, 'ZX100')],
    };
    const replies = [['{listing:1} {store:2}'], ['{price:3} {listing:4}']] as const;
    const { plain, note } = listOf(replies, verdicts, [
      { listing_id: 1, store: 's' },
      { listing_id: 3, store: 's' },
    ]);
    expect(listIn(plain)).toEqual([
      { listing_id: 4, store: store(4) },
      { listing_id: 2, store: store(2) },
    ]);
    expect(listIn(note)).toEqual([
      { listing_id: 4, store: store(4) },
      { listing_id: 2, store: store(2), searches: [shown(7, 'ZX100', { group: 'used' })] },
      { listing_id: 3, searches: [shown(7, 'ZX100', { match: 'other_model' })] },
      {
        listing_id: 1,
        searches: [shown(8, 'ZX200', { match: 'other_model' }), shown(7, 'ZX100')],
      },
    ]);
  });

  it('is not given where each found it exact and in its ordinary place, nor of one no reply named', () => {
    const two = { 1: [its(8, 'ZX200'), its(7, 'ZX100')], 2: [its(7, 'ZX100', other)] };
    const { plain, note } = listOf([['{listing:1}']], two, [{ listing_id: 2 }]);
    expect(listIn(plain).map((e) => e.listing_id)).toEqual([1, 2]);
    expect(note).toBe(plain);
  });

  it('is not given where records say all of it with what each looked for, and whole where they say less', () => {
    const verdicts = { 1: [its(8, 'ZX200', other), its(7, 'ZX100')] };
    const said = (...results: object[]) => {
      const { note } = listOf([['{listing:1}']], verdicts, results);
      return listIn(note).flatMap((e) => (e.searches ?? []).map((s: Fields) => s.by_search));
    };
    const looked = { listing_id: 1, store: 's' };
    const row = (id: number, field: string) => ({ search_id: id, [field]: [looked] });
    expect(said({ ...looked, searches: [{ by_search: 8 }, { by_search: 7 }] })).toEqual([]);
    expect(said(row(8, 'listings'), row(7, 'other_offers'))).toEqual([]);
    expect(said(row(8, 'listings'), { search_id: 7, headline: looked })).toEqual([]);
    expect(said(row(8, 'listings'))).toEqual([8, 7]);
    expect(said({ ...looked, searches: [{ by_search: 7 }] })).toEqual([8, 7]);
    // The stub of an older look says a match by the search's id alone, and not what it looked for.
    const old = { ...looked, last_search: { search_id: 8, match: 'other_model' } };
    expect(said(old, row(7, 'listings'))).toEqual([8, 7]);
  });

  it('takes the place of what the pin says one search made of it, only where that very search says the same', () => {
    const seven = { search_id: 7, headline: { listing_id: 70, store: 's' } };
    const entry = (...all: Judgement[]) =>
      listIn(listOf([['{listing:1}', pin(1, 'other_model')]], { 1: all }, [seven]).note)[0];
    expect(listIn(listOf([['{listing:1}', pin(1, 'other_model')]], {}, [seven]).note)).toEqual([
      { listing_id: 1, store: store(1), by_search: 7, match: 'other_model' },
    ]);
    const same = entry(its(7, 'ZX200', other));
    expect(same).toMatchObject({ searches: [{ by_search: 7, match: 'other_model' }] });
    expect(same).not.toHaveProperty('match');
    expect(same).not.toHaveProperty('by_search');
    // A later search for the same words speaks for them in `searches`; what the pin says stays.
    expect(entry(its(8, 'ZX200', { match: 'variant' }), its(7, 'ZX200', other))).toMatchObject({
      ...{ by_search: 7, match: 'other_model', searches: [{ by_search: 8, match: 'variant' }] },
    });
  });

  it('says a search was cancelled, how many are left out, and never who decided a match', () => {
    const six = [6, 5, 4, 3, 2].map((n) => its(n, `ZX${n}00`, { ...other, partial: n === 6 }));
    const [entry] = listIn(listOf([['{listing:1}']], { 1: [...six, its(1, 'ZX100')] }).note);
    expect(entry).toMatchObject({
      searches: [
        { by_search: 6, partial: true },
        { by_search: 5 },
        { by_search: 4 },
        { by_search: 1 },
      ],
      searches_left_out: 2,
    });
    expect(JSON.stringify(entry)).not.toContain('decided');
    expect(JSON.stringify(entry).split('partial')).toHaveLength(2);
  });

  it('is not given of one that a reply named only as a search\u2019s first offer (a known gap)', () => {
    const { plain, note } = listOf([['{headline:7}']], { 1: [its(7, 'ZX100', other)] });
    expect(note).toBe(plain);
  });

  it('has the sentence of the tool beside it, and the list without it the one it had', () => {
    const { plain, note } = listOf([['{listing:1}']], { 1: [its(7, 'ZX100', other)] });
    expect(plain).toContain(`${NOTE}, and no record says at which shop they are. `);
    expect(plain).not.toContain('searches');
    expect(note).toContain(
      `${NOTE}, and of each no record says at which shop it is or, where searches stands beside it, what every search made of it. `,
    );
    expect(note).toContain(
      `searches is given of a listing that a reply above named. A match is ${A_MATCH_IS} [`,
    );
  });

  const words = (n: number) => `the ZX${n} ${'最新のヘッドホン'.repeat(9)}`;
  const four = (n: number) => [
    ...[its(40 + n, words(1), other), its(30 + n, words(2), { match: 'variant' })],
    ...[its(20 + n, words(3), other), its(10 + n, words(4))],
  ];
  /** Of `n` listings, all named by one reply, four searches each with a text as long as one can be. */
  const named = (n: number, results: readonly object[] = [], isApart = false) => {
    const ids = Array.from({ length: n }, (_, i) => i + 1);
    const verdicts = Object.fromEntries(ids.map((id) => [id, four(id)]));
    return listOf([[ids.map((id) => `{listing:${id}}`).join(' ')]], verdicts, results, isApart);
  };

  it('gives way at 4 KiB to all that the list says without it, those named longest ago first, the exact one last', () => {
    const seen = new Set<string>();
    for (let n = 1; n <= 60; n++) {
      const { plain, note } = named(n);
      const [before, after] = [listIn(plain), listIn(note)];
      expect(noteBytes(note)).toBeLessThanOrEqual(UNTOLD_MAX_BYTES);
      expect(after.map(({ searches: _, searches_left_out: __, ...rest }) => rest)).toEqual(before);
      expect(note?.includes('There are more')).toBe(plain?.includes('There are more'));
      const given = after.map((e) => e.searches ?? []);
      for (const [i, searches] of given.entries()) {
        if (searches.length === 0) continue;
        expect(searches.length + (after[i]?.searches_left_out ?? 0)).toBe(4);
        expect(searches[0].by_search).toBe(40 + after[i]?.listing_id);
        if (searches.length > 1) expect(searches.at(-1).match).toBe('exact');
      }
      seen.add(
        given
          .map((s) => s.length)
          .join('')
          .replace(/0+$/, '0'),
      );
    }
    // Whole, then less of the ones named before, then nothing of any.
    expect([...seen]).toEqual(expect.arrayContaining(['4', '44', '0']));
    expect([...seen].some((s) => /^4*[123]/.test(s))).toBe(true);
  });

  it('is paid from what the calls and the list leave of 20 KiB, and there gives way too', () => {
    const most = CARRIED_MAX_BYTES + CARRIED_MORE_BYTES;
    const seen = new Set<number>();
    for (let size = 14_000; size < 20_200; size += 100) {
      const { plain, note, given } = named(2, [
        { listing_id: 90, store: 's', x: 'x'.repeat(size) },
      ]);
      const calls = Buffer.byteLength(JSON.stringify(given));
      expect(calls + noteBytes(note)).toBeLessThanOrEqual(Math.max(most, calls + noteBytes(plain)));
      const count = listIn(note).reduce((n, e) => n + (e.searches?.length ?? 0), 0);
      if (count === 0) expect(note?.replace(NO_ROOM, '')).toBe(plain);
      seen.add(count);
    }
    expect(seen.has(8) && seen.has(0) && seen.size > 3).toBe(true);
  });

  it('is counted beside the calls of nine answers as the transcript counts them, each by themselves', () => {
    const most = CARRIED_MAX_BYTES + CARRIED_MORE_BYTES;
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
    const nine = (size: number) =>
      Array.from({ length: 9 }, (_, i) => ({ x: 'x'.repeat(i === 0 ? size : 1) }));
    const { note: whole, given: small } = named(2, nine(1), true);
    // Counted all in one, the calls and the whole list are the 20 KiB to the byte (P2-W4a).
    const { note, given } = named(2, nine(1 + most - noteBytes(whole) - bytes(small)), true);
    expect(bytes(given) + noteBytes(whole)).toBe(most);
    const calls = given.reduce((n, one) => n + bytes([one]), 0);
    expect(calls + noteBytes(note)).toBeLessThanOrEqual(most);
    expect(listIn(note)[0]?.searches).toHaveLength(4);
  });

  it('says that it is left out of some, only where it is, and where that has room', () => {
    const seen = { said: 0, alone: 0, noRoom: 0, whole: 0 };
    const at = (n: number, size: number, shops: readonly number[] = []) => {
      const told = shops.map((id) => ({ listing_id: id, store: 's' }));
      const { plain, note, given } = named(n, [{ x: 'x'.repeat(size) }, ...told]);
      const calls = Buffer.byteLength(JSON.stringify(given));
      const most = Math.min(UNTOLD_MAX_BYTES, CARRIED_MAX_BYTES + CARRIED_MORE_BYTES - calls);
      const silent = note?.includes(NO_ROOM.trim()) ?? false;
      const list = note?.includes('[{') ? listIn(note) : [];
      const count = list.filter((e) => e.searches).length;
      if (count === n) {
        expect(silent).toBe(false);
        seen.whole += 1;
      } else if (silent) {
        expect(noteBytes(note)).toBeLessThanOrEqual(most);
        seen.said += 1;
        seen.alone += plain === null && count === 0 ? 1 : 0;
      } else {
        // Its words, or all of the note where there is no list, had no place.
        expect(noteBytes(note) + 200).toBeGreaterThan(most);
        seen.noRoom += 1;
      }
    };
    for (let size = 15_000; size < 20_200; size += 40) {
      at(2, size);
      at(2, size, [1, 2]);
    }
    for (let n = 1; n <= 60; n++) at(n, 1);
    expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(0);
  });

  it('where the searches of one do not fit, a shorter one named before it still has its own', () => {
    const verdicts = { 1: [its(8, 'ZX', other)], 2: [its(9, words(1), other)] };
    const shops = [1, 2].map((n) => ({ listing_id: n, store: 's' }));
    const of = (size: number) => {
      const x = [{ x: 'x'.repeat(size) }, ...shops];
      const { note } = listOf([['{listing:1} {listing:2}']], verdicts, x);
      const ids = note?.includes('[{') ? listIn(note).map((e) => e.listing_id) : [];
      return `${ids}${note?.includes(NO_ROOM.trim()) ? ' said' : ''}`;
    };
    const seen = new Set(Array.from({ length: 200 }, (_, i) => of(18_000 + 10 * i)));
    expect([...seen]).toEqual(expect.arrayContaining(['2,1', '2 said', '1', '1 said', ' said']));
  });

  it('makes nothing nameable: a search\u2019s id in it is no id to write', () => {
    const { note, given } = named(3);
    const never = { asked: () => false, counted: () => false };
    const replies = ['{listing:1} {listing:2} {listing:3}'];
    const list = [{ content: JSON.stringify(listIn(note)), isError: false }];
    expect(listIn(note)[0]?.searches).toHaveLength(4);
    expect(knownIds(list, replies, never)).toEqual(knownIds(given, replies, never));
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

  const url = urlOf('one');
  const page = (condition: string, title = 'Acme ZX100') =>
    ({ [url]: { read: { title, condition } } }) as Parameters<Talk['script']>[1];
  async function searchPage(profileId = A, input = 'Acme ZX100') {
    const started = t.search.start({ input, profileId, origin: 'user' });
    if (!started.ok) throw new Error(started.code);
    await t.world.finish(started.searchRunId);
  }
  /** What a request holds: its records of earlier turns, the results of its own calls, its list. */
  function sent(request = t.requests.length - 1) {
    const messages = t.requests[request]?.messages ?? [];
    const last = messages.findLast((m) => m.role === 'user');
    const texts = (last?.role === 'user' ? last.content : []).flatMap((p) =>
      p.type === 'text' ? [p.text] : [],
    );
    const records: Fields[] = messages.flatMap((m) =>
      m.role === 'tool_result' && m.callId.startsWith('kept_') ? [JSON.parse(m.content)] : [],
    );
    const note = texts.find((text) => text.startsWith(NOTE));
    return { records, note, list: listIn(note), own: t.results(request) as Fields[] };
  }

  it.each([
    ['new', 'refurbished', { condition: 'refurbished' }],
    ['refurbished', 'open_box', { condition: 'open_box' }],
    ['refurbished', 'new', {}],
    ['unknown', 'refurbished', { condition: 'refurbished' }],
  ])(
    'a look that read %s says so of then once a read stated %s, and the list what is so now',
    async (was, now, listed) => {
      t.script('Acme ZX100', page(was));
      await searchPage();
      await t.ask(id, 'look at it', asks([look(1)]), says('That.'));
      await t.ask(id, 'and?', says('It is {listing:1}.'));
      // Also while no read says another thing it is as of then: bare, it was taken for now (live, P2-8d-f16).
      expect(sent().records).toMatchObject([{ listing_id: 1, cond_then: was }]);
      for (const name of ['condition', 'cond_was'])
        expect(sent().records[0]).not.toHaveProperty(name);
      await t.world.advance(DAY);
      t.swept(1, { effective: 5_000, statedCondition: now as never });
      await t.ask(id, 'and now?', says('Ok.'));
      const { records, list } = sent();
      expect(records).toMatchObject([{ listing_id: 1, cond_was: was }]);
      for (const name of ['condition', 'cond_then']) expect(records[0]).not.toHaveProperty(name);
      const first = list.find((e) => e.search_id === 1)?.headline;
      // Refurbished when it was searched, it was no first offer, and the list says of it what it said.
      if (first?.store)
        expect(first).toEqual({ store: quoted('store', 'one.example.ca'), ...listed });
      // Beside a look of now there is one condition as of now, and it is that one.
      await t.ask(id, 'look again', asks([look(1)]), says('Ok.'));
      expect(sent().own).toMatchObject([{ condition_when_read: now }]);
      expect(sent().records[0]).toMatchObject({ cond_was: was });
    },
  );

  it('so do the rows of a search and the first listing of a watch', async () => {
    t.script('Acme ZX100', page('new'));
    await t.ask(id, 'find it', asks([search('Acme ZX100')]), says('Found.'));
    await t.watches.runLookup(t.watches.create(A, { input: url }).watch.id);
    t.swept(1, { effective: 5_000 });
    await t.ask(id, 'my watches?', asks([['list_watches', {}]]), says('Those.'));
    await t.world.advance(DAY);
    t.swept(1, { effective: 5_000, statedCondition: 'refurbished' });
    await t.ask(id, 'and?', says('Ok.'));
    const [found, watches] = sent().records;
    expect(found?.listings).toMatchObject([{ listing_id: 1, cond_was: 'new' }]);
    expect(watches?.watches[0].first_tracked_listing).toMatchObject({ cond_was: 'new' });
    expect(JSON.stringify(sent().records)).not.toContain('"condition":');
  });

  /** Three answers of three searches each, after which what stands before them is cut to stubs. */
  async function shelves() {
    for (const three of ['abc', 'def', 'ghi']) {
      for (const k of three) {
        const pages = [...'01234567'].map((s) => [
          urlOf(`shop-${s}-${k}`),
          { read: { title: `Acme ${k}` } },
        ]);
        t.script(`Acme ${k}`, Object.fromEntries(pages));
      }
      const steps = [...three].map((k) => asks([search(`Acme ${k}`)]));
      await t.ask(id, 'find', ...steps, says('Found.'));
    }
  }

  it('so does the stub of a look, and so do the offers in the stub of a search', async () => {
    t.script('Acme ZX100', {
      ...page('refurbished'),
      [urlOf('two')]: { read: { title: 'Acme ZX100', condition: 'new' } },
    });
    await t.ask(id, 'find it', asks([search('Acme ZX100')]), says('Found.'));
    const used = t.listing(url).id;
    await t.ask(id, 'look at it', asks([look(used)]), says(`It is {listing:${used}}.`));
    await shelves();
    const stubs = async () => {
      await t.ask(id, 'and?', says('Ok.'));
      const { records } = sent();
      const stub = records.find((r) => r.listing_id === used);
      const found = records.find((r) => r.search_id === 1);
      for (const r of [stub, found]) expect(r).toHaveProperty('cut_to_fit');
      return [stub, found?.other_offers.find((o: Fields) => o.listing_id === used)];
    };
    for (const of of await stubs()) expect(of).toMatchObject({ cond_then: 'refurbished' });
    await t.world.advance(DAY);
    t.swept(used, { effective: 5_000, statedCondition: 'new' });
    for (const of of await stubs()) {
      expect(of).toMatchObject({ cond_was: 'refurbished' });
      expect(of).not.toHaveProperty('cond_then');
    }
  });

  it('so does what the newest search read of a listing, in a look stored before P2-8d-f5', async () => {
    t.script('Acme ZX100', page('refurbished'));
    await searchPage();
    await t.ask(id, 'look at it', asks([look(1)]), says('That.'));
    const step = schema.runStep;
    const [stored] = t.db.orm.select().from(step).where(eq(step.toolName, 'get_listing')).all();
    const payload = stored?.payload as { content: string };
    const { searches: _, ...now } = JSON.parse(payload.content);
    // Such a look gave the first condition of its own, and the search's row what that had read.
    const last_search = { ...now.last_search, condition: 'refurbished', match: 'exact' };
    const content = JSON.stringify({ ...now, condition_when_read: 'open_box', last_search });
    t.db.orm
      .update(step)
      .set({ payload: { ...payload, content } })
      .where(eq(step.id, stored?.id ?? 0))
      .run();
    await t.world.advance(DAY);
    t.swept(1, { effective: 5_000, statedCondition: 'new' });
    const record = async () => {
      await t.ask(id, 'and?', says('Ok.'));
      return sent().records.find((r) => r.listing_id === 1);
    };
    const then = { cond_was: 'open_box', last_search: { cond_was: 'refurbished' } };
    const whole = await record();
    expect(whole).toMatchObject(then);
    expect(whole).not.toHaveProperty('cut_to_fit');
    await shelves();
    const stub = await record();
    expect(stub).toMatchObject({ cut_to_fit: expect.any(String), ...then });
    expect(JSON.stringify([whole, stub])).not.toContain('"condition":');
  });

  it('and nothing that was sent before is cut for it: no name of a condition is longer than that was', async () => {
    for (const name of Object.values(CONDITION)) {
      expect(name.length).toBeLessThanOrEqual('condition'.length);
    }
    const titles = [...'01234567'].map((s) => [
      urlOf(`shop-${s}`),
      { read: { title: `Acme ${s} `.padEnd(68, 'x') } },
    ]);
    t.script('Acme', Object.fromEntries(titles));
    await t.ask(id, 'find', asks([search('Acme')]), says('Found.'));
    /** What is carried, cut to fit, of titles this much longer: their text is the stored result's. */
    const step = schema.runStep;
    const [stored] = t.db.orm.select().from(step).where(eq(step.toolName, 'search_products')).all();
    const payload = stored?.payload as { content: string };
    const carried = (longer: number) => {
      const content = payload.content.replaceAll('xx"', `xx${'x'.repeat(longer)}"`);
      const changed = {
        ...payload,
        content: content.replaceAll('xx\\"', `xx${'x'.repeat(longer)}\\"`),
      };
      t.db.orm
        .update(step)
        .set({ payload: changed })
        .where(eq(step.id, stored?.id ?? 0))
        .run();
      const none = Object.assign(() => null, { withSearches: () => null });
      const { calls } = carriedBy(t.db, t.store.messages(A, id) ?? [], () => ({}), none);
      const result = [...calls.values()].flat().find((m) => m.role === 'tool_result');
      return result?.role === 'tool_result' ? result.content : '';
    };
    const sizes = Array.from({ length: 60 }, (_, i) => i);
    const before = sizes.map(carried);
    for (const n of [1, 2, 3]) t.swept(n, { effective: 5_000, statedCondition: 'refurbished' });
    const after = sizes.map(carried);
    const rows = (records: readonly string[]) => records.map((r) => JSON.parse(r).listings);
    for (const [i, now] of rows(after).entries()) {
      const was = rows(before)[i];
      // The three bytes that the three names are shorter by can let one row more in, and take none out.
      expect(now.length).toBeGreaterThanOrEqual(was.length);
      const named = JSON.stringify(now.slice(0, was.length)).replaceAll(
        '"cond_was"',
        '"cond_then"',
      );
      expect(named).toBe(JSON.stringify(was));
    }
    expect(after.every((r) => r.split('"cond_was"').length === 4)).toBe(true);
    // Rows were cut in some of them, or this would show nothing.
    expect(new Set(before.map((r) => JSON.parse(r).listings.length)).size).toBeGreaterThan(1);
  });

  it('every stored search is looked through, however many are newer', async () => {
    t.script('Acme ZX100', page('new'));
    await searchPage();
    const run = schema.searchRun;
    const [first] = t.db.orm.select().from(run).all();
    if (first === undefined) throw new Error('no search');
    const { id: _, ...copy } = first;
    // As many newer ones that hold it too as are read at a time, each for another product.
    const more = Array.from({ length: SEARCHES_PER_PAGE }, (_, i) => ({
      ...copy,
      input: `ZX${i}`,
    }));
    t.db.orm.insert(run).values(more).run();
    const all = storedReads(t.db).judged(A, [1]).get(1) ?? [];
    expect(all).toHaveLength(SEARCHES_PER_PAGE + 1);
    expect(all.at(-1)).toMatchObject({ searchId: first.id, input: 'Acme ZX100' });
  });

  it('a watch\u2019s first listing has the condition that a look at it has, also where a search read it last', async () => {
    t.script('Acme ZX100', page('new'));
    await searchPage();
    await t.watches.runLookup(t.watches.create(A, { input: url }).watch.id);
    t.swept(1, { effective: 5_000 });
    await t.world.advance(DAY);
    t.script('Acme ZX100', page('refurbished'));
    await searchPage();
    await t.ask(id, 'and?', asks([look(1), ['list_watches', {}]]), says('Ok.'));
    const [looked, watches] = sent().own;
    expect(looked?.condition_when_read).toBe('refurbished');
    expect(watches?.watches[0].first_tracked_listing.condition).toBe('refurbished');
  });

  it('a condition that only another profile\u2019s search read is said, and not when that was', async () => {
    t.script('Acme ZX100', page('new'));
    await searchPage();
    await t.world.advance(DAY);
    t.script('Acme ZX100', page('refurbished'));
    await searchPage(B);
    await t.ask(id, 'look at it', asks([look(1)]), says('That.'));
    expect(sent().own).toMatchObject([
      {
        condition_when_read: 'refurbished',
        condition_read_at: null,
        last_search: { search_id: 1 },
      },
    ]);
    // Nor is that search among those that made something of it.
    expect(sent().own[0]?.searches).toHaveLength(1);
  });

  it('a page called refurbished in its title alone: which search placed it among the used ones', async () => {
    t.script('Acme ZX100', page('new', 'Acme ZX100, refurbished'));
    await searchPage();
    t.answered(id, 'It is {listing:1}.');
    await t.ask(id, 'and?', says('Ok.'));
    const made = { match: 'exact', group: 'used', started_by: 'the person' };
    expect(sent().list).toEqual([
      {
        ...{ listing_id: 1, store: quoted('store', 'one.example.ca') },
        title_condition: 'refurbished',
        searches: [{ by_search: 1, looked_for: quoted('query', 'Acme ZX100'), ...made }],
      },
    ]);
  });

  it('the next offer of a stub is not given once its page is gone', async () => {
    const shelf = async (name: string) => {
      const key = name.replace(/\W/g, '').toLowerCase();
      const pages = [...'01234567'].map((s) => [
        urlOf(`shop-${s}-${key}`),
        { read: { title: name } },
      ]);
      t.script(name, Object.fromEntries(pages));
      await t.ask(id, 'find', asks([search(name)]), says('Found.'));
    };
    for (const k of ['ZX100', ...'abcdef']) await shelf(`Acme ${k}`);
    const first = async () => {
      await t.ask(id, 'and?', says('Ok.'));
      return sent().records.find((r) => r.search_id === 1);
    };
    const [before] = (await first())?.other_offers ?? [];
    expect(before).toMatchObject({ listing_id: 2 });
    const goneAt = new Date(t.world.clock.ms).toISOString();
    t.db.orm.update(schema.listing).set({ goneAt }).where(eq(schema.listing.id, 2)).run();
    const after = await first();
    expect(after).toMatchObject({ cut_to_fit: expect.any(String), headline: { listing_id: 1 } });
    expect(after).not.toHaveProperty('other_offers');
  });

  it('where the money is short what the searches made of a listing goes first, before any call', async () => {
    const pages = Object.fromEntries(
      [...'01234567'].map((s) => [urlOf(`s-${s}`), { read: { title: 'Sonex XM4 headphones' } }]),
    );
    /** The same talk, and what its next turn is sent at this price. */
    const at = async (nanos: number) => {
      t.dispose();
      t = new Talk();
      id = await t.open();
      t.script('Sonex XM4', pages);
      await t.ask(id, 'find the XM4', asks([search('Sonex XM4')]), says('Found.'));
      t.script('Sonex XM5', pages);
      await searchPage(A, 'Sonex XM5');
      await t.ask(id, 'and?', says('Take {listing:3}.'));
      const dear = { inputNanosPerMTok: nanos, outputNanosPerMTok: 5 * nanos };
      const standard = { ...PRICES.standard, ...dear, cacheWriteNanosPerMTok: 1.25 * nanos };
      t.prices = { ...PRICES, standard };
      t.requests.length = 0;
      await t.ask(id, 'so?', says('Ok.'));
      return sent(0);
    };
    const whole = await at(100_000_000);
    expect(whole.list).toMatchObject([
      { listing_id: 3, searches: [{ match: 'other_model' }, { match: 'exact' }] },
    ]);
    // The highest price at which it stands there, and just above that one.
    let [low, high] = [100_000_000, 4_000_000_000];
    while (high - low > 1_000_000) {
      const middle = Math.round((low + high) / 2);
      if ((await at(middle)).note?.includes('searches')) low = middle;
      else high = middle;
    }
    expect((await at(low)).records).toEqual(whole.records);
    const less = await at(high);
    expect(less.note).toBeUndefined();
    expect(less.records).toEqual(whole.records);
  }, 60_000);
});
