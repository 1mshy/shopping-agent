// P2-8d-f2, the words: what a refused reply is sent back with, every fault of it at once and nothing of
// its own text; and what the last writing reads where it names a search whose name may not be shown.
import type { ChatSegment, ConversationResponse } from '@agentic-dasher/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Broken, type Nameable, sendBackWords } from '../../src/chat/repair.ts';
import {
  type KnownIds,
  NUMBER_WORDS,
  REPLY_FAULTS,
  type ReplyFault,
  replyFault,
  replyFaults,
  storable,
  unmarked,
} from '../../src/chat/reply.ts';
import { leftOutEnding, SENTENCES } from '../../src/chat/sentences.ts';
import { lastWriting, UNNAMED } from '../../src/chat/slots.ts';
import { ASSISTANT_TEXT_MAX } from '../../src/chat/store.ts';
import { urlOf } from './harness.ts';
import {
  asks,
  type Call,
  fails,
  lastReply,
  type Step,
  says,
  Talk,
  wordsOf,
} from './run-harness.ts';

const LEFT = ' What was searched or proposed before that is kept with this message.';
const search = (query: string): Call => ['search_products', { query }];

const none = new Set<number>();
const NOTHING: KnownIds = {
  ...{ listing: none, search: none, watch: none, proposal: none, asked: none, counted: none },
};
const some = new Set([1, 2]);
const KNOWN: KnownIds = {
  ...{ listing: some, search: some, watch: some, proposal: some, asked: some, counted: some },
};
const broken = (more: Partial<Broken>): Broken => ({
  ...{ faults: ['number'], numberWords: [], text: '', known: KNOWN, asked: [], unnamed: [] },
  ...more,
});
/** Searches of these ids, whose queries hold no number. */
const plain = (...ids: number[]): Nameable[] => ids.map((id) => ({ id, query: 'burr grinder' }));
const named = (id: number, query: string) =>
  `{asked:${id}} for <data name="query">"${query}"</data>`;

describe('every fault of a reply', () => {
  const faultsOf = (text: string, known = KNOWN) => replyFaults(text, known);

  it.each<[string, ReplyFault[], string[]]>([
    ['Fine, {listing:1} at {price:1}.', [], []],
    ['Two shops sell the ZX100.', ['number', 'number_word'], ['two']],
    ['The ZX100 is {listing:9}.', ['number', 'unknown_id'], []],
    ['{listing:9} has a two year warranty.', ['number_word', 'unknown_id'], ['two']],
    ['It is -{price:1} or $5 {x}.', [...REPLY_FAULTS.slice(0, 3), 'price_touched'], []],
    ['It is fine}.', ['brace'], []],
    // A full-width percent sign, which only folding makes one.
    ['It is a few \uFF05 off.', ['currency_or_percent'], []],
    // An id no tool gave and a letter against it: both are to be mended.
    ['It is {price:9}K.', ['price_touched', 'unknown_id'], []],
    // A placeholder inside a word hides it from a reading part by part.
    ['There are t{listing:1}wo.', ['number_word'], ['two']],
    // Folded, and only before the placeholder is taken out: after that it reads "twos".
    ['There are \uFF54\uFF57\uFF4F{listing:1}s.', ['number_word'], ['two']],
    ['Two, twelve and TWO dozens.', ['number_word'], ['two', 'twelve', 'dozens']],
    ['{listing:1}'.repeat(65), ['too_many_references'], []],
    [`${'{listing:1} '.repeat(65)}nine`, ['number_word', 'too_many_references'], ['nine']],
  ])('%s', (text, faults, numberWords) => {
    expect(faultsOf(text)).toEqual({ faults, numberWords });
  });

  it('are none exactly where the check has none, and the one it gives is among them', () => {
    let seed = 7;
    const random = (n: number) => {
      seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;
      return seed % n;
    };
    const pieces = [
      ...[
        '{price:1}',
        '{price:9}',
        '{asked:1}',
        '{listing:1}',
        '{x}',
        '{',
        '7',
        'two',
        'half',
        '€',
      ],
      ...[
        '-',
        'K',
        '万',
        ' ',
        ' ',
        ' ',
        ' and ',
        'shop',
        't',
        'wo',
        'ni\u0301ne',
        '\u200B',
        '.',
        'Ⅸ',
      ],
    ];
    const seen = new Set<string>();
    for (let i = 0; i < 20_000; i++) {
      const text = Array.from({ length: 1 + random(6) }, () => pieces[random(pieces.length)]).join(
        '',
      );
      const fault = replyFault(text, KNOWN);
      const { faults, numberWords } = faultsOf(text);
      seen.add(String(fault));
      if (fault === null) expect(faults, text).toEqual([]);
      else expect(faults, text).toContain(fault);
      expect(numberWords.length > 0, text).toBe(faults.includes('number_word'));
    }
    // Each happened but the one that needs 65 placeholders.
    expect(seen.size).toBe(REPLY_FAULTS.length);
  });
});

describe('the number words the repair names', () => {
  const shift = (base: number, from: number) => (w: string) =>
    [...w].map((c) => String.fromCodePoint(base + c.charCodeAt(0) - from)).join('');
  /** Ways to write a word so that the check still reads it. */
  const FORMS: ((w: string) => string)[] = [
    (w) => w,
    (w) => w.toUpperCase(),
    ...[0xff41, 0x1d41a, 0x24d0, 0x1d5ba].map((base) => shift(base, 97)),
    (w) => w.replaceAll('s', '\u017F'),
    (w) => [...w].map((c) => `${c}\u0336`).join(''),
    ...['\u0301', '\u200B', '\u00AD', '\u0007', '\u2800', '\u{E0041}', '{store:1}'].map(
      (c) => (w: string) => w.slice(0, 2) + c + w.slice(2),
    ),
    (w) => `_${w}_`,
    (w) => `${w}-pack`,
    (w) => `(${w})`,
    (w) => `${w}'s`,
    (w) => `\u202E${w}\u202C`,
  ];

  it('are forms of the check\u2019s own list, however the reply wrote them', () => {
    expect(NUMBER_WORDS).toHaveLength(41);
    for (const word of NUMBER_WORDS) {
      for (const form of FORMS) {
        const text = `There are ${form(word)} of them.`;
        expect(replyFault(text, KNOWN), text).toBe('number_word');
        expect(replyFaults(text, KNOWN), text).toEqual({
          faults: ['number_word'],
          numberWords: [word],
        });
      }
    }
  });

  it('hold no character of the reply where the check folds one into a letter', () => {
    const letters = new Map<string, string[]>();
    for (let i = 0; i < 0x110000; i++) {
      if (i >= 0xd800 && i <= 0xdfff) continue;
      const c = String.fromCodePoint(i);
      const k = c.normalize('NFKC').toLowerCase();
      if (c !== k && /^[a-z]{1,3}$/.test(k)) letters.set(k, [...(letters.get(k) ?? []), c]);
    }
    let [cases, beside] = [0, 0];
    for (const word of ['two', 'six', 'fourteen', 'half', 'dozens']) {
      for (const [k, all] of letters) {
        const at = word.indexOf(k);
        if (at < 0) continue;
        for (const c of all) {
          const text = `a ${word.slice(0, at)}${c}${word.slice(at + k.length)} b`;
          const { numberWords } = replyFaults(text, KNOWN);
          expect(numberWords, text).toContain(word);
          expect(NUMBER_WORDS, text).toEqual(expect.arrayContaining([...numberWords]));
          cases += 1;
          beside += numberWords.length > 1 ? 1 : 0;
        }
      }
    }
    expect(cases).toBeGreaterThan(300);
    // "four\u24E3een" is read as "four" and as "fourteen", as the check reads it: both are named.
    expect(beside).toBeGreaterThan(0);
    expect(beside).toBeLessThan(cases / 20);
  });
});

describe('what a refused reply is sent back with', () => {
  const quoted = (words: string) => words.replace(/\{[a-z]+:(?:ID|\d+)\}/g, 'it');

  it('has a sentence for each rule, which names a placeholder and keeps the rules it states', () => {
    const all = REPLY_FAULTS.map((fault) => sendBackWords(broken({ faults: [fault] })));
    expect(new Set(all).size).toBe(REPLY_FAULTS.length);
    for (const words of all) {
      expect(words).toMatch(/\{(?:listing|price|asked|shops):ID\}/);
      expect(words).not.toContain('watches:');
      // The person may have named nothing (P2-8d-f1).
      expect(words).not.toContain('you named"');
      expect(replyFault(quoted(words), NOTHING), words).toBeNull();
    }
  });

  it('says all of them at once, each thing once', () => {
    const words = sendBackWords(
      broken({ faults: REPLY_FAULTS, numberWords: ['two', 'seven'], asked: plain(3, 12) }),
    );
    for (const told of [
      ...['a digit outside a placeholder', '"two", "seven"', 'currency or percent sign'],
      ...['stands against a placeholder', 'curly brace', 'an id that no tool result'],
      ...['too many placeholders', `${named(3, 'burr grinder')}, ${named(12, 'burr grinder')};`],
      ...['A count stands only as', 'Do not say how many searches you made'],
      ...['Say "those" with no number after it'],
      ...['Do not repeat a number from a title: name the listing as {listing:ID}'],
    ]) {
      expect(words.split(told), told).toHaveLength(2);
    }
    // Taken from the check's list, the words it names are the only ones the check would refuse in it.
    const own = words.replace('"two", "seven"', 'it');
    expect(replyFault(quoted(own), NOTHING)).toBeNull();
    expect(Buffer.byteLength(words)).toBeLessThan(3_000);
  });

  it('says of a title\u2019s number and of a count only where a number was written', () => {
    for (const fault of REPLY_FAULTS) {
      const words = sendBackWords(broken({ faults: [fault] }));
      const number = fault === 'number' || fault === 'number_word';
      expect(words.includes('from a title'), fault).toBe(number);
      expect(words.includes('A count stands only as'), fault).toBe(number);
    }
  });

  it('says which searches can be named, or that none can, and what to write for another', () => {
    for (const fault of ['number', 'number_word', 'unknown_id'] as const) {
      const offered = sendBackWords(broken({ faults: [fault], asked: plain(1, 4) }));
      expect(offered).toContain(
        `only as its placeholder, in a closing too: ${named(1, 'burr grinder')}, ${named(4, 'burr grinder')}; for any other`,
      );
      expect(offered).toContain('say "my search", or what kind of product it was for');
      // Told of `{asked:ID}` as a way to name one, a model used it where there is none (P2-8d-f1).
      const nothing = sendBackWords(broken({ faults: [fault] }));
      expect(nothing).toContain(
        'No search here can be named as {asked:ID}: say "my search", or what kind of product it was for, with no number.',
      );
      expect(nothing.split('{asked:')).toHaveLength(2);
    }
  });

  it('lists the searches for a number and an unknown id only, and offers no name where there is none', () => {
    for (const fault of REPLY_FAULTS) {
      const listed = sendBackWords(broken({ faults: [fault], asked: plain(1) })).includes(
        '{asked:1}',
      );
      expect(listed, fault).toBe(['number', 'number_word', 'unknown_id'].includes(fault));
    }
    const brace = (asked: number[]) =>
      sendBackWords(broken({ faults: ['brace'], asked: plain(...asked) }));
    expect(brace([1])).toContain('{proposal:ID}, {asked:ID}, {shops:ID}');
    expect(brace([])).toContain('{proposal:ID}, {shops:ID}');
  });

  it('names twenty searches at most, the newest', () => {
    const asked = plain(...Array.from({ length: 300 }, (_, i) => i + 1));
    const ids = [...sendBackWords(broken({ asked })).matchAll(/\{asked:(\d+)\}/g)].map((m) => m[1]);
    expect(ids).toEqual(Array.from({ length: 20 }, (_, i) => String(281 + i)));
  });
});

let t: Talk;
let id: number;
beforeEach(async () => {
  t = new Talk();
  id = await t.open();
});
afterEach(() => t.dispose());

/** Scripts what a search of `query` finds and asks for it. */
function look(query: string) {
  t.script(query, { [urlOf('shop')]: { read: { title: query } } });
  return asks([search(query)]);
}
const segments = (view: ConversationResponse): readonly ChatSegment[] => lastReply(view).segments;
const sentBack = (request: number) => {
  const last = t.requests[request]?.messages.at(-1);
  return last?.role === 'user' ? last.content.map((p) => ('text' in p ? p.text : '')).join() : '';
};
const detail = () => t.runRows().at(-1)?.detail ?? null;

describe('a refused reply, sent back', () => {
  it('is told of its second fault too, by name, and of the search it can name', async () => {
    // Live, P2-8d-f1: ten of the twenty replies lost had a second fault that the repair did not name.
    const text = 'Two shops have the ZX100, with a two year warranty. See {listing:9}.';
    const view = await t.ask(
      ...([id, 'Find me an Acme ZX100.'] as const),
      look('Acme ZX100'),
      says(text),
      says('{qualified:1} have {asked:1}.'),
    );
    expect(sentBack(2)).toBe(
      sendBackWords({
        ...{ faults: ['number', 'number_word', 'unknown_id'], numberWords: ['two'], text },
        known: KNOWN,
        asked: [{ id: 1, query: 'Acme ZX100' }],
        unnamed: [],
      }),
    );
    expect(sentBack(2)).toContain(' The faults are in the first and the last sentence. ');
    expect(wordsOf(view)).toBe('<count> have <asked>.');
  });

  it('is told of no search that it may not name', async () => {
    await t.ask(id, 'a gift?', look('burr grinder'), says('Here.'));
    await t.ask(id, 'and?', look('Hario V60'), says('The V60.'), says('That.'));
    expect(sentBack(t.requests.length - 1)).toBe(
      sendBackWords(broken({ asked: plain(1), unnamed: [2] })),
    );
    expect(sentBack(t.requests.length - 1)).not.toContain('V60');
  });
});

const CONSOLE = {
  typed: 'Best price for the current PlayStation, please. Search with its full name.',
  query: 'Sony PlayStation 5 console',
};
const GIFT = {
  typed: 'I need a gift for someone who loves coffee.',
  query: 'Hario V60 pour-over coffee dripper set',
};

describe('the last writing, where it names a search whose name may not be shown', () => {
  /** What the page says in the place of `UNNAMED`, where it lists that search and no other. */
  const POINTER = 'something named at search #1, listed above';

  /** A conversation whose first search cannot be named, and a second that can. */
  async function begun({ typed, query }: typeof GIFT, second = false) {
    await t.ask(id, typed, look(query), says('Found.'));
    if (second) await t.ask(id, 'something else?', look('burr grinder'), says('Found.'));
    t.requests.length = 0;
  }

  // The twelve sentences the live runs hold (P2-8d and P2-8d-f1), as the last writing now reads. One is
  // changed: it said "two things", which is a fault of its own.
  it.each([
    [
      GIFT,
      'I searched for {asked:1}, but no exact match came back, so I have no offer to recommend for that one.',
    ],
    [GIFT, 'I searched for {asked:1}.'],
    [GIFT, 'The first was for {asked:1}, and the second was for {asked:2}.'],
    [GIFT, 'So far I have run searches for {asked:1} and {asked:2}.'],
    [
      CONSOLE,
      'The best offer I found for {asked:1} is {headline:1} at {store:1} for {price:1}, new and in stock.',
    ],
    [
      CONSOLE,
      'I searched for {asked:1}, and it came from {shops:1}, of which {qualified:1} qualified, with {found:1} in total.',
    ],
    [CONSOLE, 'I searched for {asked:1}.'],
    [CONSOLE, 'I searched for {asked:1}, using the full name you asked for.'],
    [CONSOLE, 'I searched for {asked:1}.'],
    [GIFT, 'I searched for {asked:1}, a pour-over coffee dripper set.'],
    [GIFT, 'So far I have searched for a few things: {asked:1} and {asked:2}.'],
    [GIFT, 'So far I have searched for {asked:1} and {asked:2}.'],
  ])('is shown with fixed words in its place: %s, "%s"', async (scene, said) => {
    await begun(scene, said.includes('{asked:2}'));
    const view = await t.ask(id, 'What did you search for?', says(said), says(said));
    // The first is sent back as before; only the second is filled.
    expect(t.requests).toHaveLength(2);
    expect(sentBack(1)).toContain('an id that no tool result');
    const as = said.replace('{asked:1}', "something whose name can't be shown here");
    expect(t.texts(id).at(-1)).toBe(as);
    expect(lastReply(view).ending).toBeNull();
    expect(detail()).toBeNull();
    // What is stored is text: no placeholder is left that a later read would fill with the query.
    expect(t.texts(id).at(-1)).not.toContain('{asked:1}');
    for (const read of [view, await t.read(id)]) {
      expect(segments(read)[0]).toMatchObject({ kind: 'text' });
      expect(segments(read).filter((s) => s.kind === 'asked' && s.searchId === 1)).toEqual([]);
      // The offer's own title may hold the number: that is the shop's, and shown as such.
      const words = segments(read).filter((s) => s.kind === 'text' || s.kind === 'asked');
      expect(JSON.stringify(words)).not.toMatch(/PlayStation 5|V60/);
    }
  });

  it('also once the person has typed the number: what was said stays as it was said', async () => {
    await begun(CONSOLE);
    await t.ask(id, 'What was it?', says('{asked:1}'), says('{asked:1}'));
    const view = await t.ask(id, 'A PlayStation 5?', says('Yes: {asked:1}.'));
    expect(t.texts(id).at(-3)).toBe(UNNAMED);
    expect(segments(view)[1]).toEqual({ kind: 'asked', searchId: 1, name: CONSOLE.query });
  });

  it('passes the check, and holds nothing of the query', () => {
    expect(replyFault(UNNAMED, NOTHING)).toBeNull();
    expect(UNNAMED).toBe("something whose name can't be shown here");
  });

  it('is sent back first: the repair may name it better than the fixed words', async () => {
    await begun(CONSOLE);
    const better = 'I searched for the current PlayStation console.';
    const view = await t.ask(id, 'What was it?', says('I searched for {asked:1}.'), says(better));
    expect(sentBack(1)).toBe(sendBackWords(broken({ faults: ['unknown_id'], unnamed: [1] })));
    expect(wordsOf(view)).toBe(better);
  });

  it('is filled at once where no other writing can follow', async () => {
    await begun(CONSOLE);
    const usage = {
      'gen_ai.usage.input_tokens': 120_000,
      'gen_ai.usage.cache_read.input_tokens': 0,
      'gen_ai.usage.cache_write.input_tokens': 0,
      'gen_ai.usage.output_tokens': 1,
      'gen_ai.usage.reasoning.output_tokens': 0,
    };
    const view = await t.ask(id, 'What was it?', says('It was {asked:1}.', { usage }));
    expect(t.requests).toHaveLength(1);
    expect(t.texts(id).at(-1)).toBe(`It was ${UNNAMED}.`);
    expect(wordsOf(view)).toBe(`It was ${POINTER}.`);
  });

  // Then the first writing is the last one: shown if only the name was wrong with it, else left out.
  it.each<[string, (talk: Talk) => Step]>([
    [
      'is cut',
      () => says('I se', { stop: { kind: 'truncated', limit: 'max_output_tokens' } as never }),
    ],
    ['says nothing', () => says('  ')],
    ['calls a tool', () => asks([['list_watches', {}]])],
    [
      'is declined',
      () => says('No.', { stop: { kind: 'refusal', category: null, explanation: null } as never }),
    ],
    ['fails', () => fails('bad_request')],
    ['never comes', (talk) => talk.hangs],
  ])('is filled in the first writing where the rewrite %s', async (_, second) => {
    await begun(CONSOLE);
    const only = await t.ask(id, 'What was it?', says('It was {asked:1}.'), second(t));
    expect(t.requests).toHaveLength(2);
    expect(t.texts(id).at(-1)).toBe(`It was ${UNNAMED}.`);
    expect(wordsOf(only)).toBe(`It was ${POINTER}.`);
    const more = await t.ask(id, 'And?', says('It was nine{asked:1}.'), second(t));
    expect(wordsOf(more)).toBe(SENTENCES.figures);
    expect(detail()).toMatchObject({ reply_left_out: 'number_word' });
  });

  it('is found also where only storing makes a placeholder of it', async () => {
    await begun(CONSOLE);
    const said = says('It was {asked:\u00001}.');
    expect(wordsOf(await t.ask(id, 'What was it?', said, said))).toBe(`It was ${POINTER}.`);
    expect(t.texts(id).at(-1)).toBe(`It was ${UNNAMED}.`);
  });

  it.each<[string, ReplyFault]>([
    ['I searched for {asked:1}, the PS5.', 'number'],
    ['Both searches were for {asked:1}, in two shops.', 'number_word'],
    ['For {asked:1}{price:1}.', 'price_touched'],
    ['For {asked:1} and {asked:7}.', 'unknown_id'],
    // Written against the name, where the letters of the words would take them for a part of a word.
    ['There are nine{asked:1}.', 'number_word'],
    ['It was {asked:1}two.', 'price_touched'],
    ['It was tw{asked:1}o.', 'price_touched'],
    ['It was 万{asked:1}.', 'price_touched'],
    // "Times", which is one only where the word ends there.
    ['It is {price:1}배{asked:1}.', 'price_touched'],
    ['It was {asked:1}K.', 'price_touched'],
    ['{asked:1} '.repeat(65), 'too_many_references'],
  ])(
    'is still refused for any other fault, which the words neither hide nor mend: %s',
    async (said, rule) => {
      await begun(CONSOLE);
      const view = await t.ask(id, 'What was it?', says(said), says(said));
      expect(wordsOf(view)).toBe(SENTENCES[leftOutEnding(rule)]);
      expect(detail()).toEqual({ reply_left_out: rule });
    },
  );

  it('of an id no tool gave, or of a search made elsewhere, it is refused as before', async () => {
    await begun(CONSOLE);
    const other = await t.open();
    const see = asks([['get_listing', { listing_id: 1 }]]);
    const said = says('It was {asked:1}.');
    expect(wordsOf(await t.ask(other, 'that one?', said, said))).toBe(SENTENCES.figures);
    // `get_listing` names the search that found it, which another conversation started.
    const view = await t.ask(other, 'that one?', see, said, said);
    expect(t.results(t.requests.length - 1)[0].last_search.search_id).toBe(1);
    expect(wordsOf(view)).toBe(SENTENCES.figures);
    expect(detail()).toEqual({ reply_left_out: 'unknown_id' });
  });

  it('of a search that failed, whose id the model was not given, it is refused', async () => {
    const get = t.search.get.bind(t.search);
    t.search.get = (n) => {
      const view = get(n);
      const failed = { kind: 'failed', code: 'crashed', detail: 'Error' } as const;
      return n === 1 && view !== null ? { ...view, status: 'failed', result: failed } : view;
    };
    const said = says('It was {asked:1}.');
    const view = await t.ask(id, CONSOLE.typed, look(CONSOLE.query), said, said);
    expect(wordsOf(view)).toBe(SENTENCES.figures + LEFT);
  });

  it('is cut to what the store takes, where the words make it longer', async () => {
    await begun(CONSOLE);
    const said = `${'{asked:1} '.repeat(60)}${'and '.repeat(3_900)}`;
    expect(said.length).toBeLessThan(ASSISTANT_TEXT_MAX);
    const view = await t.ask(id, 'What was it?', says(said), says(said));
    expect(lastReply(view).ending).toBeNull();
    expect(t.texts(id).at(-1)).toHaveLength(ASSISTANT_TEXT_MAX);
  });
});

describe('the last writing, over many generated ones', () => {
  // Search 1 can be named, search 2 is of this conversation and cannot, 3 is another's, 9 nobody knows.
  const of = (...ids: number[]) => new Set(ids);
  const known: KnownIds = {
    ...{ listing: of(1), search: of(1, 2, 3), watch: of(1), proposal: of(1) },
    ...{ asked: of(1), counted: of(1, 2) },
  };
  const isOurs = (searchId: number) => searchId < 3;
  const last = (text: string) => lastWriting(text, known, isOurs);

  let seed = 1;
  const random = (n: number) => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) % n;
  };
  const pick = <T>(from: readonly T[]): T => from[random(from.length)] as T;
  const HIDING = ['\u200B', '\u00AD', '\u0301', '\u2800', '\u0000', '{listing:1}', '{asked:2}'];
  const disguised = (word: string) => {
    const at = 1 + random(word.length - 1);
    return pick([
      word,
      word,
      word.toUpperCase(),
      word.slice(0, at) + pick(HIDING) + word.slice(at),
    ]);
  };
  const ATOMS: readonly (() => string)[] = [
    () => '{asked:2}',
    () => '{asked:2}',
    () =>
      pick(['{asked:1}', '{asked:3}', '{asked:9}', '{price:1}', '{listing:1}', '{shops:2}', '{']),
    () => disguised(pick(NUMBER_WORDS)),
    () => pick(['万', '千', '元', '만', '배', '负', 'ล้าน', 'บาท', '万円', '㌔', 'マイナス']),
    () => pick(['K', 'the', 'your', 'offers', 'often', 'one', 'shop', 'tên', 'Ten', 'half-price']),
    () => pick(['5', '²', 'Ⅸ', '💯', '$', '%', '＄', '-', '–', '—', '+', '\u0301', '搜索', '.']),
  ];
  const GLUE = ['', '', '', ' ', ' ', ' ', '-', '_', ', ', '\n', '\u00A0', '\u200B'];
  const written = () =>
    Array.from({ length: 1 + random(5) }, () => pick(GLUE) + pick(ATOMS)()).join('');

  /** The name directly against a placeholder that shows a figure: there the words are letters on it. */
  const AGAINST =
    /\{asked:2\}\{(?:price|asked|shops):[123]\}|\{(?:price|asked|shops):[123]\}\{asked:2\}/;

  it('lets through what only the name was wrong with, and nothing else', () => {
    const count = { through: 0, refused: 0, without: 0, against: 0 };
    for (let i = 0; i < 150_000; i++) {
      const text = written();
      const { reply, fault } = last(text);
      // The rule: as if the placeholder stood for a search that can be named, which 1 is.
      const named = replyFault(storable(text.replaceAll('{asked:2}', '{asked:1}')), known);
      if (named === null && fault !== null) {
        count.against += 1;
        expect(fault, JSON.stringify(text)).toBe('price_touched');
        expect(unmarked(text), JSON.stringify(text)).toMatch(AGAINST);
        continue;
      }
      expect(fault, JSON.stringify(text)).toBe(named);
      if (!reply.includes(UNNAMED)) {
        count.without += 1;
        expect(fault, JSON.stringify(text)).toBe(replyFault(storable(text), known));
      } else count[fault === null ? 'through' : 'refused'] += 1;
      expect(reply).not.toContain('{asked:2}');
    }
    const { against, ...most } = count;
    expect(against).toBeGreaterThan(100);
    for (const n of Object.values(most)) expect(n).toBeGreaterThan(5_000);
    // Two seconds alone; the default five is too near to that on a busy machine.
  }, 60_000);

  it('refuses more names than a reply may hold placeholders, as of a search that can be named', () => {
    const names = (n: number, id: number) => last(`{asked:${id}} `.repeat(n)).fault;
    for (const id of [1, 2]) {
      expect(names(64, id)).toBeNull();
      expect(names(65, id)).toBe('too_many_references');
    }
  });

  it('is checked as it is stored too: a cut can leave a number word of a longer one', () => {
    const tail = 'tennis';
    const words = 'and '.repeat(4_050);
    const pad = ASSISTANT_TEXT_MAX - UNNAMED.length - words.length - 'ten'.length;
    const text = `{asked:2}${' '.repeat(pad)}${words}${tail}`;
    expect(replyFault(text.replace('{asked:2}', '{asked:1}'), known)).toBeNull();
    expect(last(text)).toMatchObject({ fault: 'number_word' });
    expect(last(text).reply.endsWith('and ten')).toBe(true);
  });
});
