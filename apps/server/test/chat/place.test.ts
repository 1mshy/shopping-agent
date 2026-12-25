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
    ['It is new\nSee {listing:9}\nFine', 'The fault is in the second sentence.'],
    [
      'It is -{price:1}. It is {x}. It is $.',
      'The faults are in the first, the second and the last sentence.',
    ],
  ])('%j', (text, told) => {
    expect(place(text)).toBe(told);
  });

  const sentences = (n: number, at: number) =>
    Array.from({ length: n }, (_, i) => (i + 1 === at ? 'The ZX100.' : 'Fine.')).join(' ');
  it.each([
    ...([
      [11, 'eleventh'],
      [19, 'nineteenth'],
      [20, 'twentieth'],
      [21, 'twenty-first'],
    ] as const),
    ...([
      [30, 'thirtieth'],
      [42, 'forty-second'],
      [50, 'fiftieth'],
      [59, 'fifty-ninth'],
    ] as const),
  ])('is counted: %i is the %s', (at, name) => {
    expect(place(sentences(80, at))).toBe(`The fault is in the ${name} sentence.`);
  });
  it('is not told past the fifty-ninth, but for the last', () => {
    expect(place(sentences(80, 60))).toBeNull();
    expect(place(sentences(80, 80))).toBe('The fault is in the last sentence.');
  });

  it.each([
    ['nothing is wrong', 'It is new. It is in stock.'],
    ['there is one sentence', 'The ZX100 is new.'],
    ['there are too many placeholders', `${'{listing:1} '.repeat(65)}. The ZX100.`],
    ['no one sentence shows the fault', '{price:1}\n万円. Fine.'],
    ['one of the faults is of no one sentence', 'The ZX100. {price:1}\n万円. Fine.'],
    ['it has a dash list', 'I found:\n- {listing:1}, the ZX100\n- {listing:2}\nBoth are new.'],
    ['it has a list of stars', '* {listing:1}\n* The ZX100'],
    ['it has a list of dots', '• {listing:1}\n• The ZX100'],
    ['it has a list set in', 'I found:\n\n  * {listing:1}\n\t• {listing:2}\nThe ZX100 is new.'],
    ['it has a numbered list', 'I found:\n1. {listing:1}.\n2. {listing:2}.\nBoth are new.'],
    ['it has a list with brackets', '1) {listing:1}\n2) {listing:2}'],
    ['a stop stands in a quotation', 'It says "in stock." The ZX100 is new. All are there.'],
    ['a stop stands in emphasis', '**It is new.** The ZX100 is there. Fine.'],
    ['a stop stands in a bracket', 'It is new (as read.) The ZX100 is there. Fine.'],
    ['a stop may be a short form\u2019s', 'It is by Acme Inc. Toronto. The ZX100 is new. Fine.'],
    ['a piece begins with a small letter', 'Well... it is new. The ZX100 is there. Fine.'],
    ['a line is broken in a sentence', 'It is new and\nin stock. The ZX100 is there. Fine.'],
  ])('is not told where %s', (_, text) => {
    expect(place(text)).toBeNull();
  });

  it('is told where a short form ends the reply, and beside a dash or a hyphen that makes no list', () => {
    expect(place('The ZX100 is new. It is by Acme Inc.')).toBe(
      'The fault is in the first sentence.',
    );
    expect(place('The ZX100 - new - is there. Fine.')).toBe('The fault is in the first sentence.');
    expect(place('-{price:1} is it. Fine.')).toBe('The fault is in the first sentence.');
  });

  // The stated gap: code cannot tell such a line's end from a sentence's.
  it('counts a line broken before a capital letter as two', () => {
    expect(place('It is sold by\nNorth Audio. The ZX100 is there. Fine.')).toBe(
      'The fault is in the third sentence.',
    );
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
