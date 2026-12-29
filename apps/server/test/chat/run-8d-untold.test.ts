// P2-8d-f2: no id stands in what a turn is sent without its shop (untold.ts): what no record says is
// said once, in a list of code's beside the person's new message. Since P2-8d-f5 the list also gives what
// every search made of a listing that a reply named: run-8d-verdicts.test.ts.
import { schema } from '@agentic-dasher/db';
import type { Message } from '@agentic-dasher/llm';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CARRIED_MAX_BYTES, CARRIED_MORE_BYTES } from '../../src/chat/carried-fit.ts';
import { knownIds } from '../../src/chat/reply.ts';
import { SENTENCES } from '../../src/chat/sentences.ts';
import { withStarters } from '../../src/chat/starters.ts';
import { storedReads } from '../../src/chat/stored.ts';
import { noteBytes, UNTOLD_MAX_BYTES, untoldBy } from '../../src/chat/untold.ts';
import { A, urlOf } from './harness.ts';
import { asks, type Call, PRICES, says, Talk, wordsOf } from './run-harness.ts';

const search = (query: string): Call => ['search_products', { query }];
const look = (listing: number): Call => ['get_listing', { listing_id: listing }];
const NOTE = 'Note from code: these ';
const asked = (text: string) => `<data name="query">${JSON.stringify(text)}</data>`;
/** What the searches for the XM5 and the XM4 made of a page with an XM4. */
const both = [
  { by_search: 2, looked_for: asked('Sonex XM5'), match: 'other_model' },
  { by_search: 1, looked_for: asked('Sonex XM4'), match: 'exact' },
];
/** The same with who started each: the second one `second`, the first the model. */
const bothBy = (second: 'the person' | 'the chat') =>
  both.map((s) => ({ ...s, started_by: s.by_search === 2 ? second : 'the chat' }));
interface Said {
  readonly listing_id?: number;
  readonly search_id?: number;
  readonly store?: string;
  readonly [field: string]: unknown;
}
/**
 * That who started each search has no room left in what was sent (P2-8d-f27): said in the list alone it
 * is past the bytes of all of it. The facts given last (P2-8d-f18) take what there is before it.
 */
function expectNoRoomForStarters(calls: readonly Message[], note: string | undefined) {
  const starters = (ids: readonly number[]) => new Map(ids.map((id) => [id, 'the chat'] as const));
  const said = withStarters({ calls: new Map(), list: note ?? null }, starters).list;
  expect(said).toContain('started_by');
  const beside = (list: string | null) =>
    Buffer.byteLength(JSON.stringify(calls)) + noteBytes(list);
  const most = CARRIED_MAX_BYTES + CARRIED_MORE_BYTES;
  expect(beside(note ?? null)).toBeLessThanOrEqual(most);
  expect(beside(said)).toBeGreaterThan(most);
}
/** The list in a note. */
const listIn = (note: string | undefined): Said[] =>
  note === undefined ? [] : JSON.parse(note.slice(note.indexOf('[{')));

describe('in a conversation', () => {
  let t: Talk;
  let id: number;
  beforeEach(async () => {
    t = new Talk();
    id = await t.open();
  });
  afterEach(() => t.dispose());

  /** One answer that rests on a search which finds eight shops, the second one's refurbished. */
  async function answer(name: string, reply: (listing: (shop: number) => number) => string) {
    const key = name.replace(/\W/g, '').toLowerCase();
    const url = (shop: number) => urlOf(`shop-${shop}-${key}`);
    const page = (shop: number) => ({
      read: {
        title: `${name} kettle`,
        ...(shop === 1 ? { condition: 'refurbished' as const } : {}),
      },
    });
    t.script(
      name,
      Object.fromEntries([...'01234567'].map((s) => [url(Number(s)), page(Number(s))])),
    );
    await t.ask(id, `find ${name}`, asks([search(name)]), says('Found.'));
    await t.ask(id, 'and?', says(reply((shop) => t.listing(url(shop)).id)));
    return (shop: number) => t.listing(url(shop)).id;
  }
  /** What the next turn is sent: its notes from code, its records, and what is kept of the talk. */
  async function next(reply = 'Ok.') {
    t.requests.length = 0;
    const view = await t.ask(id, 'and now?', says(reply), says(reply));
    t.steps.length = 0;
    const messages = t.requests[0]?.messages ?? [];
    const last = messages.at(-1);
    const texts = (last?.role === 'user' ? last.content : []).flatMap((p) =>
      p.type === 'text' ? [p.text] : [],
    );
    const calls = messages.filter(
      (m) =>
        m.role === 'tool_result' || (m.role === 'assistant' && m.content[0]?.type === 'tool_call'),
    );
    return {
      words: wordsOf(view),
      note: texts.find((text) => text.startsWith(NOTE)),
      texts,
      calls,
      results: calls.flatMap((m) => (m.role === 'tool_result' ? [m] : [])),
      said: messages.filter((m) => m.role === 'user').length,
    };
  }
  /** Answers of three searches each, whose rows fill what there is: the talk before them is cut. */
  async function filled(keys: string) {
    for (const k of keys) {
      const names = [1, 2, 3].map((n) => `Acme ${k} ${'xyz'[n - 1]}`);
      for (const [n, name] of names.entries()) {
        const urls = [...'01234567'].map((shop) => urlOf(`shop-${shop}-${k.toLowerCase()}${n}`));
        t.script(name, Object.fromEntries(urls.map((url) => [url, { read: { title: name } }])));
      }
      await t.ask(id, 'find', ...names.map((name) => asks([search(name)])), says('Found.'));
    }
  }

  it('an offer an earlier reply named, whose row is cut: its shop and that it is refurbished', async () => {
    let named = 0;
    let other = 0;
    await answer('Zed', (listing) => {
      [named, other] = [listing(1), listing(5)];
      return `There are {listing:${named}} and {store:${other}}.`;
    });
    await filled('ABCDEFGH');
    const { note, calls, results, words, texts } = await next(`Without it: {listing:${named}}.`);
    expect(JSON.stringify(results)).not.toMatch(/shop-[15]-zed/);
    // Before, the reply was accepted all the same and the model was told of neither shop.
    expect(words).toBe('Without it: <listing>.');
    expect(listIn(note)).toEqual([
      { listing_id: other, store: expect.stringContaining('"shop-5-zed.example.ca"') },
      {
        ...{ listing_id: named, store: expect.stringContaining('"shop-1-zed.example.ca"') },
        condition: 'refurbished',
      },
    ]);
    // Beside the words of the person and not in them, and within the same bytes as the records.
    expect(texts).toEqual([note, 'and now?']);
    expect(t.store.userMessagesOf(1, id)).toContain('and now?');
    const bytes = Buffer.byteLength(JSON.stringify(calls)) + noteBytes(note ?? null);
    expect(bytes).toBeLessThanOrEqual(CARRIED_MAX_BYTES + CARRIED_MORE_BYTES);
  });

  it('its bytes are taken from what the records have, so they give way to it', async () => {
    await answer('Zed', (listing) =>
      [0, 1, 2, 3, 4, 5, 6, 7].map((shop) => `{listing:${listing(shop)}}`).join(' '),
    );
    await filled('ABCDEFGH');
    const { note, calls } = await next();
    expect(listIn(note).map((l) => l.listing_id)).toHaveLength(8);
    const [own, list] = [Buffer.byteLength(JSON.stringify(calls)), noteBytes(note ?? null)];
    const most = CARRIED_MAX_BYTES + CARRIED_MORE_BYTES;
    expect(own + list).toBeLessThanOrEqual(most);
    expect(own + list).toBeGreaterThan(most - 1_024);
    // One turn later the answer that named them is no longer sent, and nothing brings them back.
    expect((await next()).texts).toEqual(['and now?']);
  });

  it('of an offer that a later search for a similar product judged: what each of the two made of it, with what it looked for', async () => {
    const pages = (key: string, title: string) =>
      [...'01234567'].map((s) => [urlOf(`shop-${s}-${key}`), { read: { title } }] as const);
    const four = pages('a', 'Sonex XM4 headphones');
    t.script('Sonex XM4', Object.fromEntries(four));
    await t.ask(id, 'find the Sonex XM4', asks([search('Sonex XM4')]), says('Found.'));
    const other = t.listing(urlOf('shop-3-a')).id;
    await t.ask(id, 'and?', says(`Take {headline:1}, or {listing:${other}}.`));
    // The next search finds the same pages, and to it they are another model.
    const five = pages('b', 'Sonex XM5 headphones').slice(0, 3);
    t.script('Sonex XM5', Object.fromEntries([...four, ...five]));
    await t.ask(id, 'and the Sonex XM5?', asks([search('Sonex XM5')]), says('Found.'));
    expect(storedReads(t.db).listing(1, other)?.found).toMatchObject({
      searchId: 2,
      row: { relation: 'other_model' },
    });
    await filled('ABCDEFG');
    const { note, words, calls, results } = await next(`{headline:1} or {listing:${other}}.`);
    expect(words).toBe('<headline> or <listing>.');
    // On screen both are exact, as search 1 judged them.
    const store = (shop: number) => expect.stringContaining(`"shop-${shop}-a.example.ca"`);
    expect(listIn(note)).toEqual([
      { search_id: 1, headline: { store: store(0) } },
      { listing_id: other, searches: both },
    ]);
    expectNoRoomForStarters(calls, note);
    // Search 1 is no longer among the messages. The stub of search 2 names the offer a reply named, with
    // its shop and what that search made of it, below the call that says what it looked for.
    const at = results.findIndex((m) => JSON.parse(m.content).search_id === 2);
    expect(JSON.parse(results[at]?.content ?? '{}').other_offers).toContainEqual({
      ...{ listing_id: other, store: store(3), match: 'other_model' },
    });
    expect(calls[2 * at]).toMatchObject({ content: [{ arguments: { query: 'Sonex XM5' } }] });
  });

  /**
   * The Sonex XM4 is looked for in the chat, then the XM5, which finds the same pages and calls them
   * another model; only then does a reply name one of the first, and no tool of its run showed it.
   */
  async function namedAfterBoth(second: 'in the chat' | 'on the search page') {
    const pages = (key: string, title: string) =>
      [...'01234567'].map((s) => [urlOf(`shop-${s}-${key}`), { read: { title } }] as const);
    const four = pages('a', 'Sonex XM4 headphones');
    t.script('Sonex XM4', Object.fromEntries(four));
    await t.ask(id, 'find the Sonex XM4', asks([search('Sonex XM4')]), says('Found.'));
    const five = pages('b', 'Sonex XM5 headphones').slice(0, 3);
    t.script('Sonex XM5', Object.fromEntries([...four, ...five]));
    if (second === 'in the chat') {
      await t.ask(id, 'and the Sonex XM5?', asks([search('Sonex XM5')]), says('Found.'));
    } else {
      const started = t.search.start({ input: 'Sonex XM5', profileId: A, origin: 'user' });
      if (!started.ok) throw new Error(started.code);
      await t.world.finish(started.searchRunId);
    }
    const listing = t.listing(urlOf('shop-3-a')).id;
    const reply = `{store:${listing}} sells it: {listing:${listing}}.`;
    const view = await t.ask(id, 'who else sells the XM4?', says(reply));
    expect(wordsOf(view)).toBe('<store> sells it: <listing>.');
    const pins = t.store.messages(A, id)?.flatMap((m) => (m.author === 'assistant' ? m.pins : []));
    // Its pin is the newest search's, though the reply was about the first.
    expect(pins?.at(-1)?.listings).toMatchObject([
      { listingId: listing, judged: { searchId: 2, relation: 'other_model' } },
    ]);
    return { listing_id: listing, store: expect.stringContaining('"shop-3-a.example.ca"') };
  }

  it('of an offer pinned to a search made on the search page: what that one made of it, only beside what the other did', async () => {
    const its = await namedAfterBoth('on the search page');
    await filled('AB');
    const { note, results } = await next();
    expect(JSON.stringify(results)).not.toContain('other_model');
    // The stub of search 1 names it, with its shop and what search 1 made of it. What search 2 made of it
    // stands in no record, so the list says both, and no shop again.
    expect(listIn(note)).toEqual([{ listing_id: its.listing_id, searches: bothBy('the person') }]);
    expect(JSON.parse(results[0]?.content ?? '{}')).toMatchObject({
      ...{ search_id: 1, other_offers: expect.arrayContaining([{ ...its, match: 'exact' }]) },
    });
  });

  it('of an offer pinned to a search of which only the id is in view: the same', async () => {
    const its = await namedAfterBoth('on the search page');
    await filled('AB');
    const other = t.listing(urlOf('shop-5-a')).id;
    await t.ask(id, 'and the other?', asks([look(other)]), says(`It is {listing:${other}}.`));
    const { note, calls, results } = await next();
    // Of the look at another offer both searches are said, each with what it looked for.
    const records = results.map((m) => JSON.parse(m.content));
    expect(records.at(-1)).toMatchObject({ listing_id: other, last_search: { search_id: 2 } });
    expect(records.map((r) => r.search_id)).not.toContain(2);
    expect(records.at(-1).searches).toMatchObject([
      { by_search: 2, looked_for: '<data name="query">"Sonex XM5"</data>', match: 'other_model' },
      { by_search: 1, looked_for: '<data name="query">"Sonex XM4"</data>', match: 'exact' },
    ]);
    // That is the one place where the text of search 2 stands: as quoted data, in the look.
    expect(JSON.stringify(calls).split('XM5')).toHaveLength(2);
    // The list says of search 2 its first offer's shop. What it made of the offer that the reply named
    // stands in the list alone, with its text: search 1's stub says what that one did.
    expect(listIn(note)).toEqual([
      {
        ...{ search_id: 2, started_by: 'the person' },
        headline: { store: expect.stringContaining('"shop-0-b.example.ca"') },
      },
      { listing_id: its.listing_id, searches: bothBy('the person') },
    ]);
    expect(note?.split('XM5')).toHaveLength(2);
    expect(records[0]).toMatchObject({
      ...{ search_id: 1, other_offers: expect.arrayContaining([{ ...its, match: 'exact' }]) },
    });
    const saysOther = records.filter((r) => JSON.stringify(r).includes('other_model'));
    expect(saysOther.map((r) => r.listing_id)).toEqual([other]);
  });

  it('of an offer pinned to a search of the chat: nothing while the records of both are sent, and then what both made of it', async () => {
    const its = await namedAfterBoth('in the chat');
    await filled('AB');
    const { note, calls, results } = await next();
    // Both searches are there, each with what it looked for, so the id says which one speaks.
    expect(calls.slice(0, 4)).toMatchObject([
      { content: [{ arguments: { query: 'Sonex XM4' } }] },
      {},
      { content: [{ arguments: { query: 'Sonex XM5' } }] },
      {},
    ]);
    expect(results.map((m) => JSON.parse(m.content)).slice(0, 2)).toMatchObject([
      { search_id: 1, asked_for: '{asked:1}' },
      { search_id: 2, asked_for: '{asked:2}' },
    ]);
    // Each says it in its own stub, so that the list has nothing left to say.
    expect(results.map((m) => JSON.parse(m.content)).slice(0, 2)).toMatchObject([
      { other_offers: expect.arrayContaining([{ ...its, match: 'exact' }]) },
      { other_offers: expect.arrayContaining([{ ...its, match: 'other_model' }]) },
    ]);
    expect(note).toBeUndefined();
    // Once those records are no longer sent, the list says it, beside its shop.
    await filled('CDEFG');
    const later = await next();
    expect(later.results.map((m) => JSON.parse(m.content).search_id)).not.toContain(2);
    expect(listIn(later.note)).toEqual([{ ...its, searches: both }]);
    expectNoRoomForStarters(later.calls, later.note);
  });

  it('of an offer whose title alone says that it is refurbished: that it does', async () => {
    const page = (s: string) => ({
      read: {
        title: `Acme Zed kettle${s === '0' ? ', refurbished' : ''}`,
        condition: 'new' as const,
      },
    });
    t.script(
      'Acme Zed',
      Object.fromEntries([...'01234567'].map((s) => [urlOf(`shop-${s}-z`), page(s)])),
    );
    await t.ask(id, 'find the Acme Zed', asks([search('Acme Zed')]), says('Found.'));
    const its = t.listing(urlOf('shop-0-z')).id;
    await t.ask(id, 'look at it', asks([look(its)]), says(`There is {listing:${its}}.`));
    await filled('ABCDEFGH');
    // The look came back as a stub, which says it with the search that read the title.
    const { note, results } = await next();
    expect(results.map((m) => JSON.parse(m.content))).toContainEqual(
      expect.objectContaining({
        listing_id: its,
        last_search: { search_id: 1, title_condition: 'refurbished' },
      }),
    );
    expect(listIn(note).map((l) => l.listing_id)).not.toContain(its);
  });

  it('no list where the records say of every id at which shop it is', async () => {
    await answer('Zed', (listing) => `That is {listing:${listing(1)}}, of {asked:1}.`);
    expect((await next()).texts).toEqual(['and now?']);
  });

  it('nothing of what the list names that could not be named already', async () => {
    const listing = await t.found();
    await t.ask(id, 'what is that?', asks([look(listing)]), says('That.'));
    const { note, words } = await next('{headline:1}, {listing:2}.');
    // A search the listing's record names: its first offer's shop, and no id of that offer.
    expect(listIn(note)).toEqual([
      {
        ...{ search_id: 1, started_by: 'the person' },
        headline: { store: expect.stringContaining('shop.example.ca') },
      },
    ]);
    expect(words).toBe(SENTENCES.figures);
  });

  it('where the money is short: the calls go first, then the list, then the oldest words', async () => {
    const names: number[] = [];
    for (const k of 'ABCD') {
      await answer(`Acme ${k}`, (listing) => {
        names.push(listing(3));
        return `See {listing:${listing(3)}}.`;
      });
    }
    const seen = new Set<string>();
    for (let nanos = 800_000_000; nanos < 2_000_000_000; nanos += 25_000_000) {
      const dear = { inputNanosPerMTok: nanos, outputNanosPerMTok: 5 * nanos };
      const standard = { ...PRICES.standard, ...dear, cacheWriteNanosPerMTok: 1.25 * nanos };
      t.prices = { ...PRICES, standard };
      const talk = t.store.messages(1, id)?.filter((m) => m.author === 'user').length ?? 0;
      // Named again each time, so that they stay in view.
      const { note, results, said } = await next(names.map((n) => `{listing:${n}}`).join(' '));
      if (said === 0) break;
      const whole = said === Math.min(talk + 1, 10);
      seen.add(`${results.length > 0} ${note !== undefined} ${whole}`);
      if (note === undefined && results.length === 0) continue;
      // No word went for it, and it says of each that the records left do not.
      expect(whole).toBe(true);
      const told = JSON.stringify(results);
      const listed = listIn(note).map((l) => l.listing_id);
      for (const one of names) {
        expect(listed.includes(one) || told.includes(`\\"listing_id\\":${one},`)).toBe(true);
      }
    }
    // Calls and list; the list alone; neither, with every word and then without the oldest.
    expect([...seen]).toEqual(expect.arrayContaining(['true true true', 'false true true']));
    expect([...seen].some((s) => s.startsWith('false false'))).toBe(true);
  }, 60_000);
});

describe('the list', () => {
  const listingOf = (n: number, more: object = {}) => ({
    listing: { id: n, host: `shop-${n}.example`, condition: 'new', gone: false, ...more },
    found: null,
    watchIds: [],
  });
  const row = (n: number) => ({
    ...{
      listingId: n,
      observationId: null,
      observedAt: null,
      price: null,
      relation: 'accessory_or_part',
    },
    ...{ apart: 'not_the_product', condition: 'used', titleCondition: 'refurbished' },
  });
  const ranked = (first: number | null, apart: readonly object[] = []) => ({
    kind: 'ranked',
    result: {
      ...{ groups: { exact: [], substitute: [], used: [] }, apart },
      ...{
        headline: first && {
          ...{ listingId: first, observationId: null },
          condition: apart.length ? 'used' : 'new',
        },
        noHeadline: null,
      },
    },
  });
  /** What the search the reply named a listing from made of it. */
  const pin = (listingId: number, relation: string | null, apart: string | null = null) => ({
    ...{ listingId, observationId: null },
    judged: relation && {
      ...{ searchId: 7, observationId: null, relation, apart },
      titleCondition: relation === 'exact' ? null : 'refurbished',
    },
  });
  /**
   * The list with these stored listings, where search 7 put 70 first and search 8 nothing: beside these
   * replies, each with its pins, the first of which rests on these results.
   */
  const listOf = (
    replies: readonly (string | readonly [string, ...ReturnType<typeof pin>[]])[],
    results: readonly object[] = [],
    own = listingOf,
    stated: Readonly<Record<number, string>> = {},
  ) => {
    const stored = {
      ownsSearch: (_: number, search: number) => search < 9,
      ownListings: (_: number, ids: readonly number[]) =>
        new Map(ids.filter((n) => n < 5_000).map((n) => [n, own(n)])),
      // Of any other the column is all there is.
      lastStated: (ids: readonly number[]) =>
        new Map(ids.flatMap((n) => (stated[n] ? [[n, { condition: stated[n], read: null }]] : []))),
    };
    const services = {
      stored,
      search: {
        get: (n: number) => ({
          result: n === 6 ? ranked(60, [row(60)]) : ranked(n === 7 ? 70 : null),
        }),
      },
    } as unknown as Parameters<typeof untoldBy>[0];
    const said = replies.map((reply) => (typeof reply === 'string' ? ([reply] as const) : reply));
    const messages = ([[''], ...said] as const).map(([text, ...listings], id) => ({
      ...{ id, author: 'assistant', text, pins: { listings, headlines: [] } },
    }));
    const given = results.map((r) => ({
      ...{ role: 'tool_result', callId: 'c', name: 'n' },
      ...{ content: JSON.stringify(r), isError: false },
    }));
    const untold = untoldBy(services, 1) as (...args: unknown[]) => string | null;
    return { note: untold(messages, new Map([[0, given]])), given };
  };

  it('is of each id in view that no record tells the shop of, the one named last first', () => {
    const replies = ['{listing:1} {price:2} {headline:7}', '{store:3} {headline:8} {watch:4}'];
    const { note } = listOf(replies, [{ listing_id: 2, store: 's' }]);
    const store = (n: number) => `<data name="store">"shop-${n}.example"</data>`;
    expect(listIn(note ?? undefined)).toEqual([
      { search_id: 8, headline: { none_because: 'no_result' } },
      { listing_id: 3, store: store(3) },
      { search_id: 7, headline: { store: store(70) } },
      { listing_id: 1, store: store(1) },
    ]);
  });

  it('is of a first offer whose shop no record says, and not of one that is told', () => {
    const headline = { listing_id: 70 };
    expect(listIn(listOf([], [{ search_id: 7, headline }]).note ?? undefined)).toMatchObject([
      { search_id: 7, headline: { store: expect.stringContaining('shop-70.example') } },
      { listing_id: 70 },
    ]);
    expect(listOf([], [{ search_id: 7, headline: { ...headline, store: 's' } }]).note).toBeNull();
    const listings = [{ listing_id: 70, store: 's' }];
    expect(listOf([], [{ search_id: 7, headline, listings }]).note).toBeNull();
    expect(listOf([], [{ search_id: 8, headline: { listing_id: null } }]).note).toBeNull();
    // A listing's record names the search that found it, and says nothing of its first offer.
    const looked = { listing_id: 5, store: 's', last_search: { search_id: 7 } };
    expect(listIn(listOf([], [looked]).note ?? undefined)).toMatchObject([{ search_id: 7 }]);
    expect(listOf([], [looked, { search_id: 7, headline, listings }]).note).toBeNull();
  });

  const facts = (note: string | null) =>
    listIn(note ?? undefined).map(({ store: _, ...rest }) => rest);

  /** A record in which search 7 stands, whose first offer's shop it says. */
  const SEVEN = { search_id: 7, headline: { listing_id: 70, store: 's' } };

  it('says what of the page is out of the ordinary now, and what the search of its pin made of it', () => {
    // Its newest search calls each an accessory: what counts is the pin of the reply.
    const own = (n: number) => ({
      ...listingOf(n, n === 1 ? { gone: true, condition: 'used' } : {}),
      found: { searchId: 9, row: row(n) },
    });
    const replies = [
      ['{listing:1} {price:2}', pin(1, 'exact'), pin(2, 'other_model', 'outlier')],
      ['{listing:3} {listing:4}', pin(3, 'exact'), pin(4, null)],
      ['{listing:5}', pin(5, 'exact', 'outlier')],
    ] as const;
    const rest = [{ listing_id: 4 }, { listing_id: 3 }];
    const gone = { listing_id: 1, condition: 'used', page_gone: true };
    expect(facts(listOf(replies, [SEVEN], own as never).note)).toEqual([
      { listing_id: 5, by_search: 7, set_apart_because: 'outlier' },
      ...rest,
      {
        ...{ listing_id: 2, title_condition: 'refurbished' },
        ...{ by_search: 7, match: 'other_model', set_apart_because: 'outlier' },
      },
      gone,
    ]);
    // Search 7 stands in nothing that is sent: what the title states is no search's judgement.
    expect(facts(listOf(replies, [], own as never).note)).toEqual([
      { listing_id: 5 },
      ...rest,
      { listing_id: 2, title_condition: 'refurbished' },
      gone,
    ]);
  });

  it('says nothing of a search\u2019s where the pins of the replies that name an offer differ', () => {
    const [exact, other] = [pin(2, 'exact'), pin(2, 'other_model')];
    const said = (...replies: Parameters<typeof listOf>[0]) => facts(listOf(replies, [SEVEN]).note);
    expect(said(['{listing:2}', exact], ['{store:2}', other])).toEqual([{ listing_id: 2 }]);
    // Of one that names it, but was stored before there were pins, the same.
    expect(said(['{listing:2}', other], '{listing:2}')).toEqual([{ listing_id: 2 }]);
    expect(said(['{listing:2}', other], ['{listing:2}', other])).toMatchObject([
      { by_search: 7, match: 'other_model' },
    ]);
    // The same match and another reason it was set apart are not the same.
    const apart = pin(2, 'other_model', 'outlier');
    expect(said(['{listing:2}', other], ['{listing:2}', apart])).toEqual([{ listing_id: 2 }]);
    // Where another search made the same of it, the id is that of the pin of the oldest reply.
    const later = {
      ...other,
      judged: { ...(other.judged as object), searchId: 8 },
    } as typeof other;
    const both = [SEVEN, { ...SEVEN, search_id: 8 }];
    const replies = [['{listing:2}', other] as const, ['{listing:2}', later] as const];
    expect(facts(listOf(replies, both).note)).toMatchObject([{ by_search: 7 }]);
    expect(facts(listOf(replies.toReversed(), both).note)).toMatchObject([{ by_search: 8 }]);
  });

  it('states no match and no set-apart reason of a listing but with the id of a search whose own record is sent and whose row says it', () => {
    let seed = 128;
    const r = (n: number) => {
      seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;
      return Math.floor((seed / 2 ** 32) * n);
    };
    /** What search `s` made of listing `n`: each search another thing. */
    const made = (s: number, n: number) => ({
      relation: ['exact', 'other_model', 'accessory_or_part'][(s + n) % 3] as string,
      apart: (s * n) % 4 === 0 ? 'outlier' : null,
    });
    const seen = { stated: 0, withheld: 0 };
    for (let i = 0; i < 400; i++) {
      const replies = Array.from({ length: 1 + r(4) }, () => {
        const [n, s] = [1 + r(6), 1 + r(5)];
        const { relation, apart } = made(s, n);
        const judged = { searchId: s, observationId: null, relation, apart, titleCondition: null };
        const words = `{listing:${n}}${r(4) === 0 ? ` {headline:${1 + r(5)}}` : ''}`;
        return [words, { ...pin(n, null), judged }] as never;
      }) as Parameters<typeof listOf>[0];
      const records = Array.from({ length: r(3) }, () => ({ ...SEVEN, search_id: 1 + r(5) }));
      // A look at another listing holds a search's id too, and so do the words of a reply.
      const looks = Array.from({ length: r(3) }, () => ({
        ...{ listing_id: 90, store: 's', last_search: { search_id: 1 + r(5) } },
      }));
      const { note } = listOf(replies, [...records, ...looks]);
      const sent = records.map((x) => x.search_id);
      for (const { listing_id: n, by_search: s, match, set_apart_because: apart } of listIn(
        note ?? undefined,
      )) {
        if (n === undefined) continue;
        if (match === undefined && apart === undefined) {
          expect(s).toBeUndefined();
          seen.withheld++;
          continue;
        }
        expect(sent).toContain(s);
        const { relation, apart: why } = made(Number(s), n);
        expect([match ?? 'exact', apart ?? null]).toEqual([relation, why]);
        seen.stated++;
      }
    }
    expect(Math.min(seen.stated, seen.withheld)).toBeGreaterThan(50);
  });

  it('claims of a judgement which search made it, by id, and not that the offer was named from it', () => {
    const { note } = listOf([['{listing:2}', pin(2, 'other_model')]], [SEVEN]);
    expect(note?.slice(0, note.indexOf(' [{'))).toBe(
      'Note from code: these ids stand above, and no record says at which shop they are. ' +
        'Beside one may stand what is out of the ordinary: condition, title_condition, page_gone, ' +
        'match, set_apart_because. The last two are what the search whose id is given with them ' +
        '(by_search or search_id) made of it; another search may have looked for another product.',
    );
    // The field that sentence names is the one that stands there.
    expect(listIn(note ?? undefined)).toMatchObject([{ listing_id: 2, by_search: 7 }]);
  });

  it('says of a first offer what its own search made of it, with the condition a read stated last', () => {
    const made = { match: 'accessory_or_part', set_apart_because: 'not_the_product' };
    const first = (stated?: Record<number, string>) =>
      listIn(listOf(['{headline:6}'], [], undefined, stated).note ?? undefined)[0];
    expect(first({ 60: 'refurbished' })).toMatchObject({
      search_id: 6,
      headline: { ...made, condition: 'refurbished', title_condition: 'refurbished' },
    });
    // The search read `used`, and a later read said new: beside a look that says so it would contradict.
    expect(first()).toMatchObject({ headline: { ...made, title_condition: 'refurbished' } });
    expect(first()?.headline).not.toHaveProperty('condition');
  });

  it('says the condition a read of a listing stated last, not the first one, which its row keeps', () => {
    const of = (first: string, last?: string) => {
      const own = (n: number) => listingOf(n, { condition: first });
      const stated: Record<number, string> = last ? { 1: last } : {};
      const [entry] = listIn(listOf(['{listing:1}'], [], own as never, stated).note ?? undefined);
      return entry?.condition;
    };
    expect(of('new', 'refurbished')).toBe('refurbished');
    expect(of('refurbished', 'new')).toBeUndefined();
    expect(of('refurbished')).toBe('refurbished');
  });

  it('says nothing of a listing or a search that is not the profile\u2019s', () => {
    expect(listOf(['{listing:6000} {headline:9}']).note).toBeNull();
  });

  it('makes nothing nameable: each id in it is one the check accepts without it', () => {
    const replies = ['{listing:1} {headline:7}'];
    const { note, given } = listOf(replies);
    const never = { asked: () => false, counted: () => false };
    const without = knownIds(given, replies, never);
    const withIt = knownIds(
      [{ content: JSON.stringify(listIn(note ?? '')), isError: false }],
      replies,
      never,
    );
    expect(withIt).toEqual(without);
  });

  it('is 4 KiB at most, the ones named longest ago left out, and then it says so', () => {
    const more = 'There are more of which nothing is said here.';
    const few = Array.from({ length: 20 }, (_, i) => `{listing:${i + 1}}`);
    expect(listOf(few).note).not.toContain(more);
    const many = Array.from({ length: 200 }, (_, i) => `{listing:${i + 1}}`);
    const { note } = listOf(many);
    expect(note).toContain(more);
    expect(UNTOLD_MAX_BYTES).toBe(4_096);
    expect(noteBytes(note)).toBeLessThanOrEqual(UNTOLD_MAX_BYTES);
    expect(noteBytes(note)).toBeGreaterThan(UNTOLD_MAX_BYTES - 200);
    const ids = listIn(note ?? undefined).map((l) => l.listing_id);
    expect(ids).toEqual(ids.map((_, i) => 200 - i));
    expect(ids.length).toBeGreaterThan(30);
    // By the last time it was named, a listing or a search.
    const again = listIn(
      listOf(['{listing:1}', ...many.slice(1), '{listing:1} {headline:7}']).note ?? '',
    );
    expect(again.slice(0, 3)).toMatchObject([
      { search_id: 7 },
      { listing_id: 1 },
      { listing_id: 200 },
    ]);
    expect(again.at(-1)?.listing_id).toBeGreaterThan(100);
  });
});

describe('a stored search result that this version cannot read', () => {
  let t: Talk;
  beforeEach(() => {
    t = new Talk();
  });
  afterEach(() => t.dispose());

  it.each([{ kind: 'ranked' }, { kind: 'ranked', result: null }])(
    'ends no answer that meets the search: %j',
    async (result) => {
      t.script('Acme Aurora', { [urlOf('shop')]: { read: { title: 'Acme Aurora' } } });
      await t.ask(await t.open(), 'Aurora?', asks([search('Acme Aurora')]), says('Found.'));
      // Named in a conversation where no record says at which shop its first offer is.
      const other = await t.open();
      t.answered(other, 'It was {headline:1}.');
      const run = schema.searchRun;
      t.db.orm
        .update(run)
        .set({ result: result as never })
        .where(eq(run.id, 1))
        .run();
      const view = await t.ask(other, 'and?', says('Ok.'));
      expect(wordsOf(view)).toBe('Ok.');
      expect(t.runRows().at(-1)).toMatchObject({ status: 'completed' });
      expect(t.logs.filter((l) => l.level === 'error')).toEqual([]);
    },
  );
});
