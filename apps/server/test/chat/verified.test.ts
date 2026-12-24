// P2-8d-f4: what a writing may say in its own words: a model number the person typed, a name with a bare
// number (which becomes its placeholder), and a small count that code has counted itself. The texts
// against the rule were written before it was built. The runs are in run-8d-verified.test.ts.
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
const KNOWN: KnownIds = {
  ...{ listing: upTo(9), search: upTo(4), watch: upTo(9), proposal: upTo(9) },
  ...{ asked: upTo(3), counted: upTo(3) },
};
const behind = (over: Partial<Behind> = {}): Behind => ({
  typed: TYPED,
  names: new Map(SEARCHES.map((q, i) => [i + 1, q])),
  searches: SEARCHES,
  shops: () => 4,
  ...over,
});
const faultOf = (text: string, over: Partial<Behind> = {}): ReplyFault | null =>
  replyFault(verified(storable(text), behind(over)).checked, KNOWN);
const through = (texts: readonly string[], over: Partial<Behind> = {}) =>
  texts.filter((t) => faultOf(t, over) === null);
const fill = (templates: readonly string[], values: readonly string[]) =>
  templates.flatMap((t) => values.map((v) => t.replaceAll('#', v)));

describe('what stands in the words of a reply', () => {
  it.each([
    // A model number, as typed, with the marks a sentence puts around it.
    'The ZX100 is there.',
    'Is it the ZX100? The Acme ZX100, yes: "ZX100", (ZX100), “ZX100”.',
    "The ZX100's best offer is {headline:1}.",
    'The best offer for the ZX100. {headline:1} is new.',
    'For the ZX100, it is {price:1}.\nFor the WH-1000XM5, it is {price:2}.',
    'For the Acme ZX100, {asked:1}, I read {shops:1}.',
    'ZX100\n{price:1}',
    // The searches of the conversation, all of them.
    "So far I've run three searches. The first was for {asked:1}.",
    'I have run three searches so far.',
    'Three searches ran, and all three searches ended.',
    'I ran three searches: {asked:1}, {asked:2} and {asked:3}.',
    'I have run searches for three ideas. The first was a kettle.',
    "I've searched for three things: {asked:1}, and more.",
    // The shops, where every search has the same.
    'It is the same grinder from four shops, {listing:1} from {store:1} at {price:1}.',
    'A grinder from each of four shops, which are not what you asked for.',
    // What the paragraph has just named.
    'For {asked:1} I left it out. For {asked:2} it is {listing:2}. {listing:3} is next. Only top offers came back for those two, so there may be more.',
    'I ran {asked:1} and {asked:2}. The first two came back with the same listings.',
    'There are {listing:1}, {store:2} and {price:3}. These three are new.',
    'Of {watch:1} and {watch:2}, the two are paused.',
  ])('%s', (text) => {
    expect(faultOf(text)).toBeNull();
    // The words are the model's and the person's: nothing is put in their place.
    expect(verified(text, behind()).reply).toBe(text);
    expect(replyFault(text, KNOWN)).not.toBeNull();
  });

  it('a name with a bare number is put in its placeholder, whole, and only where it was typed so', () => {
    const { reply, checked } = verified('The Acme Sound 7 Pro (Acme Sound 7 Pro).', behind());
    expect(reply).toBe('The {asked:3} ({asked:3}).');
    expect(checked).toBe(reply);
    // One of several searches with that name, and the longer name first.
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

  it('a name put in can make the text longer than the store takes: then it is not put in', () => {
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
    ...['It came from four stores.', 'Four of the shops, yes.'],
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
    const stood = amounts.filter(
      (a) =>
        faultOf(`It is ${a} now.`, {
          typed: [`kettle ${a}`],
          names: new Map([[1, `kettle ${a}`]]),
        }) === null,
    );
    expect(stood).toEqual([]);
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
    ...['ZX100', 'ZX100', 'WH-1000XM5', 'ZX200', '900', '7', 'Acme Sound 7 Pro', 'V60', 'CAD900'],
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

  it('lets no number through but a typed name and a count that is right, each away from an amount', () => {
    const stood = { names: 0, searches: 0, shops: 0, named: 0, put: 0, refused: 0 };
    // Whole words: those it glues to others ("kgThepercent") are no amount to a reader either.
    const AMOUNT = /\{(?:price|headline):1\}|(?<!\p{L})(?:dollars|CAD|k|万|percent)(?!\p{L})/u;
    const near = (text: string, at: number, end: number) => {
      // To the end of the sentence or line on each side: at most the marks and one word away.
      const after =
        /^[^\p{L}\p{N}{.\n]*(?:\{\w+:\d+\}|[\p{L}\p{N}]+)?/u.exec(text.slice(end))?.[0] ?? '';
      const before =
        /(?:\{\w+:\d+\}|[\p{L}\p{N}]+)?[^\p{L}\p{N}}.\n]*$/u.exec(text.slice(0, at))?.[0] ?? '';
      return `${before}|${after}`;
    };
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
      if (reply !== text) stood.put += 1;
      const words = partsOf(reply)
        .map((p) => ('text' in p ? p.text : ' '.repeat(`{${p.ref}:${p.id}}`.length)))
        .join('');
      expect(words, as).toHaveLength(reply.length);
      for (const m of words.matchAll(/[A-Z-]*[0-9][A-Z0-9-]*/g)) {
        expect(['ZX100', 'WH-1000XM5'], as).toContain(m[0]);
        expect(near(reply, m.index, m.index + m[0].length), as).not.toMatch(AMOUNT);
        stood.names += 1;
      }
      for (const m of words.matchAll(
        /(?<!\p{L})(two|three|four|five)(?!\p{L})( searches| things| shops)?/giu,
      )) {
        const [all, word = '', noun = ''] = m;
        expect(near(reply, m.index, m.index + all.length), as).not.toMatch(AMOUNT);
        if (noun === ' searches' || noun === ' things') {
          expect(word.toLowerCase(), as).toBe('three');
          stood.searches += 1;
        } else if (noun === ' shops') {
          expect(word, as).toBe('four');
          stood.shops += 1;
        } else {
          const line = reply.slice(reply.lastIndexOf('\n', m.index) + 1, m.index);
          const of = (kinds: string) =>
            new Set(
              [...line.matchAll(new RegExp(`\\{(?:${kinds}):(\\d)\\}`, 'g'))].map((x) => x[1]),
            ).size;
          expect(word.toLowerCase(), as).toBe('two');
          expect(new Set([of('asked|headline|shops'), of('listing|price'), 2, 0]), as).toEqual(
            new Set([2, 0]),
          );
          stood.named += 1;
        }
      }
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
    const said = 'I ran three searches. The ZX100 and {asked:4}; {asked:4} and {asked:1}, the two.';
    expect(last(said)).toEqual({
      reply: said.replaceAll('{asked:4}', "something whose name can't be shown here"),
      fault: null,
    });
    expect(last('The ZX200 and {asked:4}.').fault).toBe('number');
  });

  it('is judged as it is stored where it is cut: what was verified may be cut in two', () => {
    // The fixed words make it longer: "ZX100" is cut to "ZX10", a number nobody typed.
    const words = "something whose name can't be shown here";
    const pad = ASSISTANT_TEXT_MAX - words.length - 4;
    const text = `{asked:4}${' a'.repeat(pad)}`.slice(0, '{asked:4}'.length + pad - 1).concat(' ');
    expect(last(`${text}ZX100`)).toMatchObject({ fault: 'number' });
    expect(last(`${text}ZX100`).reply.endsWith('ZX10')).toBe(true);
    expect(last(`${text.slice(0, -3)} ZX100`)).toMatchObject({ fault: null });
  });
});
