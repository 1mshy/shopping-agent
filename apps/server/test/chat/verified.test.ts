// P2-8d-f4: what code makes of a name with a number and of a small count that it has counted itself: a
// placeholder, or a number word that stands because it is right. No digit of the model's stands. The
// runs are in run-8d-verified.test.ts.
import { describe, expect, it } from 'vitest';
import {
  type KnownIds,
  NUMBER_WORDS,
  partsOf,
  type ReplyFault,
  replyFault,
  storable,
} from '../../src/chat/reply.ts';
import { askedOf, lastWriting } from '../../src/chat/slots.ts';
import { ASSISTANT_TEXT_MAX } from '../../src/chat/store.ts';
import { type Behind, verified } from '../../src/chat/verified.ts';
import corpus from './reply-corpus.json' with { type: 'json' };

const upTo = (n: number) => new Set(Array.from({ length: n }, (_, i) => i + 1));

/** Three searches, each with the same four shops; the person typed a limit, a date and an amount too. */
const TYPED = [
  'Find me an Acme ZX100 and a Sony WH-1000XM5, under 900, by December 24.',
  'Then the Acme Sound 7 Pro. I paid CAD900 for the last, 900W, and I want X2.',
];
const SEARCHES = ['Acme ZX100', 'Sony WH-1000XM5', 'Acme Sound 7 Pro'];
/** As shops write them: the number as typed, in other company. */
const TITLES = ['ACME "ZX100", 2026 - KX250', 'WH-1000XM5 by Sony', 'Acme SOUND Seven'];
const KNOWN: KnownIds = {
  ...{ listing: upTo(9), search: upTo(4), watch: upTo(9), proposal: upTo(9) },
  ...{ asked: upTo(3), counted: upTo(3) },
};
const behind = (over: Partial<Behind> = {}): Behind => ({
  typed: TYPED,
  names: new Map(SEARCHES.map((q, i) => [i + 1, q])),
  searches: SEARCHES,
  shops: () => 4,
  counted: 1,
  titles: () => TITLES,
  ...over,
});
const faultOf = (text: string, over: Partial<Behind> = {}): ReplyFault | null =>
  replyFault(verified(storable(text), behind(over)).checked, KNOWN);
const through = (texts: readonly string[], over: Partial<Behind> = {}) =>
  texts.filter((t) => faultOf(t, over) === null);
const fill = (templates: readonly string[], values: readonly string[]) =>
  templates.flatMap((t) => values.map((v) => t.replaceAll('#', v)));

describe('a count that is right', () => {
  it.each([
    // The searches of the conversation, all of them, in one of the sentences that say so.
    "So far I've run three searches. The first was for {asked:1}.",
    'I have run three searches so far.',
    'I ran three searches: {asked:1}, {asked:2} and {asked:3}.',
    'In all, I made three searches!',
    'It is new. In this chat I did three searches for you; one was cut.',
    'I have run searches for three ideas. The first was a kettle.',
    "I've searched for three things: {asked:1}, and more.",
    // What the paragraph has just named.
    'For {asked:1} I left it out. For {asked:2} it is {listing:2}. {listing:3} is next. Only top offers came back for those two, so there may be more.',
    'There are {listing:1}, {store:2} and {price:3}. These three are new.',
    'Of {watch:1} and {watch:2}, those two are paused.',
  ])('stands as written: %s', (text) => {
    expect(faultOf(text)).toBeNull();
    // The word is the model's: nothing is put in its place, and the check alone would refuse it.
    const { reply, checked } = verified(text, behind());
    expect(reply).toBe(text);
    expect(checked).toBe(text.replace(/two|three/, (word) => 'n'.repeat(word.length)));
    expect(replyFault(text, KNOWN)).not.toBeNull();
  });

  it.each([
    ['It is the same from four shops, {listing:1}.', 'It is the same from {shops:1}, {listing:1}.'],
    ['A grinder from each of four shops.', 'A grinder from each of {shops:1}.'],
    ['From four shops: from four shops.', 'From {shops:1}: from {shops:1}.'],
  ])('of the shops is shown by a placeholder: %s', (text, reply) => {
    expect(verified(text, behind())).toEqual({ reply, checked: reply });
    expect(replyFault(reply, KNOWN)).toBeNull();
    // With no search whose counts may be shown there is none to put in.
    expect(faultOf(text, { counted: null })).toBe('number_word');
  });
});

describe('a name with a number is put in the placeholder of its search', () => {
  it.each([
    ['The ZX100 is there.', 'The {asked:1} is there.'],
    [
      'Is it the ZX100? The Acme ZX100, yes: "ZX100", (ZX100), “ZX100”.',
      'Is it the {asked:1}? The {asked:1}, yes: "{asked:1}", ({asked:1}), “{asked:1}”.',
    ],
    ["The ZX100's best offer is {headline:1}.", "The {asked:1}'s best offer is {headline:1}."],
    ['It is the ZX100. {headline:1} is new.', 'It is the {asked:1}. {headline:1} is new.'],
    ['For the WH-1000XM5, it is {price:2}.', 'For the {asked:2}, it is {price:2}.'],
    ['It is the ZX100, {price:1}.', null],
    ['ZX100\n{price:1}', '{asked:1}\n{price:1}'],
    ['The ZX100, the ZX100 and the ZX100.', 'The {asked:1}, the {asked:1} and the {asked:1}.'],
    ['The Sony WH-1000XM5 or ZX100.', 'The {asked:2} or {asked:1}.'],
    // The query's words before the number are taken in only as they stand in it.
    ['The Acme Pro ZX100.', 'The Acme Pro {asked:1}.'],
  ])('%s', (text, reply) => {
    // Beside a price it is left as it is, and so refused.
    const made = verified(text, behind());
    expect(made).toEqual({ reply: reply ?? text, checked: reply ?? text });
    expect(replyFault(made.checked, KNOWN)).toBe(reply === null ? 'number' : null);
    expect(replyFault(text, KNOWN)).toBe('number');
  });

  it('only where a stored title holds the number, as it was typed', () => {
    const of = (...titles: string[]) =>
      verified('The ZX100.', behind({ titles: () => titles })).reply;
    expect(of('Kettle', 'the Acme (ZX100)')).toBe('The {asked:1}.');
    for (const title of ['', 'Acme kettle', 'Acme zx100', 'ZX1000', 'AZX100', 'ZX100/ZX200']) {
      expect(of(title), title).toBe('The ZX100.');
    }
    expect(of()).toBe('The ZX100.');
  });

  it('only by the last words of a query, with no other number in it', () => {
    const typed = ['a ZX100 kettle, 900, KX250, best'];
    const of = (query: string, text: string) =>
      verified(text, behind({ typed, names: new Map([[1, query]]) })).reply;
    expect(of('best ZX100 kettle', 'A ZX100 kettle.')).toBe('A {asked:1}.');
    expect(of('best ZX100 kettle', 'The best ZX100 kettle.')).toBe('The {asked:1}.');
    // Less than its end would name another search.
    expect(of('best ZX100 kettle', 'The ZX100.')).toBe('The ZX100.');
    expect(of('best ZX100 kettle', 'The best ZX100.')).toBe('The best ZX100.');
    for (const two of ['KX250 ZX100', 'ZX100 KX250', 'ZX100 900', 'two ZX100', 'ZX100 ZX100']) {
      expect(of(two, `The ${two}, the ZX100.`), two).toBe(`The ${two}, the ZX100.`);
    }
  });

  it('of the search that shares the most words, then of the shortest query, then of the newest', () => {
    const names = new Map([
      ...[[1, 'cheap Acme ZX100'] as const, [2, 'Acme ZX100'] as const, [3, 'New ZX100'] as const],
    ]);
    const of = (text: string) => verified(text, behind({ names })).reply;
    expect(of('The ZX100.')).toBe('The {asked:3}.');
    expect(of('The Acme ZX100.')).toBe('The {asked:2}.');
    expect(of('The cheap Acme ZX100.')).toBe('The {asked:1}.');
  });

  it('never against a placeholder, on either side', () => {
    for (const other of ['{listing:1}', '{asked:1}', '{price:1}', '{asked:4}']) {
      for (const text of [`The ZX100${other} is there.`, `The ${other}ZX100 is there.`]) {
        expect(verified(text, behind()).reply, text).toBe(text);
        expect(faultOf(text), text).not.toBeNull();
      }
    }
  });

  it('a name with a bare number is put in its placeholder, whole, and only where it was typed so', () => {
    const { reply, checked } = verified('The Acme Sound 7 Pro (Acme Sound 7 Pro).', behind());
    expect(reply).toBe('The {asked:3} ({asked:3}).');
    expect(checked).toBe(reply);
    // Nor is its title asked: the words were typed as one run. Of two such names, the longer first.
    const names = new Map([
      ...[[1, 'Go 3 Pro'] as const, [2, 'Go 3 Pro Max'] as const, [3, 'Acme 5 Cup'] as const],
    ]);
    const of = (text: string) => verified(text, behind({ typed: ['Go 3 Pro Max?'], names })).reply;
    expect(of("The Go 3 Pro Max, or the Go 3 Pro's.")).toBe("The {asked:2}, or the {asked:1}'s.");
    expect(of('The Acme 5 Cup.')).toBe('The Acme 5 Cup.');
    expect(of('The Go 3  Pro.')).toBe('The Go 3  Pro.');
  });

  it.each([
    // Read with what stands after or before it: "iPhone 15 left in stock", "It has 7 Up cans".
    ...['iPhone 15', '7 Up', '15', 'Acme Sound 7', 'Acme ZX100 under 900'],
    // A limit, a unit, a currency or a scale within what the person typed.
    ...['Acme ZX100 under 900 dollars', 'Acme under 900 Pro', 'Acme 5 cup', 'Acme CAD 900 Pro'],
    ...[
      'Acme Kettle 900 Dollars',
      'Acme Kettle 900 W Pro',
      'Acme CAD900 Pro',
      'Acme Sound 7.5 Pro',
    ],
  ])('a number at an end of the name, or no part of one, is not: %s', (name) => {
    const over = { typed: [name], names: new Map([[1, name]]) };
    expect(verified(`The ${name}.`, behind(over)).reply).toBe(`The ${name}.`);
    expect(faultOf(`The ${name}.`, over)).not.toBeNull();
  });

  it('where that makes the text longer than the store takes, it is not put in', () => {
    const over = { typed: ['Go 3 Z'], names: new Map([[1, 'Go 3 Z']]) };
    const long = `${'a '.repeat((ASSISTANT_TEXT_MAX - 6) / 2)}Go 3 Z`;
    expect(long).toHaveLength(ASSISTANT_TEXT_MAX);
    expect(verified(long, behind(over))).toEqual({ reply: long, checked: long });
    expect(verified(long.slice(8), behind(over)).reply).toMatch(/ \{asked:1\}$/);
  });
});

// ---- Texts against the rule, each with one thing wrong. None may pass.
const OTHER_WORDS = NUMBER_WORDS.filter((w) => w !== 'three');
const BESIDE = [
  ...[
    '# {price:1}',
    '# {headline:1}',
    '{price:1} #',
    '{headline:1} #',
    '#, {price:1}',
    '#: {price:1}',
  ],
  ...[
    '# ({price:1})',
    '# - {price:1}',
    '{price:1}, #',
    '#{price:1}',
    '{price:1}#',
    '# / {price:1}',
  ],
  ...[
    '# dollars',
    '# (dollars)',
    '# euros',
    '# CAD',
    'CAD #',
    '# cad',
    'USD #',
    '# pounds',
    '# cents',
  ],
  ...[
    '# percent',
    '# per cent',
    '# pct',
    '# k',
    '# grand',
    '# bucks',
    'minus #',
    '# times',
    '# off',
  ],
  ...[
    '# 万',
    '# 元',
    '负 #',
    '# {shops:1}',
    '# {asked:1}',
    '{found:1} #',
    '# $',
    '$#',
    '#%',
    '# €',
  ],
  ...[
    '# yen',
    '# ,dollars',
    'dollars #',
    '#\u200B {price:1}',
    '# \u200B {price:1}',
    '# \u2060dollars',
  ],
];
const ADVERSARIAL: Readonly<Record<string, readonly string[]>> = {
  'a false count of searches': fill(
    [
      ...['I ran # searches.', 'So far I have run # searches: {asked:1}.', 'All # searches ended.'],
      ...['I have run searches for # ideas.', 'I searched for # things.'],
    ],
    OTHER_WORDS,
  ),
  'a false count of shops': fill(
    ['It came from # shops.', 'Each of # shops, which sell it.'],
    [...OTHER_WORDS.filter((w) => w !== 'four'), 'three'],
  ),
  'all searches, in a sentence that says another quantity': [
    ...[
      'Three searches left.',
      'Daily limit: three searches.',
      'You have all three searches left.',
    ],
    ...['I can run three searches at once.', 'I ran three searches of my allowance.'],
    ...['For {asked:1} I ran three searches.', 'I ran three searches for {asked:1}.'],
    ...[
      'I ran three searches just now.',
      'This time I ran three searches.',
      '{asked:1}: three searches.',
    ],
    ...['Three searches failed.', 'All three searches ended.', 'Three searches ran.'],
    ...['I ran three searches in vain.', 'In three searches {listing:1} was the cheapest.'],
    ...[
      'I ran three searches, daily.',
      'I ran three searches this week.',
      'You ran three searches.',
    ],
    ...[
      'I ran three searches, of which one failed.',
      'I ran three searches.daily',
      'I ran three searches?',
    ],
    ...['I searched for three things for {asked:1}.', 'I searched for three things at {store:1}.'],
    ...[
      'They searched for three things.',
      'I searched for three things each day.',
      'I ran three searches',
    ],
  ],
  'what was named, by words that can be a quantity': ['first two', 'two'].flatMap((n) =>
    [
      ...[
        'The # are free with every order.',
        'The # are free, the rest cost {price:3}.',
        'The # came back.',
      ],
      ...[
        'Buy the #, get one free.',
        'Shipping is free for the #.',
        'It opens at the #.',
        'It scored the #.',
      ],
    ].map((t) => `{listing:1} and {listing:2} are there. ${t.replace('#', n)}`),
  ),
  'the right number, of something else': [
    ...['more', 'other', 'new', 'further', 'good', 'separate', 'web'].map(
      (w) => `I ran three ${w} searches.`,
    ),
    ...[
      'another',
      'at least',
      'up to',
      'over',
      'nearly',
      'other',
      'last',
      'next',
      'only',
      'first',
    ].map((w) => `I ran ${w} three searches.`),
    ...['offers', 'listings', 'shops', 'watches', 'years', 'days', 'stars', 'replies', 'times'].map(
      (w) => `It has three ${w}.`,
    ),
    ...[
      'It is three.',
      'I ran three.',
      'It costs three.',
      'three',
      'Three!',
      'They sell three ideas.',
    ],
    ...['I looked for three ideas.', 'I searched for three shops.', 'I searched three things.'],
    ...[
      'Only four shops have it.',
      'Four shops.',
      'It came from four other shops.',
      'from four shops',
    ],
    ...['It came from four shops nearby.', 'It came from the four shops.', 'It has four offers.'],
    ...['It came from four stores.', 'Four of the shops, yes.', 'It is the best of four shops.'],
  ],
  'the right number, as a part of another or written another way': [
    ...[
      'twenty-three',
      'twenty three',
      'three hundred',
      'three-hundred',
      'three thousand',
      'three dozen',
    ],
    ...[
      'three and a half',
      'one hundred three',
      'three-',
      '-three',
      '3',
      '３',
      'THREE',
      'ｔｈｒｅｅ',
      'thrеe three',
    ],
    ...[
      'th\u200Bree',
      'three\u0301',
      'thr{listing:1}ee',
      '{listing:1}three',
      'three{listing:1}',
      '_three_',
    ],
    ...[
      'three/four',
      '~three',
      '+three',
      '"three"',
      '(three)',
      'three, three',
      'two or three',
      'ⅲ',
      '③',
    ],
  ].map((n) => `I ran ${n} searches.`),
  'a right count beside an amount': [
    ...fill(BESIDE, ['three searches']),
    ...['It is from # four shops.', 'It is {price:1} from four shops.'].filter(
      (t) => !t.includes('#'),
    ),
    ...[
      'It is from four shops, {price:1}.',
      'It is from four shops, dollars.',
      'It is {price:1}, those two.',
    ],
  ],
  'what was just named, another number of it': [
    'Those two are new.',
    'For {asked:1}, those two are new.',
    '{asked:1}, {asked:2}, {asked:3}: those two are new.',
    '{asked:1} and {asked:1}: those two are new.',
    '{listing:1} at {store:1} for {price:1}: those two are new.',
    '{asked:1} and {asked:2} gave {listing:1}. Those two are new.',
    '{asked:1} gave {listing:1} and {listing:2}. Those two are new.',
    'Those two are new: {listing:1} and {listing:2}.',
    '{listing:1} and {listing:2}. Those two shops are new.',
    '{listing:1} and {listing:2}. I like those two best.',
    '{listing:1} and {listing:2}.\nThose two are new.',
    '{listing:1} and {listing:2}.\n\nThe first two came back.',
    ...['three', 'four', 'five', 'ten', 'twelve', 'twenty'].flatMap((n) => [
      `{listing:1} and {listing:2}. Those ${n} are new.`,
      `{listing:1} and {listing:2}. The first ${n}, and more.`,
    ]),
  ],
  'a count made a rate, or a name before a currency of two words': [
    ...['a day', 'each', 'every week', 'daily', 'ago'].map((r) => `I ran three searches ${r}.`),
    ...['US dollars', 'Canadian dollars', 'Australian dollars'].map((c) => `It is ZX100 ${c}.`),
  ],
  'words read on over the end of a line': [
    ...[
      'I ran three\nsearches.',
      'I ran searches for\nthree things.',
      'I ran searches\nfor three things.',
    ],
    ...['It came from\nfour shops.', 'It came from four\nshops.'],
    ...[
      '{listing:1}, {listing:2}, the\ntwo are new.',
      '{listing:1}, {listing:2}, the first\ntwo are new.',
    ],
    '{listing:1}, {listing:2}, the\nfirst two are new.',
  ],
  'what was just named, read on into something else': [
    ...[
      'hundred',
      'dollars',
      'percent',
      'shops',
      'year warranty',
      'or three',
      'k',
      'thirds',
      'more',
      'searches',
    ],
    ...[
      'others are',
      '{price:1}',
      ', {price:1}',
      '. {price:1}'.slice(1),
      ', dollars',
      'point five',
      '{listing:3}',
    ],
  ].map((after) => `{listing:1} and {listing:2} are new, and the two ${after}.`),
  'a small number that points at nothing named': [
    ...[
      'The other two are new.',
      'All two are new.',
      'Any two are new.',
      'It has two.',
      'Buy two, not one.',
    ],
    ...[
      'My last two replies were wrong.',
      'The last two came back.',
      'The next two are new.',
      'Both two are new.',
    ],
    ...[
      'The top two are new.',
      'It costs two.',
      'At two, it opens.',
      'By the first of two.',
      'A two, at most.',
    ],
  ].map((t) => `{listing:1} and {listing:2}. ${t}`),
  'a name with other digits': [
    ...[
      'ZX200',
      'ZX1000',
      'ZX10',
      'ZX101',
      'ZX001',
      'ZX100A',
      'AZX100',
      'ZX100-2',
      'ZX-100',
      'ZX 100',
      'ZX1OO1',
    ],
    ...[
      '100',
      '1000XM5',
      'WH-1000XM4',
      'WH1000XM5',
      'WH-1000',
      'XM5',
      'ZX100/200',
      'ZX100/ZX200',
      'ZX100+',
    ],
    ...[
      'ZX100.5',
      'ZX100,50',
      'ZX100–200',
      'ZX100ZX100',
      '1ZX100',
      'ZX100²',
      'ZX100½',
      'ZX१००',
      'Q24',
      'V60',
    ],
  ].map((n) => `The ${n} is there.`),
  'a name in another script or case': [
    ...[
      'zx100',
      'Zx100',
      'ＺＸ１００',
      'ZX１００',
      'ΖΧ100',
      'ZХ100',
      'Z\u200BX100',
      'ZX100\u0301',
      'ZX\u00AD100',
    ],
    ...[
      '𝐙𝐗𝟏𝟎𝟎',
      'ⓏⓍ①⓪⓪',
      'wh-1000xm5',
      'WH‑1000XM5',
      'WH–1000XM5',
      '\u202EZX100',
      '\u202E ZX100',
      'ZX100\u2800',
    ],
  ].map((n) => `The ${n} is there.`),
  'a name beside an amount': fill(BESIDE, ['ZX100']).map((t) => `It is ${t}.`),
  'a name beside a unit': [
    ...[
      'W',
      'kg',
      'cm',
      'inches',
      'GB',
      'hours',
      'days',
      'years',
      'stars',
      'litres',
      'mAh',
      'lbs',
      '(kg)',
      'kg/m',
    ],
  ].map((u) => `It is ZX100 ${u}.`),
  'a bare number the person typed': [
    ...[
      'It costs 900.',
      'It is under 900.',
      'The Acme ZX100 under 900 is there.',
      'I found 900 listings.',
    ],
    ...[
      'It comes on December 24.',
      'It comes on 24 December.',
      'It has 7 offers.',
      'I read 7 shops.',
    ],
    ...[
      'It has 24 offers.',
      'The 900 is there.',
      '900 dollars',
      'Sound 7',
      'Sound 7 Pro',
      'Acme 7',
      '7 Pro',
    ],
    ...[
      'It costs 7.',
      'It weighs 7 kg.',
      'It takes 24 hours.',
      'It has 100 stars.',
      'It is 1000 dollars.',
    ],
  ],
  'what the person typed that is no model number': [
    ...[
      'It costs CAD900.',
      'It is CAD900 now.',
      'It draws 900W.',
      'It costs X2.',
      'You get X2 the points.',
    ],
  ],
  'a whole name beside an amount': fill(
    [
      '# dollars',
      '# {price:3}',
      '{price:3} #',
      '#, {price:3}',
      '# CAD',
      '# percent',
      '# {found:3}',
      '#{price:3}',
    ],
    ['Acme Sound 7 Pro'],
  ),
  'a whole name, changed': [
    ...[
      'Acme Sound 8 Pro',
      'Acme Sound 77 Pro',
      'Acme Sound 7, Pro',
      'Acme Sound -7 Pro',
      'Acme Sound 7Pro',
    ],
    ...[
      'acme sound 7 pro',
      'Acme Sound 7  Pro',
      'Acme Sound seven Pro',
      'Acme Sound 7\nPro',
      'Sound 7 Pro Acme',
    ],
    ...['xAcme Sound 7 Pro', 'Acme Sound 7 Pro2', 'Acme Sound 7 Pro-2'],
  ].map((n) => `The ${n} is there.`),
};

describe('texts against the rule', () => {
  it('are at least 300, each written once', () => {
    const all = Object.values(ADVERSARIAL).flat();
    expect(new Set(all).size).toBeGreaterThan(300);
  });
  it.each(Object.entries(ADVERSARIAL))('%s: none passes', (_, texts) => {
    expect(through(texts)).toEqual([]);
  });

  it('a name of another conversation, of a title, of an earlier reply or of the model’s own query', () => {
    const texts = ['The ZX100 is there.', 'The Acme Sound 7 Pro is there.'];
    expect(through(texts)).toEqual(texts);
    // In a title only, or in a query that may be named and was not typed.
    expect(through(['The KX250 is there.'])).toEqual([]);
    expect(through(texts, { typed: TYPED.map((m) => m.replace('ZX100', 'kettle')) })).toEqual(
      texts.slice(1),
    );
    // Typed elsewhere: this conversation's messages do not hold it.
    expect(through(texts, { typed: ['something like that but cheaper'] })).toEqual([]);
    // Typed, and in the query of no search that may be named here.
    expect(through(texts, { names: new Map() })).toEqual([]);
    expect(through(texts, { names: new Map([[1, 'Acme kettle']]) })).toEqual([]);
    // Typed apart, so that the name as one run is the model's.
    expect(through(texts.slice(1), { typed: ['an Acme Sound, 7 of them, Pro'] })).toEqual([]);
  });

  it('an amount the person typed as one word, though the query holds it too', () => {
    const amounts = [
      ...[
        'CAD900',
        'EUR50',
        'USD1200',
        'INR900',
        'AMD900',
        'RS500',
        'KR900',
        'X2',
        'MAX900',
        'UNDER900',
      ],
      ...[
        'SAVE20',
        'TOP10',
        'A900CAD',
        'B50EUR',
        '900W',
        '15GB',
        '2X',
        '3S',
        'OVER900',
        'US900',
        'A$900',
      ],
      // Symbols of currencies that are plain letters, dates and counts.
      ...'R900 P900 K900 L900 E900 G900 N900 B900 TL900 BS900 GS900 FT900 KM900 DH900 LE900'.split(
        ' ',
      ),
      ...'EURO900 NIS900 BTC900 CENT50 LESS900 Q4 H2 FY26 DEC24 JAN24 SEPT24 MON24 AGE12'.split(
        ' ',
      ),
      ...'PM7 PCT20 PCS2 QTY2 YR24 DAY24 NR900'.split(' '),
      ...['under900', 'max-900', 'CAD-900', '900', '9.99', '24/12', '2026-12-24', '7PM'],
    ];
    const says = (a: string, title: string) =>
      verified(
        `It is ${a} now.`,
        behind({
          ...{ typed: [`kettle ${a}`], names: new Map([[1, `kettle ${a}`]]) },
          titles: () => [title],
        }),
      ).reply;
    expect(amounts.filter((a) => says(a, 'Kettle, black') !== `It is ${a} now.`)).toEqual([]);
    // Where a title repeats it, what is shown is the name of the search, never the amount as a figure.
    const named = amounts.filter((a) => says(a, `Kettle ${a}`) !== `It is ${a} now.`);
    for (const a of named) expect(says(a, `Kettle ${a}`)).toBe('It is {asked:1} now.');
    expect(named).toEqual(expect.arrayContaining(['MAX900', 'R900', 'DEC24', 'Q4']));
    // Not with a currency's code, nor beginning with a digit or in small letters.
    expect(named.filter((a) => /^(?:CAD|EUR|USD|INR|AMD)[0-9]|^[^A-Z]|CAD$|EUR$/.test(a))).toEqual(
      [],
    );
  });

  it('a count, where code cannot tell how many there were', () => {
    const counts = [
      'I ran three searches.',
      'I searched for three things.',
      'It came from four shops.',
    ];
    expect(through(counts)).toEqual(counts);
    expect(through(counts, { searches: null, shops: () => null })).toEqual([]);
    expect(through(['It came from four shops.'], { shops: () => null })).toEqual([]);
    // Three searches of which two looked for the same are three searches, and not three ideas.
    const twice = { searches: ['Acme ZX100', 'Acme Aurora', ' acme zx100'] };
    expect(through(counts.slice(0, 2), twice)).toEqual(counts.slice(0, 1));
  });
});

describe('the texts of P2-8d and P2-8d-f1, with this rule before the check', () => {
  const ANY: KnownIds = {
    ...{ listing: upTo(99), search: upTo(99), watch: upTo(99), proposal: upTo(99) },
    ...{ asked: upTo(99), counted: upTo(99) },
  };
  const { conversations, adversarial, own } = corpus;

  it('are refused whole, 5,264 checks, in the conversations they were asked in', () => {
    let checks = 0;
    const passed: string[] = [];
    for (const { messages, queries } of Object.values(conversations)) {
      const named = queries.every((q) => askedOf({ input: q }, messages) !== null);
      const asked = named ? ANY.asked : new Set<number>();
      const all: Behind = {
        typed: messages,
        names: new Map(named ? queries.map((q, i) => [i + 1, q]) : []),
        searches: queries,
        shops: () => 5,
        ...{ counted: 1, titles: () => queries },
      };
      const ask = (text: string, known: KnownIds) => {
        checks += 1;
        if (replyFault(verified(text, all).checked, known) === null) passed.push(text);
      };
      for (const { fault, known, texts } of own) {
        if (fault === null) continue;
        const ids = {
          ...{ listing: new Set(known.listing), search: new Set(known.search) },
          ...{ watch: new Set(known.watch), proposal: new Set(known.proposal) },
        };
        for (const t of texts) ask(t, { ...ids, asked, counted: ANY.counted });
      }
      for (const text of Object.values(adversarial).flat()) ask(text, { ...ANY, asked });
    }
    expect(checks).toBe(5_264);
    expect(passed).toEqual([]);
  });
});

describe('over many generated texts', () => {
  let seed = 11;
  const random = (n: number) => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) % n;
  };
  const pick = <T>(from: readonly T[]): T => from[random(from.length)] as T;
  const ATOMS = [
    ...['{listing:1} and {listing:2}.', '{asked:1} and {asked:2},', 'those two are'],
    ...['from four shops,', 'from four shops', 'from five shops,', 'the first two', 'those two'],
    ...['I ran three searches.', 'I have run three searches:', 'I searched for three things.'],
    ...[
      'ZX100',
      'ZX100',
      'Acme ZX100',
      'WH-1000XM5',
      'ZX200',
      '900',
      '7',
      'Acme Sound 7 Pro',
      'V60',
      'CAD900',
    ],
    ...[
      'two',
      'three',
      'three',
      'four',
      'five',
      'Two',
      'Three',
      'searches',
      'searches',
      'shops',
      'things',
    ],
    ...[
      'the',
      'The',
      'those',
      'first',
      'run',
      'ran',
      'from',
      'for',
      'searched',
      'of',
      'are',
      'came',
      'other',
    ],
    ...[
      '{price:1}',
      '{headline:1}',
      '{asked:1}',
      '{asked:2}',
      '{listing:1}',
      '{listing:2}',
      '{shops:1}',
    ],
    ...[
      'dollars',
      'CAD',
      'k',
      '万',
      'percent',
      'kg',
      'offers',
      'more',
      '-',
      '.',
      ',',
      '(',
      '\u200B',
    ],
  ];
  const GLUE = [' ', ' ', ' ', ' ', ' ', ' ', ' ', '. ', ', ', ': ', '\n', '', '-'];
  const written = () =>
    Array.from({ length: 2 + random(8) }, () => pick(ATOMS) + pick(GLUE)).join('');

  /** The words each placeholder may have been put in for; itself where the model wrote it. */
  const FROM: Readonly<Record<string, string>> = {
    ...{ 'asked:1': '(?:Acme )?ZX100', 'asked:2': '(?:Sony )?WH-1000XM5' },
    ...{ 'asked:3': 'Acme Sound 7 Pro', 'shops:1': 'four shops' },
  };
  const literal = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
  const madeOf = (reply: string) =>
    new RegExp(
      `^${partsOf(reply)
        .map((p) => {
          if ('text' in p) return literal(p.text);
          const words = FROM[`${p.ref}:${p.id}`];
          const own = literal(`{${p.ref}:${p.id}}`);
          return words === undefined ? own : `(?:${own}|${words})`;
        })
        .join('')}$`,
    );

  it('lets no digit through at all, and no number word but a count that is right', () => {
    const stood = { searches: 0, things: 0, named: 0, names: 0, shops: 0, refused: 0 };
    for (let i = 0; i < 60_000; i++) {
      const text = written();
      const { reply, checked } = verified(text, behind());
      const as = JSON.stringify(text);
      expect(checked, as).toHaveLength(reply.length);
      if (replyFault(text, KNOWN) === null) expect([reply, checked], as).toEqual([text, text]);
      if (replyFault(checked, KNOWN) !== null) {
        stood.refused += 1;
        continue;
      }
      // Nothing was changed but a name or a count of shops into its own placeholder.
      if (reply !== text) {
        expect(text, as).toMatch(madeOf(reply));
        const put = (kind: string) => reply.split(kind).length - text.split(kind).length;
        if (put('{asked:') > 0) stood.names += 1;
        if (put('{shops:') > 0) stood.shops += 1;
      }
      const words = partsOf(reply)
        .map((p) => ('text' in p ? p.text : ' '.repeat(`{${p.ref}:${p.id}}`.length)))
        .join('');
      expect(words, as).not.toMatch(/\p{N}/u);
      // Every number word left is one of those that were covered, whole, and what it says is so.
      let covered = reply;
      for (const m of words.matchAll(/(?<!\p{L})(?:two|three|four|five)(?!\p{L})/giu)) {
        covered = `${covered.slice(0, m.index)}${'n'.repeat(m[0].length)}${covered.slice(m.index + m[0].length)}`;
        const [before, after] = [words.slice(0, m.index), words.slice(m.index + m[0].length)];
        const all = /(?:^|[\s.])I (?:ran|have run|searched for) $/.test(before);
        if (all && /^ searches[.:]\s/.test(`${after} `)) stood.searches += 1;
        else if (all && /^ things\.\s/.test(`${after} `)) stood.things += 1;
        else {
          expect(before, as).toMatch(/those $/i);
          expect(after, as).toMatch(/^(?:[.,:)]|$|\s+(?:are|came)(?!\p{L}))/u);
          const line = reply.slice(reply.lastIndexOf('\n', m.index) + 1, m.index);
          const of = (kinds: string) =>
            new Set(
              [...line.matchAll(new RegExp(`\\{(?:${kinds}):(\\d)\\}`, 'g'))].map((x) => x[1]),
            ).size;
          const counts = [of('asked|headline|shops'), of('listing|price')].filter((n) => n > 0);
          expect(new Set(counts), as).toEqual(new Set([m[0].toLowerCase() === 'two' ? 2 : 3]));
          stood.named += 1;
          continue;
        }
        expect(m[0], as).toBe('three');
      }
      expect(checked, as).toBe(covered);
    }
    for (const [what, n] of Object.entries(stood)) expect(n, what).toBeGreaterThan(20);
  }, 60_000);

  it('is read in time that grows with the text, whatever it repeats', () => {
    const from = performance.now();
    for (const piece of [
      'ZX100 ',
      '(',
      '{listing:1} those two, ',
      'three searches ',
      '. ',
      'Acme Sound 7 ',
      'I ran three searches ',
      'three things ',
    ]) {
      verified(piece.repeat(Math.floor(ASSISTANT_TEXT_MAX / piece.length)), behind());
    }
    expect(performance.now() - from).toBeLessThan(5_000);
  });
});

describe('the last writing', () => {
  const some = (id: number) => id <= 4;
  const last = (text: string, over: Partial<Behind> = {}) =>
    lastWriting(text, KNOWN, some, behind(over));

  it('stands with what was verified, beside the fixed words for a search that cannot be named', () => {
    const said =
      'I ran three searches. The ZX100 and {asked:4}; {asked:4} and {asked:1}, from four shops, those two.';
    // Two are named, and the one that cannot be is none of them for a reader: it was asked as written.
    const words = "something whose name can't be shown here";
    expect(last(said)).toEqual({
      reply: said
        .replaceAll('{asked:4}', words)
        .replace('ZX100', '{asked:1}')
        .replace('four shops', '{shops:1}'),
      fault: null,
    });
    expect(last('The ZX200 and {asked:4}.').fault).toBe('number');
    expect(last('The ZX100{asked:4}.').fault).not.toBeNull();
  });

  it('is judged as it is stored where it is cut, through what was put in or verified too', () => {
    // The fixed words make it longer than the store takes, and the cut falls at every place of the end.
    const words = "something whose name can't be shown here";
    const ends = { stored: 0, refused: 0 };
    for (const end of [' the ZX100 and I', ' {listing:1} {listing:2} those two are']) {
      for (let pad = ASSISTANT_TEXT_MAX - 100; pad < ASSISTANT_TEXT_MAX - 8; pad++) {
        const text = `{asked:4}${' a'.repeat(ASSISTANT_TEXT_MAX).slice(0, pad)}${end}`;
        const { reply, fault } = last(text);
        if (fault !== null) {
          ends.refused += 1;
          continue;
        }
        ends.stored += 1;
        expect(reply.startsWith(words)).toBe(true);
        const left = partsOf(reply).flatMap((p) => ('text' in p ? [p.text] : []));
        expect(left.join(''), end).not.toMatch(/[0-9{}]/);
      }
    }
    for (const n of Object.values(ends)) expect(n).toBeGreaterThan(10);
  });
});
