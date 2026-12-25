// P2-8d-f23: the repair says where the refused sentences of a reply stand, and says nothing where code
// cannot tell. One split serves this and the number of searches (split.ts).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { placeOf } from '../../src/chat/place.ts';
import { sendBackWords } from '../../src/chat/repair.ts';
import { type KnownIds, REPLY_FAULTS, replyFault, replyFaults } from '../../src/chat/reply.ts';
import { endsInShortForm, sentencesIn } from '../../src/chat/split.ts';
import { ASSISTANT_TEXT_MAX } from '../../src/chat/store.ts';
import { urlOf } from './harness.ts';
import { asks, says, Talk } from './run-harness.ts';

const ids = new Set([1, 2]);
const KNOWN: KnownIds = {
  ...{ listing: ids, search: ids, watch: ids, proposal: ids, asked: ids, counted: ids },
};
const place = (text: string) => placeOf(text, replyFaults(text, KNOWN).faults, KNOWN);
const split = (text: string) => Array.from(sentencesIn(text), ([sentence]) => sentence);

describe('the split into sentences', () => {
  it.each<[string, string[]]>([
    ['', []],
    [' \n ', []],
    ['One of them', ['One of them']],
    ['It is new. Is it? Yes!', ['It is new.', 'Is it?', 'Yes!']],
    ['A 7.5 inch one at www.shop.example. Ok.', ['A 7.5 inch one at www.shop.example.', 'Ok.']],
    ['Best offer\n{price:1}\n\nFine.', ['Best offer', '{price:1}', 'Fine.']],
    ['Well... it is.', ['Well...', 'it is.']],
    ['It says "new." The rest.', ['It says "new." The rest.']],
  ])('%j', (text, sentences) => {
    expect(split(text)).toEqual(sentences);
  });

  it.each(['Acme Inc.', 'e.g.', 'the U.S.', 'Mr.', '(approx.', 'J.'])(
    'a stop may be a short form\u2019s: %s',
    (text) => expect(endsInShortForm(text)).toBe(true),
  );
  it.each(['Acme zinc.', 'It is new.', '{price:1}.', 'Inc', 'Inc!'])(
    'and here it is none: %s',
    (text) => expect(endsInShortForm(text)).toBe(false),
  );
});

describe('the place of the faults', () => {
  it.each([
    ['The ZX100 is new. It is in stock.', 'The fault is in the first sentence.'],
    ['It is new. It is the ZX100. Fine.', 'The fault is in the second sentence.'],
    ['It is new. It is the ZX100.', 'The fault is in the last sentence.'],
    ['It is new. Two shops have the ZX100.', 'The faults are in the last sentence.'],
    ['The ZX100. Two shops.', 'The faults are in the first and the last sentence.'],
    [
      'Two. Fine. Three. And four. Ok.',
      'The faults are in the first, the third and the fourth sentence.',
    ],
    ['It is new.\nSee {listing:9}!\n\nFine', 'The fault is in the second sentence.'],
    [
      'It is -{price:1}. It is {x}. It is $.',
      'The faults are in the first, the second and the last sentence.',
    ],
  ])('%j', (text, told) => {
    expect(place(text)).toBe(told);
  });

  // Written out, not built: a name misspelt in the code is not misspelt here too.
  const NAMES = `first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth
    thirteenth fourteenth fifteenth sixteenth seventeenth eighteenth nineteenth twentieth twenty-first
    twenty-second twenty-third twenty-fourth twenty-fifth twenty-sixth twenty-seventh twenty-eighth
    twenty-ninth thirtieth thirty-first thirty-second thirty-third thirty-fourth thirty-fifth
    thirty-sixth thirty-seventh thirty-eighth thirty-ninth fortieth forty-first forty-second
    forty-third forty-fourth forty-fifth forty-sixth forty-seventh forty-eighth forty-ninth fiftieth
    fifty-first fifty-second fifty-third fifty-fourth fifty-fifth fifty-sixth fifty-seventh
    fifty-eighth fifty-ninth`.split(/\s+/);
  const sentences = (n: number, at: number) =>
    Array.from({ length: n }, (_, i) => (i + 1 === at ? 'The ZX100.' : 'Fine.')).join(' ');
  it('is counted, each by its name, to the fifty-ninth; past that only the last is told', () => {
    expect(NAMES).toHaveLength(59);
    for (const [i, name] of NAMES.entries())
      expect(place(sentences(80, i + 1))).toBe(`The fault is in the ${name} sentence.`);
    expect(place(sentences(80, 60))).toBeNull();
    expect(place(sentences(80, 80))).toBe('The fault is in the last sentence.');
  });

  const SECOND = 'The fault is in the second sentence.';
  // Each may be the only one of its kind in a sentence that is told.
  it.each([
    ...['nice, good', 'nice; good', 'nice: good', 'nice/good', 'nice & good', 'nice @ home'],
    ...['a *nice* lamp', 'a _nice_ lamp', 'nice - good', 'nice \u2014 good', 'nice + good'],
    ...[
      'nice\u00a0lamp',
      'shop.example',
      'www.shop.example',
      "a shop's lamp",
      'a shop\u2019s lamp',
    ],
    ...[
      "{store:1}'s lamp",
      'a (nice) lamp',
      'a [nice] lamp',
      'a "nice" lamp',
      'a \u201Cnice\u201D lamp',
    ],
    ...['{listing:1}', 'caf\u00e9', 'good', '(as read)', '"good"', '\u201Cgood\u201D', '{price:1}'],
    ...['a (nice "new") lamp', 'Acme zinc'],
  ])('is told beside a plain sentence: %s', (words) => {
    for (const stop of '.!?')
      expect(place(`It is ${words}${stop} It is the ZX100. Fine.`), stop).toBe(SECOND);
    expect(place(`Fine. It is the ZX100. It is ${words}`), 'the last, without a stop').toBe(SECOND);
  });
  it.each([
    [
      'a figure with a point',
      'It is 7.5 long. It is good. Fine.',
      'The fault is in the first sentence.',
    ],
    ['a figure at the end', 'It costs 7. It is good. Fine.', 'The fault is in the first sentence.'],
    [
      'a percent sign at the end',
      'It is off by %. It is good. Fine.',
      'The fault is in the first sentence.',
    ],
    [
      'a currency sign at the end',
      'It is in €. It is good. Fine.',
      'The fault is in the first sentence.',
    ],
    ['signs in it', 'It is $ or % less. It is good. Fine.', 'The fault is in the first sentence.'],
    [
      'a figure with an apostrophe',
      "The 900's in. It is good. Fine.",
      'The fault is in the first sentence.',
    ],
    ['a small letter first', 'it is good. It is the ZX100. Fine.', SECOND],
    ['a figure first', '7 are good. It is new. Fine.', 'The fault is in the first sentence.'],
    ['placeholders first', '{store:1} is. {listing:9} is. Fine.', SECOND],
    ['a capital with a mark on it', '\u00c0 la carte. \u00c9t\u00e9 ZX100. Fine.', SECOND],
    ['a short form at the end', 'Fine. The ZX100 is. It is by Acme Inc.', SECOND],
  ])('is told with %s', (_, text, told) => {
    expect(place(text)).toBe(told);
  });

  it.each([
    ['nothing is wrong', 'It is new. It is in stock.'],
    ['there is one sentence', 'The ZX100 is new.'],
    ['there are too many placeholders', `It is ${'{listing:1} '.repeat(65)}now. The ZX100.`],
    ['a fault is over the end of a line', '{price:1}\n\u4E07\u5186. Fine.'],
    ['one is, beside another', 'The ZX100. {price:1}\n\u4E07\u5186. Fine.'],
    // Review of PR 181, finding 4: the first shows the same fault, so the second went untold.
    [
      'one is, beside one of its own kind',
      'It is {price:1}k now. Or {price:2}\n\u4E07\u5186. Fine.',
    ],
  ])('is not told where %s', (_, text) => {
    expect(place(text)).toBeNull();
  });

  // Each stands before a sentence at fault, whose place would be counted wrongly or could be.
  it.each([
    ...[
      '- Good.',
      '* Good.',
      '\u2022 Good.',
      '+ Good.',
      '\u2013 Good.',
      '> Good.',
      '# Good',
      '| a | b |',
    ],
    ...[
      '1. Good.',
      '1) Good.',
      '(1) Good.',
      '[1] Good.',
      '1\\. Good.',
      '**1. Good.**',
      '> 1. Good.',
    ],
    ...[
      'It is good:\n- a\n- b',
      'Vol. 2 is good.',
      'Gen. 2 is good.',
      '1.',
      'It is good. 2.',
      '\u0661. Good.',
    ],
    ...[
      'It says "good."',
      'It says \u201Cgood.\u201D',
      'It says \u2018good.\u2019',
      "It says 'good.'",
    ],
    ...['It is (good.)', 'It is [good.]', '\u00ABGood.\u00BB', '**Good.**', '_Good._', '`Good.`'],
    ...[
      '**Good**.',
      '~~Good.~~',
      '\u201EGood.\u201C It is.',
      'Good.\u2020',
      'Good. \u{1F44D}',
      'Good.\u{1F44D}',
    ],
    ...[
      'Good \u{1F44D}',
      'Good.\u200B',
      'Good.\u2014',
      'Good...',
      'Good\u2026',
      'Good!!',
      'Good?!',
      'Good.It is.',
    ],
    ...[
      'Good!it is.',
      'It is (see. It is new) good.',
      'It is "good. It is" new.',
      'It is [a. It] b.',
    ],
    ...[
      'It is \u201Cgood. It\u201D is.',
      'See {listing. It} is.',
      'It is good) now.',
      'It is 5" long.',
    ],
    ...[
      'It is 12. 50 long.',
      'It is new\nin stock.',
      'It is by\nNorth Audio.',
      'The best is\n{listing:1}.',
    ],
    ...['---', 'Well... it is.', 'It is good. it is new.'],
    ...[
      '\u5F88\u597D\u3002\u5F88\u65B0\u3002',
      '\u826F\u3044\u3002',
      '\u0905\u091A\u094D\u091B\u093E \u0964',
    ],
    ...[
      '\u062C\u064A\u062F\u061F \u0646\u0639\u0645.',
      '\u0395\u03AF\u03BD\u03B1\u03B9; \u039D\u03B1\u03B9.',
      '\u0414\u0430.',
      'Good\uFF0E Good\uFF01',
    ],
    ...['Good.\tIt\tis.', 'Good. It is\u2028new.', '\u00BFGood?'],
    ...[
      'It is g\u200Bood.',
      'It is good,.',
      'It is good-.',
      "It is 'good' now.",
      'It is {price:1}.it is.',
    ],
    // One bracket or quotation mark alone.
    ...['(', ')', '[', ']', '\u201C', '\u201D', '"'].map((mark) => `It is ${mark}good now.`),
    // Every short form that split.ts lists.
    ...['Acme A.', 'e.g.', 'the U.S.', 'etc.', 'the best vs.', 'approx.', 'Acme Inc.', 'Acme Ltd.'],
    ...['Acme Corp.', 'Acme Co.', 'Dr.', 'Mr.', 'Mrs.', 'Ms.', 'St.', 'No.', 'incl.', 'ETC.'],
  ])('is not told after %j', (words) => {
    for (const gap of [' ', '\n']) expect(place(`${words}${gap}It is the ZX100. Fine.`)).toBeNull();
  });

  it.each(['The lamps', '**The lamps**', 'I found:', 'It is new', '{listing:1}'])(
    'is not told after a line that ends without a stop: %s',
    (line) => expect(place(`${line}\nIt is the ZX100. Fine.`)).toBeNull(),
  );

  // Second look at PR 181: a figure right after a stop that ends a sentence; and the last sentence, the
  // last line and the middle of a sentence, which the forms above do not try.
  it.each([
    'It is new.2 shops have it. Take it.',
    'It is good.7 of them fit. It is the ZX100. Fine.',
    'It is new.1 Two shops have it. Take it.',
    'Two of them are ca. long.',
    'Fine. The ZX100 is by\nNorth Audio.',
    'Acme \u03B5\u03AF\u03BD\u03B1\u03B9 \u03BA\u03B1\u03BB\u03CC; \u039D\u03B1\u03B9. Acme \u03BA\u03AC\u03BD\u03B5\u03B9 100. Ok.',
  ])('is not told in %j', (text) => {
    expect(replyFaults(text, KNOWN).faults).not.toEqual([]);
    expect(place(text)).toBeNull();
  });
  it.each(['7.5', 'v2.0', 'shop.example and 7'])('is told with a stop inside: %s', (word) => {
    expect(place(`Fine. It is ${word} now. Ok.`)).toBe(SECOND);
  });

  // The stated gaps: what code counts here, not what a person does.
  it.each([
    ...[
      'Yahoo! Shop has it.',
      'The Prof. Snape robe.',
      'Step a one. Open it.',
      'It is ca. {price:1}.',
    ],
  ])('counts a stop that ends no sentence before a capital or a placeholder: %s', (words) => {
    expect(place(`${words} It is the ZX100. Fine.`)).toBe('The fault is in the third sentence.');
  });
  it('counts no end at a full stop without a space before a small letter', () => {
    expect(place('It is good.it is new. It is the ZX100. Fine.')).toBe(SECOND);
  });

  // Why no fault of the whole goes untold: none reaches over the stop and the blank between two.
  it('of plain sentences holds every fault of the whole', () => {
    const PIECES = [
      ...[
        '{price:1}',
        '{shops:2}',
        '{listing:9}',
        'k',
        'K',
        'USD',
        'fine',
        'Thir',
        'teen',
        'Hund',
        'red',
      ],
      ...[
        '7',
        '$',
        '%',
        '-',
        '+',
        'two',
        'Million',
        'Half',
        '({price:1})',
        '"{price:1}"',
        '€',
        '(as read)',
      ],
    ];
    let told = 0;
    for (const end of PIECES)
      for (const start of PIECES)
        for (const between of ['. ', '!\n', '? \n\n']) {
          const [first, last] = [`It is ${end}`, `${start} it is.`];
          const text = first + between + last;
          if (place(text) === null) continue;
          told += 1;
          const alone = [first, last].flatMap((one) => replyFaults(one, KNOWN).faults);
          expect(new Set(replyFaults(text, KNOWN).faults), text).toEqual(new Set(alone));
        }
    expect(told).toBeGreaterThan(300);
  });

  it('takes no longer on a long text', () => {
    for (const piece of [
      '7. A',
      '\n',
      ' \n',
      'a. ',
      'Two. ',
      '.)',
      '1',
      '- ',
      'Inc. ',
      '{price:1}',
      '(',
      '"',
      'a.a',
    ]) {
      const text = `A ZX100. ${piece.repeat(ASSISTANT_TEXT_MAX)}`.slice(0, ASSISTANT_TEXT_MAX);
      const from = performance.now();
      place(text);
      expect(performance.now() - from, piece).toBeLessThan(1_000);
    }
  });
});

describe('in the repair', () => {
  const words = (text: string) =>
    sendBackWords({
      ...{ ...replyFaults(text, KNOWN), text, known: KNOWN },
      ...{ asked: [{ id: 1, query: 'Acme ZX100' }], unnamed: [] },
    });

  // To the byte what the trial of P2-8d-f23 sent.
  it('stands once, after the rules and before what is said of a count', () => {
    expect(words('It is new. The ZX100 is in stock.')).toBe(
      'Written by code, not by the person: your reply was not shown to them. It holds a digit outside a placeholder: often one in a product\'s name or model, the number of a search, or the number of a list item. Take every one out. Where you name exactly what a search was for, write it only as its placeholder, in a closing too: {asked:1} for <data name="query">"Acme ZX100"</data>; for any other search say "my search", or what kind of product it was for, with no number. A placeholder shows the person what stands beside it here: write the placeholder alone. Name a listing as {listing:ID}, a price as {price:ID}, and give no search a number. The fault is in the last sentence. A count stands only as its placeholder, which shows the number and its noun: {shops:ID} the shops a search read, {qualified:ID} those that qualified, {found:ID} the listings it found. Leave out the sentence that gives a count of anything else, and never put a vague word in its place. Do not repeat a number from a title: name the listing as {listing:ID}, or leave that out. Write the whole reply again and change only the sentences that hold a fault; do not put the figure another way. Do not mention this.',
    );
  });

  it('is all that it adds: the same reply in one sentence gets the same words without it', () => {
    const [two, one] = ['It is new. The ZX100 is there.', 'It is new, the ZX100 is there.'];
    expect(words(two).replace(' The fault is in the last sentence.', '')).toBe(words(one));
    expect(words(one)).not.toMatch(/fault (?:is|are) in/);
  });

  it('is of the whole text, its first character too', () => {
    expect(words('7 of them. Fine.')).toContain(' The fault is in the first sentence. ');
  });

  it('holds no word that the check would refuse, up to the nineteenth sentence', () => {
    for (let at = 1; at < 20; at++) {
      const told = place([...Array(at - 1).fill('Fine.'), 'The ZX100.', 'Fine.'].join(' '));
      expect(told).not.toBeNull();
      expect(replyFault(told ?? '', KNOWN), told ?? '').toBeNull();
    }
  });

  it('knows every fault but too many placeholders', () => {
    const one: Record<string, string> = {
      ...{ brace: 'A }.', number: 'A 7.', currency_or_percent: 'A $.', number_word: 'A two.' },
      ...{ price_touched: 'A -{price:1}.', unknown_id: 'A {listing:9}.' },
    };
    for (const fault of REPLY_FAULTS.filter((f) => f !== 'too_many_references')) {
      expect(replyFaults(one[fault] ?? '', KNOWN).faults).toEqual([fault]);
      expect(place(`Fine. ${one[fault]} Fine.`), fault).toBe(
        'The fault is in the second sentence.',
      );
    }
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
  const sent = () => JSON.stringify(t.requests.at(-1)?.messages.at(-1));

  it('is told of the reply as it is stored, by the ids it may name', async () => {
    await t.ask(id, 'hm', says('Fi\u0000ne. See {listing:9}. Ok.'), says('Fine.'));
    expect(sent()).toContain('The fault is in the second sentence.');
    await t.ask(id, 'hm', says('Look:\n- It is 7.\n- Fine.'), says('Fine.'));
    expect(sent()).toContain('Written by code');
    expect(sent()).not.toMatch(/faults? (?:is|are) in/);
  });

  it('holds no sentence at fault for an id that a tool gave', async () => {
    t.script('lamp', { [urlOf('shop')]: { read: { title: 'lamp' } } });
    const look = asks([['search_products', { query: 'lamp' }]]);
    await t.ask(id, 'a lamp?', look, says('See {listing:1}. Or {listing:9}. Ok.'), says('Fine.'));
    expect(sent()).toContain('The fault is in the second sentence.');
  });
});
