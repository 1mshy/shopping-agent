// P2-8d-f27: who started each search that a look or the list of ids speaks of (starters.ts), and that a
// refused reply is not offered "my search" for one of the person's (repair.ts).
import { schema } from '@agentic-dasher/db';
import type { Message } from '@agentic-dasher/llm';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CARRIED_MAX_BYTES,
  CARRIED_MORE_BYTES,
  CARRIED_RESULT_MAX_BYTES,
  type Carried,
} from '../../src/chat/carried-fit.ts';
import { affordableTranscript } from '../../src/chat/first-call.ts';
import { type Nameable, sendBackWords } from '../../src/chat/repair.ts';
import { replyFaults } from '../../src/chat/reply.ts';
import { NO_NAME } from '../../src/chat/slots.ts';
import { type Starter, searchesIn, withStarters } from '../../src/chat/starters.ts';
import { storedReads } from '../../src/chat/stored.ts';
import { noteBytes, UNTOLD_MAX_BYTES } from '../../src/chat/untold.ts';
import { A, B, urlOf } from './harness.ts';
import { asks, type Call, PRICES, says, Talk } from './run-harness.ts';

interface Fields {
  // biome-ignore lint/suspicious/noExplicitAny: parsed results and lists, read freely by the tests
  readonly [field: string]: any;
}
const MOST = CARRIED_MAX_BYTES + CARRIED_MORE_BYTES;
const WORDS = 'Note from code: these ids stand above. ';
const PERSON: Starter = 'the person';
const CHAT: Starter = 'the chat';
const search = (query: string): Call => ['search_products', { query }];
const look = (listing: number): Call => ['get_listing', { listing_id: listing }];
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const entriesIn = (list: string | null | undefined): Fields[] =>
  list == null || !list.includes('[{') ? [] : JSON.parse(list.slice(list.indexOf('[{')));
const recordsIn = (messages: Iterable<Message>): Fields[] =>
  [...messages].flatMap((m) => (m.role === 'tool_result' ? [JSON.parse(m.content)] : []));

describe('who started a search, beside what it is said to have made', () => {
  /** Search 1 is the person's, 2 the model's; of 3 it is not known. */
  const known = new Map<number, Starter>([
    [1, PERSON],
    [2, CHAT],
  ]);
  const of = (ids: readonly number[]) => new Map([...known].filter(([id]) => ids.includes(id)));
  const callsOf = (...answers: (readonly object[])[]): Carried =>
    new Map(
      answers.map((results, i) => [
        i,
        results.map((r, n) => ({
          ...{ role: 'tool_result' as const, callId: `kept_${i}_${n}`, name: 'n' },
          ...{ content: JSON.stringify(r), isError: false },
        })),
      ]),
    );
  const along = (list: readonly object[] | null, ...answers: (readonly object[])[]) => ({
    calls: callsOf(...answers),
    list: list === null ? null : `${WORDS}${JSON.stringify(list)}`,
  });
  const sizeOf = ({ calls, list }: ReturnType<typeof along>) =>
    [...calls.values()].reduce((n, those) => n + bytes(those), noteBytes(list));
  const recordsOf = ({ calls }: { readonly calls: Carried }) =>
    recordsIn([...calls.values()].flat());

  it('stands on each search of a look, on a lone last_search, and in the list; not on a search’s own result', () => {
    const given = along(
      [
        { search_id: 1, headline: { store: 's' } },
        { listing_id: 6, searches: [{ by_search: 2, match: 'exact' }] },
        { listing_id: 7, by_search: 1, match: 'variant' },
      ],
      [
        {
          listing_id: 5,
          last_search: { search_id: 2 },
          searches: [{ by_search: 2 }, { by_search: 1 }],
        },
        { search_id: 2, headline: { listing_id: 5 }, listings: [{ listing_id: 5 }] },
      ],
      [{ listing_id: 5, last_search: { search_id: 1, match: 'variant' } }, { watches: [] }],
      // The second as a look was stored before it had `searches`.
      [
        { listing_id: 9, last_search: null, searches: [] },
        { listing_id: 10, last_search: null },
      ],
    );
    const { calls, list } = withStarters(given, of);
    expect(recordsOf({ calls })).toEqual([
      {
        ...{ listing_id: 5, last_search: { search_id: 2 } },
        searches: [
          { by_search: 2, started_by: CHAT },
          { by_search: 1, started_by: PERSON },
        ],
      },
      { search_id: 2, headline: { listing_id: 5 }, listings: [{ listing_id: 5 }] },
      { listing_id: 5, last_search: { search_id: 1, match: 'variant', started_by: PERSON } },
      { watches: [] },
      { listing_id: 9, last_search: null, searches: [] },
      { listing_id: 10, last_search: null },
    ]);
    expect(list?.startsWith(WORDS)).toBe(true);
    expect(entriesIn(list)).toEqual([
      { search_id: 1, headline: { store: 's' }, started_by: PERSON },
      { listing_id: 6, searches: [{ by_search: 2, match: 'exact', started_by: CHAT }] },
      { listing_id: 7, by_search: 1, match: 'variant' },
    ]);
  });

  it('is left out of one it is not known of, and nothing changes where there is nothing to say', () => {
    const three = along(null, [{ listing_id: 5, searches: [{ by_search: 3 }, { by_search: 1 }] }]);
    expect(recordsOf(withStarters(three, of))[0]?.searches).toEqual([
      { by_search: 3 },
      { by_search: 1, started_by: PERSON },
    ]);
    for (const none of [
      along(null),
      along(null, [{ watches: [] }]),
      along(null, [{ listing_id: 5, searches: [{ by_search: 3 }] }]),
      along(null, [{ search_id: 1, listings: [] }]),
      { calls: new Map(), list: 'Note from code: of some nothing is said.' },
    ]) {
      expect(withStarters(none, of)).toBe(none);
    }
  });

  it('asks nothing where no search is spoken of', () => {
    const never = () => {
      throw new Error('asked');
    };
    expect(() => withStarters(along(null, [{ watches: [] }]), never)).not.toThrow();
  });

  /** At which size of `x` bytes the marks no longer stand, and how large all is at the one before. */
  function edge(make: (x: string) => ReturnType<typeof along>) {
    const has = (n: number) => {
      const given = make('x'.repeat(n));
      const got = withStarters(given, of);
      if (got === given) return false;
      // All of them or none.
      const text = JSON.stringify([recordsOf(got), entriesIn(got.list)]);
      expect(text.split('"started_by"').length - 1).toBe(
        JSON.stringify([recordsOf(given), entriesIn(given.list)]).split('"by_search"').length - 1,
      );
      return true;
    };
    let [from, to] = [0, 20_000];
    expect([has(from), has(to)]).toEqual([true, false]);
    while (to - from > 1) {
      const mid = (from + to) >> 1;
      if (has(mid)) from = mid;
      else to = mid;
    }
    return withStarters(make('x'.repeat(from)), of);
  }
  const looked = { listing_id: 5, searches: [{ by_search: 1 }, { by_search: 2 }] };

  it('takes the last byte that calls and list leave of 20 KiB, each answer’s calls by themselves, and none more', () => {
    const got = edge((x) =>
      along(
        [{ listing_id: 6, searches: [{ by_search: 1 }] }],
        [{ x }],
        [looked],
        [{ watches: [] }],
      ),
    );
    expect(sizeOf(got as ReturnType<typeof along>)).toBe(MOST);
  });

  it('nor does it make one result or the list larger than each may be', () => {
    const one = edge((x) => along(null, [{ ...looked, x }], [looked]));
    const [first] = [...one.calls.values()].flat();
    expect(first?.role === 'tool_result' && Buffer.byteLength(first.content)).toBe(
      CARRIED_RESULT_MAX_BYTES,
    );
    const inList = edge((x) => along([{ ...looked, x }], [looked]));
    expect(noteBytes(inList.list)).toBe(UNTOLD_MAX_BYTES);
  });

  it('finds the searches of results and of the list, by either name, and no other number', () => {
    const { calls, list } = along(
      [
        { search_id: 4, headline: {} },
        { listing_id: 6, searches: [{ by_search: 5 }] },
      ],
      [{ listing_id: 8, watch_id: 9, last_search: { search_id: 1 }, searches: [{ by_search: 2 }] }],
    );
    const results = [...calls.values()].flat() as { content: string }[];
    expect([...searchesIn(results, list)].sort()).toEqual([1, 2, 4, 5]);
    expect(searchesIn([], 'Note from code: search_id 7.')).toEqual([]);
    expect(searchesIn([], null)).toEqual([]);
  });
});

describe('what a refused reply is told to call a search of the person’s', () => {
  const none = new Set<number>();
  const noteFor = (
    asked: readonly Nameable[],
    inView: readonly (readonly [number, Starter])[] | null,
    unnamed: readonly number[] = [],
  ) => {
    const ids = new Set(asked.map((s) => s.id));
    const known = {
      listing: none,
      search: ids,
      watch: none,
      proposal: none,
      asked: ids,
      counted: ids,
    };
    const text = 'It is the 7.';
    const broken = { ...replyFaults(text, known), text, known, asked, unnamed };
    return sendBackWords(inView === null ? broken : { ...broken, inView: new Map(inView) });
  };
  const kettle = { id: 2, query: 'Acme kettle' };
  const pot = { id: 5, query: 'Acme pot' };
  const ONE = ['that search', 'it'] as const;
  const MANY = ['those searches', 'each'] as const;
  const listedAs = (s: Nameable) => `{asked:${s.id}} for <data name="query">"${s.query}"</data>`;
  const THEIRS = (which: string, [those, each]: readonly [string, string] = ONE) =>
    ` Do not use ${which}: the person started ${those} on the search page, you did not. Of ${each} say "your search on the search page", or what kind of product it was for, with no number.`;

  it('is as it was, to the byte, where none of the person’s is in view', () => {
    for (const asked of [[], [kettle], [kettle, pot]]) {
      for (const unnamed of [[], [3]]) {
        const before = noteFor(asked, null, unnamed);
        expect(noteFor(asked, [], unnamed)).toBe(before);
        expect(
          noteFor(
            asked,
            [
              [2, CHAT],
              [8, CHAT],
            ],
            unnamed,
          ),
        ).toBe(before);
        expect(before).toContain(`say ${NO_NAME}.`);
        expect(before).not.toContain('search page');
      }
    }
  });

  it('offers no "my search" where each search of the model’s has its name, or it has none', () => {
    const listed = noteFor(
      [kettle],
      [
        [1, PERSON],
        [2, CHAT],
      ],
    );
    expect(listed).toContain(
      `in a closing too: ${listedAs(kettle)}. A placeholder shows the person what stands beside it here: write the placeholder alone.${THEIRS('{asked:1}')}`,
    );
    const alone = noteFor([], [[1, PERSON]]);
    expect(alone).toContain(`No search here can be named as {asked:ID}.${THEIRS('{asked:1}')}`);
    for (const words of [listed, alone]) expect(words).not.toContain('my search');
  });

  it('offers it for one that the model started and that has no name here', () => {
    const elsewhere = [
      [1, PERSON],
      [2, CHAT],
      [3, CHAT],
    ] as const;
    expect(noteFor([kettle], elsewhere)).toContain(
      `${listedAs(kettle)}; for any other search that you started say ${NO_NAME}. A placeholder`,
    );
    expect(noteFor([kettle], [[1, PERSON]], [3])).toContain(
      `; for any other search that you started say ${NO_NAME}. A placeholder`,
    );
    expect(
      noteFor(
        [],
        [
          [1, PERSON],
          [3, CHAT],
        ],
      ),
    ).toContain(
      `No search here can be named as {asked:ID}: of one that you started say ${NO_NAME}.${THEIRS('{asked:1}')}`,
    );
    // More than the twenty that are listed.
    const many = Array.from({ length: 21 }, (_, i) => ({
      id: i + 2,
      query: `Acme ${'x'.repeat(i)}`,
    }));
    expect(noteFor(many, [[1, PERSON]])).toContain('; for any other search that you started say');
    expect(noteFor(many.slice(1), [[1, PERSON]])).not.toContain('my search');
  });

  it('is told of the person’s first, then of those with no name to show', () => {
    for (const asked of [[], [kettle]]) {
      expect(noteFor(asked, [[1, PERSON]], [3])).toContain(
        `${THEIRS('{asked:1}')} Do not use {asked:3}: what such a search was for holds a number`,
      );
    }
  });

  it('names several by their ids in order, the newest twenty', () => {
    expect(
      noteFor(
        [],
        [
          [10, PERSON],
          [9, PERSON],
          [4, CHAT],
        ],
      ),
    ).toContain(THEIRS('{asked:9}, {asked:10}', MANY));
    const all = Array.from({ length: 25 }, (_, i) => [i + 1, PERSON] as const);
    const newest = all.slice(5).map(([id]) => id);
    const each = newest.map((id) => `{asked:${id}}`).join(', ');
    expect(noteFor([], all)).toContain(THEIRS(each, MANY));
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
  const page = (query: string, title = 'Acme ZX100') =>
    t.script(query, { [url]: { read: { title } } });
  /** A search made outside the chat, by `profileId`: on the search page, narrowing `refines` or not. */
  async function onPage(
    input: string,
    more: { refines?: number; profileId?: number; origin?: 'user' } = {},
  ) {
    // As the search page's routes start it: one that is narrowed keeps whose words it has, which are
    // the chat's here unless `origin` says otherwise.
    const origin = more.refines === undefined ? 'user' : 'chat';
    const started = t.search.start({ input, profileId: A, origin, ...more });
    if (!started.ok) throw new Error(started.code);
    await t.world.finish(started.searchRunId);
    return started.searchRunId;
  }
  const inChat = (query: string, conversation = id) => {
    page(query);
    return t.ask(conversation, 'find it', asks([search(query)]), says('Found.'));
  };
  /** What a request holds: its records of earlier turns, its list, and the last message's words. */
  function sent(request = t.requests.length - 1) {
    const messages = t.requests[request]?.messages ?? [];
    const last = messages.at(-1);
    const texts = (last?.role === 'user' ? last.content : []).flatMap((p) =>
      p.type === 'text' ? [p.text] : [],
    );
    const kept = messages.filter((m) => m.role === 'tool_result' && m.callId.startsWith('kept_'));
    const list = entriesIn(texts.find((text) => text.startsWith('Note from code: these ids')));
    return { records: recordsIn(kept), list, texts, messages };
  }
  const starts = (of: Fields | undefined) =>
    (of?.searches ?? []).map((s: Fields) => [s.by_search, s.started_by]);

  it('says of each kind of search who started it, in the look and in every turn after it', async () => {
    const other = await t.open();
    page('Acme ZX100');
    await onPage('Acme ZX100');
    await inChat('Acme ZX100 headphones', other);
    await inChat('Acme headphones');
    page('Acme over-ear');
    // The chat's, then narrowed by the person: its row says `chat`, for the words are.
    await inChat('Acme over-ear');
    page('Acme over-ear');
    await onPage('Acme over-ear', { refines: 4 });
    const rows = t.db.orm.select().from(schema.searchRun).all();
    expect(rows.map((r) => r.origin)).toEqual(['user', 'chat', 'chat', 'chat', 'chat']);
    await t.ask(id, 'look at it', asks([look(1)]), says('It is {listing:1}.'));
    const all = [
      [5, PERSON],
      [3, CHAT],
      [2, CHAT],
      [1, PERSON],
    ];
    expect(starts(t.results(t.requests.length - 1)[0])).toEqual(all);
    await t.ask(id, 'and?', says('Ok.'));
    expect(starts(sent().records.at(-1))).toEqual(all);
    // The searches' own results stand under the model's own calls, and say nothing of it.
    const own = sent().records.filter((r) => r.search_id !== undefined);
    expect(own).toHaveLength(2);
    expect(JSON.stringify(own)).not.toContain('started_by');
    // Of the search that a record names by its id alone, the list says it.
    expect(sent().list).toContainEqual(
      expect.objectContaining({ search_id: 5, started_by: PERSON }),
    );
  });

  it('knows it of the profile’s own searches alone', async () => {
    page('Acme ZX100');
    await onPage('Acme ZX100');
    await onPage('Acme ZX100', { profileId: B });
    const { starters } = storedReads(t.db);
    expect([...starters(A, [1, 2, 99])]).toEqual([[1, PERSON]]);
    expect([...starters(B, [1, 2, 99])]).toEqual([[2, PERSON]]);
    expect([...starters(A, [])]).toEqual([]);
    // Nor of one that neither the page nor the chat started, such as a later version's.
    const run = schema.searchRun;
    t.db.orm
      .update(run)
      .set({ origin: 'feed' as never })
      .where(eq(run.id, 1))
      .run();
    expect([...starters(A, [1])]).toEqual([]);
  });

  it('one of the person’s own that they narrowed is theirs too', async () => {
    page('Acme ZX100');
    await onPage('Acme ZX100');
    page('Acme ZX100');
    await onPage('Acme ZX100', { refines: 1, origin: 'user' });
    const rows = t.searchRows();
    expect(rows.map((r) => [r.origin, (r.budget as Fields).refines ?? null])).toEqual([
      ['user', null],
      ['user', 1],
    ]);
    const both = [
      [1, PERSON],
      [2, PERSON],
    ];
    expect([...storedReads(t.db).starters(A, [1, 2])]).toEqual(both);
  });

  it('a look asks it of the profile that looks', async () => {
    page('Acme ZX100');
    await onPage('Acme ZX100', { profileId: B });
    const looked = await t.call('get_listing', { listing_id: 1 }, { profileId: B });
    expect(starts(looked.json)).toEqual([[1, PERSON]]);
  });

  it('a refused reply hears of one that the list alone speaks of, or a record alone', async () => {
    page('Acme ZX200');
    await onPage('Acme ZX200');
    page('Acme ZX100');
    await t.ask(id, 'find it', asks([search('Acme ZX100')]), says('It is {listing:1}.'));
    const theirs = ' Do not use {asked:1}: the person started that search on the search page,';
    const hears = async () => {
      await t.ask(id, 'and?', says('The 7.'), says('That one.'));
      const last = JSON.parse(JSON.stringify(sent().messages.at(-1)));
      expect(last.content[0].text).toContain(theirs);
      const { records, list } = sent(t.requests.length - 2);
      return [records, list].map((of) => JSON.stringify(of).includes('"by_search":1'));
    };
    expect(await hears()).toEqual([false, true]);
    await t.ask(id, 'look at it', asks([look(1)]), says('It is {listing:1}.'));
    expect(await hears()).toEqual([true, false]);
  });

  it('the list that is sent is told also where nothing is marked', async () => {
    const list = 'Note from code: these ids.';
    const untold = Object.assign(() => list, { withSearches: () => list });
    const head = { role: 'user' as const, content: [{ type: 'text' as const, text: 'CA' }] };
    const one = [{ id: 1, author: 'user' as const, text: 'and?' }] as never;
    const given = affordableTranscript({} as never, one, head, new Map(), null, untold, (a) => a);
    expect((await given).list).toBe(list);
  });

  it('says it of a look that was stored before this, with its searches and with the newest alone', async () => {
    page('Acme ZX100');
    await onPage('Acme ZX100');
    await t.ask(id, 'look at it', asks([look(1)]), says('That.'));
    const step = schema.runStep;
    const where = eq(step.toolName, 'get_listing');
    const payload = t.db.orm.select().from(step).where(where).get()?.payload as { content: string };
    const { searches, ...now } = JSON.parse(payload.content);
    const [{ started_by: _, ...its }] = searches;
    const last = { ...now.last_search, match: 'exact', match_decided_by: 'rules' };
    for (const stored of [
      { ...now, searches: [its] },
      { ...now, last_search: last },
    ]) {
      const changed = { ...payload, content: JSON.stringify(stored) } as never;
      t.db.orm.update(step).set({ payload: changed }).where(where).run();
      await t.ask(id, 'and?', says('Ok.'));
      const [record] = sent().records;
      if ('searches' in stored) expect(starts(record)).toEqual([[1, PERSON]]);
      else expect(record?.last_search).toMatchObject({ search_id: 1, started_by: PERSON });
      expect(JSON.stringify(record).split('started_by')).toHaveLength(2);
    }
  });

  it('is the first thing left out where the money is short, and nothing else with it', async () => {
    page('Acme ZX100');
    await onPage('Acme ZX100');
    /** What a turn after a look is sent at this price, in a conversation of its own. */
    const at = async (usd: number) => {
      t.prices = PRICES;
      const talk = await t.open();
      await t.ask(talk, 'look at it', asks([look(1)]), says('It is {listing:1}.'));
      const nanos = (x: number) => Math.round(x * usd * 1_000_000_000);
      t.prices = {
        ...PRICES,
        standard: {
          ...{ inputNanosPerMTok: nanos(1), outputNanosPerMTok: nanos(5) },
          ...{ cacheReadNanosPerMTok: nanos(0.1), cacheWriteNanosPerMTok: nanos(1.25) },
        },
      };
      const from = t.requests.length;
      await t.ask(talk, 'and?', says('Ok.'));
      t.steps.length = 0;
      return t.requests.length === from ? null : sent(from);
    };
    const whole = await at(0.1);
    const unmarked = (of: object) =>
      JSON.parse(JSON.stringify(of).replace(/,"started_by":"[a-z ]+"/g, ''));
    expect(starts(whole?.records[0])).toEqual([[1, PERSON]]);
    // Dearer and dearer: there is a price at which the look is whole but for it.
    let [low, high] = [0.1, 10];
    for (let i = 0; i < 30; i++) {
      const mid = (low + high) / 2;
      const got = await at(mid);
      if (got !== null && JSON.stringify(got.records).includes('started_by')) low = mid;
      else high = mid;
    }
    const got = await at(high);
    expect(JSON.stringify(got?.records)).not.toContain('started_by');
    expect(got?.records).toEqual(unmarked(whole?.records ?? []));
    expect(got?.list).toEqual(unmarked(whole?.list ?? []));
  });

  it('a refused reply hears of the person’s search, one that this run’s look showed too', async () => {
    page('Acme ZX100');
    await onPage('Acme ZX100');
    const theirs =
      ' Do not use {asked:1}: the person started that search on the search page, you did not. Of it say "your search on the search page",';
    const last = () => JSON.stringify(sent().messages.at(-1));
    await t.ask(id, 'look at it', asks([look(1)]), says('The ZX100.'), says('That one.'));
    expect(JSON.parse(last()).content[0].text).toContain(theirs);
    expect(last()).not.toContain('my search');
    // In a later turn, from the record alone, beside a search of the chat's that has its name.
    await inChat('Acme headphones');
    await t.ask(id, 'and?', says('The ZX100.'), says('That one.'));
    expect(JSON.parse(last()).content[0].text).toContain(theirs);
    expect(last()).not.toContain('my search');
    // A rewrite that says it as told is shown. One that names the search is not, by number or placeholder.
    const written = async (rewrite: string) => {
      const view = await t.ask(id, 'and?', says('The ZX100.'), says(rewrite));
      return view.messages.at(-1);
    };
    const said = 'Your search on the search page found it.';
    expect(await written(said)).toMatchObject({ ending: null, segments: [{ text: said }] });
    t.logs.length = 0;
    await written('Your search 1 found it.');
    await written('Your search {asked:1} found it.');
    const why = t.logs.flatMap((l) => (l.event === 'reply_left_out' ? [l.rule] : []));
    expect(why).toEqual(['number', 'unknown_id']);
    // Where no search of the person's is in view, nothing of it is said.
    const other = await t.open();
    await inChat('Acme earpads', other);
    await t.ask(other, 'and?', says('The 7.'), says('That one.'));
    expect(last()).toContain('my search');
    expect(last()).not.toContain('search page');
  });
});
