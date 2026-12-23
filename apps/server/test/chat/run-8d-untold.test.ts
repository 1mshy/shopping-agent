// P2-8d-f2: every id a reply may name goes along with its shop (untold.ts): what no record says is
// said once, in a list of code's beside the person's new message.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CARRIED_MAX_BYTES } from '../../src/chat/carried-fit.ts';
import { knownIds } from '../../src/chat/reply.ts';
import { SENTENCES } from '../../src/chat/sentences.ts';
import { noteBytes, UNTOLD_MAX_BYTES, untoldBy } from '../../src/chat/untold.ts';
import { urlOf } from './harness.ts';
import { asks, type Call, PRICES, says, Talk, wordsOf } from './run-harness.ts';

const search = (query: string): Call => ['search_products', { query }];
const NOTE = 'Note from code: these can still be named by id';
interface Said {
  readonly listing_id?: number;
  readonly search_id?: number;
  readonly store?: string;
  readonly [field: string]: unknown;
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
  const filled = async (n: number) => {
    for (let i = 0; i < n; i++) await answer(`Acme ${'ABCDEFGHIJ'[i]}`, () => 'Ok.');
  };

  it('an offer an earlier reply named, whose row is cut: its shop and that it is refurbished', async () => {
    let named = 0;
    let other = 0;
    await answer('Zed', (listing) => {
      [named, other] = [listing(1), listing(5)];
      return `There are {listing:${named}} and {store:${other}}.`;
    });
    await filled(9);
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
    // Beside the words of the person and not in them, and within the same sixteen KiB.
    expect(texts).toEqual([note, 'and now?']);
    expect(t.store.userMessagesOf(1, id)).toContain('and now?');
    const bytes = Buffer.byteLength(JSON.stringify(calls)) + noteBytes(note ?? null);
    expect(bytes).toBeLessThanOrEqual(CARRIED_MAX_BYTES);
  });

  it('its bytes are taken from the sixteen KiB, so the records give way to it', async () => {
    await answer('Zed', (listing) =>
      [0, 1, 2, 3, 4, 5, 6, 7].map((shop) => `{listing:${listing(shop)}}`).join(' '),
    );
    // Nine answers of three searches, whose rows fill what there is.
    for (const k of 'ABCDEFGHI') {
      const names = [1, 2, 3].map((n) => `Acme ${k} ${'xyz'[n - 1]}`);
      for (const [n, name] of names.entries()) {
        const urls = [...'01234567'].map((shop) => urlOf(`shop-${shop}-${k.toLowerCase()}${n}`));
        t.script(name, Object.fromEntries(urls.map((url) => [url, { read: { title: name } }])));
      }
      await t.ask(id, 'find', ...names.map((name) => asks([search(name)])), says('Found.'));
    }
    const { note, calls } = await next();
    expect(listIn(note).map((l) => l.listing_id)).toHaveLength(8);
    const [own, list] = [Buffer.byteLength(JSON.stringify(calls)), noteBytes(note ?? null)];
    expect(own + list).toBeLessThanOrEqual(CARRIED_MAX_BYTES);
    expect(own + list).toBeGreaterThan(CARRIED_MAX_BYTES - 1_024);
  });

  it('no list where the records say of every id at which shop it is', async () => {
    await answer('Zed', (listing) => `That is {listing:${listing(1)}}, of {asked:1}.`);
    expect((await next()).texts).toEqual(['and now?']);
  });

  it('nothing of what the list names that could not be named already', async () => {
    const listing = await t.found();
    const look = asks([['get_listing', { listing_id: listing }]]);
    await t.ask(id, 'what is that?', look, says('That.'));
    const { note, words } = await next('{headline:1}, {listing:2}.');
    // A search the listing's record names: its first offer's shop, and no id of that offer.
    expect(listIn(note)).toEqual([
      { search_id: 1, headline: { store: expect.stringContaining('shop.example.ca') } },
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
      const { note, results, said } = await next();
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
    ...{ listingId: n, observationId: null, observedAt: null, price: null, relation: 'accessory' },
    ...{ apart: 'not_the_product', condition: 'new' },
  });
  const ranked = (first: number | null) => ({
    kind: 'ranked',
    result: {
      ...{ groups: { exact: [], substitute: [], used: [] }, apart: [] },
      ...{ headline: first && { listingId: first, observationId: null }, noHeadline: null },
    },
  });
  /** The list with these stored listings, where search 7 put 70 first and search 8 nothing. */
  const listOf = (replies: readonly string[], results: readonly object[] = [], own = listingOf) => {
    const stored = {
      ownsSearch: (_: number, search: number) => search < 9,
      ownListings: (_: number, ids: readonly number[]) =>
        new Map(ids.filter((n) => n < 5_000).map((n) => [n, own(n)])),
    };
    const services = {
      stored,
      search: { get: (n: number) => ({ result: ranked(n === 7 ? 70 : null) }) },
    } as unknown as Parameters<typeof untoldBy>[0];
    const given = results.map((r) => ({ content: JSON.stringify(r), isError: false }));
    return { note: untoldBy(services, 1, replies)(given), given };
  };

  it('is of each id the check accepts and no record tells of, the one named last first', () => {
    const replies = ['{listing:1} {price:2} {headline:7}', '{store:3} {headline:8} {watch:4}'];
    const { note } = listOf(replies, [{ listing_id: 2, store: 's' }]);
    const store = (n: number) => `<data name="store">"shop-${n}.example"</data>`;
    expect(listIn(note ?? undefined)).toEqual([
      { listing_id: 3, store: store(3) },
      { listing_id: 1, store: store(1) },
      { search_id: 8, headline: { none_because: 'no_result' } },
      { search_id: 7, headline: { store: store(70) } },
    ]);
  });

  it('is of a first offer whose shop no record says, and not of one that is told', () => {
    const headline = { listing_id: 70 };
    expect(listOf([], [{ search_id: 7, headline }]).note).not.toBeNull();
    expect(listOf([], [{ search_id: 7, headline: { ...headline, store: 's' } }]).note).toBeNull();
    const listings = [{ listing_id: 70, store: 's' }];
    expect(listOf([], [{ search_id: 7, headline, listings }]).note).toBeNull();
    expect(listOf([], [{ search_id: 8, headline: { listing_id: null } }]).note).toBeNull();
  });

  it('says what is out of the ordinary, as it is now', () => {
    const own = (n: number) => ({
      ...listingOf(n, n === 1 ? { gone: true, condition: 'used' } : {}),
      ...(n === 2 ? { found: { searchId: 7, row: row(2) } } : {}),
    });
    const { note } = listOf(['{listing:1} {listing:2} {listing:3}'], [], own as never);
    const said = listIn(note ?? undefined).map(({ store: _, ...rest }) => rest);
    expect(said).toEqual([
      { listing_id: 3 },
      { listing_id: 2, match: 'accessory', set_apart_because: 'not_the_product' },
      { listing_id: 1, condition: 'used', page_gone: true },
    ]);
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
    expect(noteBytes(note)).toBeLessThanOrEqual(UNTOLD_MAX_BYTES);
    expect(noteBytes(note)).toBeGreaterThan(UNTOLD_MAX_BYTES - 200);
    const ids = listIn(note ?? undefined).map((l) => l.listing_id);
    expect(ids).toEqual(ids.map((_, i) => 200 - i));
    expect(ids.length).toBeGreaterThan(30);
  });
});
