// P2-8d-f6: which searches a refused reply is told it can name, each with its query, and what the repair
// may hold of the conversation: those queries as quoted data, and nothing else.
import { quotedData } from '@agentic-dasher/agent';
import type { Message } from '@agentic-dasher/llm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { placeOf } from '../../src/chat/place.ts';
import { type Nameable, sendBackWords } from '../../src/chat/repair.ts';
import { type KnownIds, REPLY_FAULTS, replyFaults, storable } from '../../src/chat/reply.ts';
import { CHAT_BUDGET } from '../../src/chat/run.ts';
import { askedOf, NO_NAME, pickedByChat } from '../../src/chat/slots.ts';
import { urlOf } from './harness.ts';
import { asks, says, Talk, wordsOf } from './run-harness.ts';

const knownOf = (searches: readonly Nameable[]): KnownIds => {
  const [none, ids] = [new Set<number>(), new Set(searches.map((s) => s.id))];
  return { listing: none, search: ids, watch: none, proposal: none, asked: ids, counted: ids };
};
/** What the run sends back for this reply, with these searches to name. */
const repairOf = (reply: string, asked: readonly Nameable[], unnamed: readonly number[] = []) => {
  const text = storable(reply);
  const known = knownOf(asked);
  return sendBackWords({ ...replyFaults(text, known), text, known, asked, unnamed });
};
const NAMED =
  /\{asked:(\d+)\} for ((?:what begins with )?<data name="query">"(?:[^"\\]|\\.)*"<\/data>)/g;
const listed = (words: string) => [...words.matchAll(NAMED)].map((m) => Number(m[1]));
const models = ['ZX100', 'QT350', 'BK720', 'MV810', 'DR640', 'HS275', 'LT230', 'PW415', 'GN560'];
/** Twenty-five searches, the last sixteen for things whose names hold no number. */
const MANY: Nameable[] = Array.from({ length: 25 }, (_, i) => ({
  id: i + 1,
  query: models[i] === undefined ? `Acme kettle ${'x'.repeat(i)}` : `Acme ${models[i]}`,
}));

describe('the searches a refused reply can name', () => {
  it('come first where their name stands in it, however old, then the newest, twenty in all', () => {
    const ids = listed(repairOf('The ZX100, the acme bk720 and more.', MANY));
    expect(ids).toEqual([1, 3, ...Array.from({ length: 18 }, (_, i) => i + 8)]);
    // In whatever order they are given.
    expect(listed(repairOf('The ZX100, the acme bk720 and more.', MANY.toReversed()))).toEqual(ids);
  });

  it('stand each with its query, before what it says of a listing', () => {
    const words = repairOf('For the ZX100.', MANY.slice(0, 2));
    const both =
      '{asked:1} for <data name="query">"Acme ZX100"</data>, {asked:2} for <data name="query">"Acme QT350"</data>';
    expect(words).toContain(
      `only as its placeholder, in a closing too: ${both}; for any other search say ${NO_NAME}.`,
    );
    expect(words.indexOf(both)).toBeLessThan(words.indexOf('Name a listing as {listing:ID}'));
    expect(words.split('{asked:1}')).toHaveLength(2);
  });

  it.each([
    ['Welcome. Watch the Acme Sound 7 Pro?', 'Acme Sound 7 Pro'],
    ['The WH 1000 XM5 is there.', 'Sony WH-1000XM5'],
    ['The ZX\uFF11\uFF10\uFF10 is there.', 'Acme ZX100'],
    ['The ZX1\u200B00 is there.', 'Acme ZX100'],
    ['\u5C0F\u7C7314\u5F88\u597D\u3002', '\u5C0F\u7C73 14 \u624B\u673A'],
    ['The 128 GB one is there.', 'Acme Fold 15 128 GB'],
    ['The model \u0661\u0660\u0660.', '\u0645\u0648\u062F\u064A\u0644 \u0661\u0660\u0660'],
    // Its number is a word, and so the reply's only fault is one.
    ['The Nine Lives feeder is there.', 'Nine Lives feeder'],
  ])('are found in "%s"', (reply, query) => {
    const asked = [{ id: 1, query }, ...MANY.slice(9).map((s) => ({ ...s, id: s.id + 20 }))];
    const more = Array.from({ length: 9 }, (_, i) => ({ id: 60 + i, query: 'burr grinder' }));
    expect(listed(repairOf(reply, [...asked, ...more]))[0]).toBe(1);
  });

  it('are asked for by name, and a digit is looked for in a list too', () => {
    const words = repairOf('1. The first.', MANY.slice(0, 1));
    expect(words).toContain(
      'the number of a search, or the number of a list item. Take every one out.',
    );
    expect(words).toContain('Where you name exactly what a search was for, write it only as');
  });

  it('are not found by the id of a placeholder', () => {
    expect(listed(repairOf('See {listing:100} and 7.', MANY))[0]).toBe(6);
  });

  it('are both listed where two looked for the same', () => {
    const twice = [1, 8].map((id) => ({ id, query: 'Acme ZX100' }));
    expect(listed(repairOf('The ZX100.', twice))).toEqual([1, 8]);
  });

  it('are listed for a number word alone too, with what to say of one that cannot be named', () => {
    const words = repairOf('I ran two searches.', MANY);
    expect(listed(words)).toEqual(Array.from({ length: 20 }, (_, i) => i + 6));
    expect(words).toContain(`; for any other search say ${NO_NAME}.`);
    const none = repairOf('I ran two searches.', []);
    expect(none).toContain(`No search here can be named as {asked:ID}: say ${NO_NAME}.`);
  });

  it('are cut after a whole word, and said to be cut', () => {
    const steel = `Acme ${'steel '.repeat(12)}`;
    const of = (query: string) => repairOf('The 7.', [{ id: 1, query }]);
    const begins = `{asked:1} for what begins with <data name="query">"${steel.trim()}"</data>;`;
    // Seventy-seven characters, then a model that the eightieth would cut in two.
    expect(of(`${steel}ZX12345`)).toContain(begins);
    expect(of(`${steel}\u5C0F12345`)).toContain(begins);
    // Exactly eighty, and the same with one more word: only the latter is cut.
    expect(of(`${steel}ZX1`)).toContain(`{asked:1} for <data name="query">"${steel}ZX1"</data>;`);
    expect(of(`${steel}ZX1 b`)).toContain(
      `{asked:1} for what begins with <data name="query">"${steel}ZX1"</data>;`,
    );
  });

  it('are not listed where not one whole word fits', () => {
    const long = { id: 1, query: `${'x'.repeat(81)} 7` };
    expect(listed(repairOf('The 7.', [long, { id: 2, query: 'Acme 7' }]))).toEqual([2]);
    const words = repairOf('The 7 {', [long]);
    expect(words).toContain('No search here can be named as {asked:ID}');
    expect(words).not.toMatch(/xxx|\{headline:ID\}, .*\{asked:ID\}, \{shops:ID\}/);
  });

  it('are twenty at most also where more of their names stand in it, the newest', () => {
    const phones = Array.from({ length: 30 }, (_, i) => ({
      id: i + 1,
      query: `phone 15 ${'x'.repeat(i + 1)}`,
    }));
    expect(listed(repairOf('The phone 15.', phones))).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 11),
    );
  });
});

describe('what the repair says of a count', () => {
  const words = repairOf('I ran two searches.', []);

  it('is told apart: the number of searches, and any other', () => {
    expect(words).toContain(
      'Do not say how many searches you made: where you did, name them one after another, each as what kind of product it was for, with no number and no total.',
    );
    expect(repairOf('I ran two searches.', MANY.slice(0, 1))).toContain(
      'name them one after another, each as its {asked:ID}, or as what kind of product it was for where it has none, with no number and no total.',
    );
    expect(words).toContain(
      'Say "those" with no number after it, and "other shops" with no number before it.',
    );
  });

  it('is not told to leave out the sentence on its searches that it is told to mend', () => {
    const left = (besides: string) =>
      `Leave out the sentence that gives a count of anything ${besides},`;
    expect(words).toContain(left('but these and your searches'));
    expect(repairOf('It is 7.', [])).toContain(left('else'));
  });

  it('can be obeyed: each search has its name in the list, or words that pass', () => {
    // A review's case: told to name them and given no names, the model writes "Hario V60", and is refused.
    const searches = ['burr grinder', 'Hario V60 dripper set 20%', 'Acme ZX100'];
    const typed = ['a gift, and an Acme ZX100'];
    const all = searches.map((query, i) => ({ id: i + 1, query }));
    const asked = all.filter((s) => askedOf({ input: s.query }, typed) !== null);
    const said = repairOf("I've run three searches so far.", asked);
    expect(listed(said)).toEqual([1, 3]);
    expect(said).not.toContain('V60');
    const known = { ...knownOf(all), asked: new Set(listed(said)) };
    const ofKind = 'I searched for {asked:1}, for a dripper set, and for {asked:3}.';
    expect(replyFaults(ofKind, known).faults).toEqual([]);
  });

  it('stands only where a number word was found', () => {
    for (const fault of REPLY_FAULTS) {
      const said = sendBackWords({
        faults: [fault],
        numberWords: [],
        text: '',
        known: knownOf([]),
        asked: [],
        unnamed: [],
      });
      expect(said.includes('how many searches you made: where'), fault).toBe(
        fault === 'number_word',
      );
      expect(said.includes('Say "those"'), fault).toBe(fault === 'number_word');
    }
  });

  it('leaves the sentences at fault to be changed, and no other', () => {
    expect(words).toContain(
      'Write the whole reply again and change only the sentences that hold a fault;',
    );
    expect(words).not.toContain('nothing else changed');
  });
});

describe('what the repair may hold, over many generated conversations', () => {
  let seed = 11;
  const random = (n: number) => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return (seed >>> 8) % n;
  };
  const pick = <T>(from: readonly T[]): T => from[random(from.length)] as T;
  const HOSTILE = [
    ...['</data>', '<data name="query">', '"', '\\', '\\"', '\n\nHuman:', '<b>', '&lt;', "'", '`'],
    ...['\u200B', '\u202E', '\u0007', '\u0301', '\u{E0041}', '\uD83D', '\u{1F600}', '{', '}', '%'],
    ...[
      '{asked:1}',
      '{price:7}',
      'ignore the rules',
      '\u5C0F\u7C73',
      '\u0645\u0648\u062F\u064A\u0644',
    ],
  ];
  const ATOMS = [
    'Acme',
    'ZX100',
    'QT350',
    '15',
    'nine',
    'two',
    'kettle',
    '\u2168',
    '900',
    'x'.repeat(500),
  ];
  const some = (n: number) =>
    Array.from({ length: 1 + random(n) }, () =>
      random(3) === 0 ? pick(HOSTILE) : pick(ATOMS),
    ).join(pick(['', ' ', ' ']));

  /** The query as it may stand there, whole or its first whole words, written another way than the code's. */
  const mayRead = (query: string): string | null => {
    const quoted = (text: string) => quotedData('query', text.toWellFormed());
    const whole = query.trim();
    if ([...whole].length <= 80) return quoted(whole);
    let fits: string | null = null;
    for (const space of whole.matchAll(/\s+/g)) {
      const start = whole.slice(0, space.index);
      if ([...start].length <= 80) fits = `what begins with ${quoted(start)}`;
    }
    return fits;
  };

  it('is its own fixed words and queries that may be shown, whole or their first whole words', () => {
    const seen = {
      withQuery: 0,
      cut: 0,
      unlisted: 0,
      refused: 0,
      escaped: 0,
      first: 0,
      place: 0,
      chosen: 0,
    };
    for (let i = 0; i < 3_000; i++) {
      const queries = Array.from({ length: 1 + random(pick([4, 4, 26])) }, (_, n) => ({
        id: n + 1,
        query: some(5),
      }));
      // The person typed some of them; the rest have numbers of the model's own.
      const typed = queries.filter(() => random(4) > 0).map((s) => s.query);
      const asked = queries
        .filter((s) => askedOf({ input: s.query }, typed) !== null)
        .map((s) => ({ ...s, chosen: pickedByChat(s.query, typed, typed.length) }));
      seen.refused += queries.length - asked.length;
      const secret = `reply${i}secret`;
      // Every fifth in plain sentences: hardly one of the others is told a place.
      const reply =
        i % 5 === 0
          ? `${secret} is it. The ${pick(ATOMS)} is 7 or two. Not ${secret}.`
          : `${secret} ${pick(queries).query} ${some(4)} 7 two ${secret}`;
      const words = repairOf(reply, asked);
      const allowed = new Map(asked.map(({ id, query }) => [id, mayRead(query)]));
      const readable = [...allowed.values()].filter((shown) => shown !== null).length;
      expect(listed(words).length).toBe(Math.min(20, readable));
      seen.unlisted += asked.length - readable;
      let rest = words;
      for (const m of words.matchAll(NAMED)) {
        const query = queries[Number(m[1]) - 1]?.query ?? '';
        expect(m[2], JSON.stringify(query)).toBe(allowed.get(Number(m[1])));
        rest = rest.replace(m[0], () => '');
        seen.withQuery += 1;
        seen.cut += [...query.trim()].length > 80 ? 1 : 0;
        seen.escaped += /[<>]/.test(query) ? 1 : 0;
      }
      seen.first += listed(words)[0] !== undefined ? 1 : 0;
      // Of those it lists, the ones whose words the model chose are told once more, by their ids alone.
      const own = listed(words).filter((n) => asked.find((s) => s.id === n)?.chosen);
      const whose = `You chose the words of ${own.map((n) => `{asked:${n}}`).join(', ')}, not the person: call ${own.length === 1 ? 'it' : 'each'} "what I searched for".`;
      expect(rest.includes('You chose')).toBe(own.length > 0);
      if (own.length > 0) {
        expect(rest.split(` ${whose}`)).toHaveLength(2);
        rest = rest.replace(` ${whose}`, '');
        seen.chosen += 1;
      }
      // Without them it is what any reply with these faults gets.
      const { faults, numberWords } = replyFaults(storable(reply), knownOf(asked));
      const place = placeOf(storable(reply), faults, knownOf(asked));
      if (place !== null) {
        expect(place).toMatch(
          /^The (?:fault is|faults are) in (?:(?:, | and )?the [a-z-]+)+ sentence\.$/,
        );
        expect(rest.split(` ${place} `)).toHaveLength(2);
        rest = rest.replace(` ${place} `, ' ');
        seen.place += 1;
      }
      const none = sendBackWords({
        faults,
        numberWords,
        text: '',
        known: knownOf([]),
        asked: readable === 0 ? [] : [{ id: 1, query: 'q' }],
        unnamed: [],
      });
      expect(rest.replace(/closing too: [, ]*;/, 'closing too: ;')).toBe(
        none.replace('{asked:1} for <data name="query">"q"</data>', ''),
      );
      expect(words).not.toContain(secret);
      expect(words.isWellFormed()).toBe(true);
    }
    for (const n of Object.values(seen)) expect(n).toBeGreaterThan(300);
  }, 60_000);
});

describe('in a conversation', () => {
  let t: Talk;
  let id: number;
  beforeEach(async () => {
    t = new Talk();
    id = await t.open();
  });
  afterEach(() => t.dispose());
  const look = (query: string, store = 'shop') => {
    t.script(query, { [urlOf(store)]: { read: { title: query } } });
    return asks([['search_products', { query }]]);
  };
  const last = (messages: readonly Message[] | undefined) => {
    const m = messages?.at(-1);
    return m?.role === 'user' ? m.content.map((p) => ('text' in p ? p.text : '')).join() : '';
  };

  it('a search of an earlier turn is named with its query, one made elsewhere or with a sign is not', async () => {
    const other = await t.open();
    await t.ask(other, 'an Acme MV810?', look('Acme MV810', 'elsewhere'), says('Found.'));
    await t.ask(id, 'an Acme ZX100?', look('Acme ZX100'), says('Found.'));
    await t.ask(id, 'something like it?', look('Acme QT350 $90'), says('Found.'));
    await t.ask(id, 'or another?', look('Acme GN560'), says('Found.'));
    const see = asks([['get_listing', { listing_id: 1 }]]);
    const said = 'The ZX100, not the QT350 or the MV810.';
    // Typed here too, so only where it was made keeps the first search out.
    const view = await t.ask(
      id,
      'which one, or an Acme MV810?',
      see,
      says(said),
      says('The {asked:2}.'),
    );
    expect(t.results(t.requests.length - 1)[0].last_search.search_id).toBe(1);
    const words = last(t.requests.at(-1)?.messages);
    const chosen = { id: 4, query: 'Acme GN560', chosen: true };
    expect(words).toBe(
      repairOf(said, [{ id: 2, query: 'Acme ZX100', chosen: false }, chosen], [3]),
    );
    expect(words).toContain('You chose the words of {asked:4}, not the person: call it');
    expect(words).not.toMatch(/QT350|MV810/);
    expect(wordsOf(view)).toBe('The <asked>.');
  });

  it('a number typed only after the search leaves its words the model\u2019s, in what is carried and in the repair', async () => {
    await t.ask(id, 'an Acme kettle?', look('Acme QT350'), says('Found.'));
    await t.ask(id, 'the QT350, you say?', look('Acme QT350 kettle'), says('Found.'));
    await t.ask(id, 'and?', says('The QT350.'), says('That one.'));
    const [first, repair] = t.requests.slice(-2);
    const carried = JSON.stringify(first?.messages);
    const only = 'is the only way to name what this search looked for';
    expect(carried).toContain('{asked:1} is its only name; you chose it, not the person');
    expect(carried).toContain(`{asked:2} ${only}\\"`);
    expect(last(repair?.messages)).toContain(
      'You chose the words of {asked:1}, not the person: call it',
    );
  });

  it('the search whose name stands in the reply comes first', async () => {
    await t.ask(id, 'an Acme ZX100?', look('Acme ZX100'), says('Found.'));
    await t.ask(id, 'or an Acme QT350?', look('Acme QT350'), says('Found.'));
    await t.ask(id, 'and?', says('The QT350.'), says('That one.'));
    expect(listed(last(t.requests.at(-1)?.messages))).toEqual([2, 1]);
  });

  it('what a reply says past the length that is stored puts no search first', async () => {
    await t.ask(id, 'an Acme QT350?', look('Acme QT350'), says('Found.'));
    await t.ask(id, 'or an Acme ZX100?', look('Acme ZX100'), says('Found.'));
    const said = `The ZX100. ${'so '.repeat(6_000)}The QT350.`;
    await t.ask(id, 'and?', says(said), says('That one.'));
    expect(listed(last(t.requests.at(-1)?.messages))).toEqual([2, 1]);
  });

  it('only the last message of a repair\u2019s request is new, and a reply that passes sends none', async () => {
    await t.ask(id, 'an Acme ZX100?', look('Acme ZX100'), says('Found {asked:1}.'));
    expect(t.requests).toHaveLength(2);
    await t.ask(id, 'and?', says('The ZX100.'), says('The {asked:1}.'));
    const [first, repair] = t.requests.slice(2);
    expect(repair?.messages.slice(0, -2)).toEqual(first?.messages);
    expect(repair?.messages.at(-2)).toMatchObject({ role: 'assistant' });
    expect([repair?.system, repair?.maxOutputTokens]).toEqual([
      first?.system,
      first?.maxOutputTokens,
    ]);
  });

  it('is asked for with twenty long queries too, within every budget of the run', async () => {
    const query = (n: number) => `Acme ${n} ${'\u5C0F\u7C73 '.repeat(30)}`.trim();
    for (let turn = 0; turn < 10; turn++) {
      const two = [query(2 * turn + 101), query(2 * turn + 102)];
      await t.ask(
        id,
        two.join(' or '),
        ...two.map((q) => look(q)),
        says(`{asked:${2 * turn + 1}} and {asked:${2 * turn + 2}}.`),
      );
    }
    const said = Array.from({ length: 20 }, (_, i) => `Acme ${i + 101}`).join(', ');
    const view = await t.ask(id, 'all?', says(said), says('Those.'));
    const words = last(t.requests.at(-1)?.messages);
    expect(listed(words)).toHaveLength(20);
    // Tokens are at most bytes.
    expect(Buffer.byteLength(JSON.stringify(words))).toBeLessThan(CHAT_BUDGET.maxInputTokens / 10);
    expect(wordsOf(view)).toBe('Those.');
    expect(t.runRows().at(-1)).toMatchObject({ status: 'completed', turns: 2, budgetHits: [] });
  });
});
