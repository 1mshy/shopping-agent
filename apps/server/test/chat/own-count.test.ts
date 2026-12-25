// P2-8d-f28: a count of the chat's own searches stands where code knows it to be so, and nowhere else;
// and the last writing goes without a sentence that is refused. The sentences are the builder's own,
// but for those of PR 148's second review (`REVIEW`).
import { schema } from '@agentic-dasher/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withoutRefused } from '../../src/chat/left-out.ts';
import { withCountRead } from '../../src/chat/own-count.ts';
import { type KnownIds, replyFault, replyFaults } from '../../src/chat/reply.ts';
import { SENTENCES } from '../../src/chat/sentences.ts';
import { lastWriting } from '../../src/chat/slots.ts';
import { urlOf } from './harness.ts';
import corpus from './reply-corpus.json' with { type: 'json' };
import { asks, fails, lastReply, says, Talk, wordsOf } from './run-harness.ts';

const upTo = (n: number) => new Set(Array.from({ length: n }, (_, i) => i + 1));
const ANY: KnownIds = {
  ...{ listing: upTo(99), search: upTo(99), watch: upTo(99), proposal: upTo(99) },
  ...{ asked: upTo(99), counted: upTo(99) },
};
/** The fault of a text in a chat that has started this many searches, 1 to n. */
const faultIn = (n: number, text: string) => replyFault(withCountRead(text, upTo(n)), ANY);

describe('a count of the chat’s own searches', () => {
  it.each([
    'I ran two searches.',
    'I have run two searches so far. Neither found it.',
    'So far I have run two searches in this chat!',
    "In this chat so far, I've already made two separate searches.",
    'I ran two searches: {asked:1} and {asked:2}.',
    'I’ve now completed two product searches, first for {asked:1}, then for {asked:2}. Fine.',
    'So far I have run two searches: one for {asked:2}, and one for {asked:1}.',
    '  I have done two searches, {asked:1} first, then {asked:2}.',
  ])('stands where it is so: %s', (text) => {
    expect(replyFault(text, ANY)).toBe('number_word');
    expect(faultIn(2, text)).toBeNull();
    for (const n of [0, 1, 3, 4, 12]) expect(faultIn(n, text), String(n)).toBe('number_word');
  });

  it('stands from two to ten', () => {
    const words = ['two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
    for (const [i, word] of words.entries()) {
      for (let n = 0; n < 14; n += 1) {
        const fault = n === i + 2 ? null : 'number_word';
        expect(faultIn(n, `I ran ${word} searches.`), `${word} of ${n}`).toBe(fault);
      }
    }
    expect(faultIn(11, 'I ran eleven searches.')).toBe('number_word');
    expect(faultIn(2, 'I ran 2 searches.')).toBe('number');
  });

  it.each([
    // Another quantity, or a part.
    ...['I ran two more searches.', 'I ran only two searches.', 'I ran two searches a day.'],
    ...[
      'I ran two searches for the kettle.',
      'I ran two searches just now.',
      'You ran two searches.',
    ],
    ...['I ran two searches here today.', 'I found two searches.', 'I ran two watches.'],
    ...[
      'I have not run two searches.',
      'I ran twenty-two searches.',
      'I ran two hundred searches.',
    ],
    ...['Two searches ran.', 'My two searches found it.', 'I ran two searches and both failed.'],
    // A list that is not all of them, or holds one that is not the chat's.
    ...['I ran two searches: {asked:1}.', 'I ran two searches: {asked:1} and {asked:9}.'],
    ...[
      'I ran two searches: {asked:1}, {asked:2} and {asked:9}.',
      'I ran two searches, {asked:1}.',
    ],
    ...[
      'I ran two searches: {asked:1} and {asked:1}.',
      'I ran two searches: {asked:1} and a lamp.',
    ],
    ...[
      'I ran two searches: {store:1} and {store:2}.',
      'I ran two searches: {shops:1}, {shops:2}.',
    ],
    // Words beside the list.
    ...['I ran two searches, not counting {asked:1} and {asked:2}.'],
    ...['I ran two searches: {asked:1} and {asked:2}, each.'],
    ...[
      'I ran two searches: {asked:1}, and after {asked:2}.',
      'I ran two searches, both for lamps.',
    ],
    // A line's end, or no end.
    ...[
      'I ran two searches',
      'I ran two searches\nper shop.',
      'I ran two searches:\n{asked:1}, {asked:2}.',
    ],
  ])('does not stand: %s', (text) => {
    expect(faultIn(2, text)).toBe('number_word');
  });

  const REVIEW = [
    ...['For the kettle by Acme Inc. I ran two searches.', 'For {asked:1}... I ran two searches.'],
    ...['For {asked:1}:\nI ran two searches.', 'And {asked:1}? I ran two searches.'],
    ...[
      'Today etc. I ran two searches.',
      'Today\nI ran two searches.',
      'I ran two searches; daily.',
    ],
    ...[
      'New\nI ran two searches.\nUsed\nI ran two searches.',
      'I ran two searches: for {asked:1} alone.',
    ],
    ...['I ran two searches: all for the kettle.', 'I ran two searches: a day, that is.'],
    ...['I ran two searches.per shop', 'I ran two searches,  each.', 'I ran two searches./shop'],
  ];
  it.each(REVIEW)('does not stand in what a review broke another rule with: %s', (text) => {
    expect(faultIn(2, text)).toBe('number_word');
  });

  it('takes no other fault of the reply away', () => {
    expect(faultIn(2, 'I ran two searches. Two shops had it.')).toBe('number_word');
    expect(faultIn(2, 'I ran two searches. I ran two searches.')).toBe('number_word');
    expect(faultIn(2, 'I ran two searches. It costs 499.')).toBe('number');
    const known = { ...ANY, asked: new Set([1]) };
    const text = 'I ran two searches: {asked:1} and {asked:2}.';
    expect(replyFault(withCountRead(text, upTo(2)), known)).toBe('unknown_id');
  });

  it('is read as a word of the same length, and nothing else is changed', () => {
    const text = 'I ran three searches. Three shops.';
    const read = withCountRead(text, upTo(3));
    expect(read).toHaveLength(text.length);
    expect(read.replace(/x{5}/, 'three')).toBe(text);
    expect(withCountRead(text, upTo(2))).toBe(text);
  });

  it('lets no text of the check’s corpus through, however many searches there were', () => {
    const texts = [
      ...Object.values(corpus.adversarial).flat(),
      ...corpus.own.flatMap(({ fault, texts }) => (fault === null ? [] : texts)),
    ];
    for (let n = 0; n <= 12; n += 1) {
      const through = texts.filter((t) => replyFault(t, ANY) !== null && faultIn(n, t) === null);
      expect(through).toEqual([]);
    }
  });

  it('is the count the last writing is judged by, also where a search has no name to show', () => {
    const known = { ...ANY, asked: new Set([1]), search: upTo(2) };
    const read = (text: string) => withCountRead(text, upTo(2));
    const text = 'I ran two searches: {asked:1} and {asked:2}.';
    expect(lastWriting(text, known, () => true, read)).toEqual({
      reply: "I ran two searches: {asked:1} and something whose name can't be shown here.",
      fault: null,
    });
    expect(lastWriting(text, known, () => true).fault).toBe('number_word');
  });
});

describe('the last writing without its refused sentences', () => {
  const judge = (text: string) => lastWriting(text, ANY, () => true);
  const last = (n: number, text: string) =>
    withoutRefused(judge, {
      judge,
      read: (as) => as,
      started: upTo(n),
      faultsOf: (sentence) => replyFaults(sentence, ANY).faults,
    })(text);

  it.each([
    [
      'So far I ran {asked:1} and {asked:2}. The last two were alike. Neither found it.',
      'So far I ran {asked:1} and {asked:2}. Neither found it.',
    ],
    ['Two shops had it. I ran {asked:1} and {asked:2}.', 'I ran {asked:1} and {asked:2}.'],
    ['I ran {asked:1} and {asked:2}. Both came from two shops.', 'I ran {asked:1} and {asked:2}.'],
    [
      'I ran {asked:1}.\n\nThe V60 is {asked:2}. I ran {asked:2} too.\n\nTell me more.',
      'I ran {asked:1}.\n\nI ran {asked:2} too.\n\nTell me more.',
    ],
  ])('stands: %s', (said, shown) => {
    expect(judge(said).fault).not.toBeNull();
    expect(last(2, said)).toEqual({ reply: shown, fault: null, refusedSentence: true });
  });

  it.each([
    ['one search', 1, 'I ran {asked:1}. Two shops had it.'],
    [
      'a search is not named in what is left',
      3,
      'I ran {asked:1} and {asked:2}. Two shops had it.',
    ],
    [
      'its placeholder stands nowhere else',
      2,
      'I ran {asked:1}. The two were {asked:1} and {asked:2}.',
    ],
    [
      'it names a price',
      2,
      'I ran {asked:1} and {asked:2}. Two shops ask {price:1}. It is {price:1}.',
    ],
    ['it holds an amount', 2, 'I ran {asked:1} and {asked:2}. It costs $499.'],
    [
      'another sentence has another fault',
      2,
      'I ran {asked:1} and {asked:2}. Two shops. It is {x}.',
    ],
    ['nothing is left', 2, 'I ran two: {asked:1} and {asked:2}.'],
    [
      'a stop may be no end',
      2,
      'I ran {asked:1} and {asked:2}. Both are by Acme Inc. and two others.',
    ],
    ['a line has no end', 2, 'I ran {asked:1} and {asked:2}.\n- two shops\n- Fine.'],
    [
      'the repair’s marks are left',
      2,
      'I ran {asked:1} and {asked:2}. The <data>lamp</data> is it. Two shops.',
    ],
  ])('is refused as it was where %s', (_, n, said) => {
    expect(judge(said).fault).not.toBeNull();
    expect(last(n, said)).toEqual(judge(said));
  });

  it('does not touch a text that passes', () => {
    const said = 'I ran {asked:1} and {asked:2}. Neither found it.';
    expect(last(2, said)).toEqual({ reply: said, fault: null });
  });
});

describe('in a conversation', () => {
  let t: Talk;
  let id: number;
  const FOUND = asks([['search_products', { query: 'lamp' }]]);
  beforeEach(async () => {
    t = new Talk();
    id = await t.open();
    for (const q of ['lamp', 'desk']) t.script(q, { [urlOf('shop')]: { read: { title: q } } });
    await t.ask(id, 'a lamp?', FOUND, says('Found.'));
  });
  afterEach(() => t.dispose());
  const detail = () => t.runRows().at(-1)?.detail ?? null;

  it('counts the searches of this answer too, and stores the reply as it was written', async () => {
    const said = 'I have run two searches: {asked:1} and {asked:2}.';
    const calls = t.requests.length;
    const view = await t.ask(
      id,
      'a desk?',
      asks([['search_products', { query: 'desk' }]]),
      says(said),
    );
    expect(t.texts(id).at(-1)).toBe(said);
    expect(lastReply(view).ending).toBeNull();
    expect(detail()).toBeNull();
    // Nothing was sent back.
    expect(t.requests.length - calls).toBe(2);
    // And in a later answer, which starts none.
    await t.ask(id, 'how many?', says('I ran two searches.'));
    expect(t.texts(id).at(-1)).toBe('I ran two searches.');
  });

  it('counts no search of another conversation', async () => {
    const other = await t.open();
    await t.ask(other, 'a desk?', asks([['search_products', { query: 'desk' }]]), says('Found.'));
    const view = await t.ask(other, 'and?', says('I ran two searches; no more.'), says('Two.'));
    expect(wordsOf(view)).toBe(SENTENCES.figures);
    const none = await t.ask(other, 'and?', says('I ran two searches.'), says('Fine.'));
    expect(wordsOf(none)).toBe('Fine.');
  });

  it('a reply sent back for another fault is not told of a count that stands', async () => {
    await t.ask(id, 'a desk?', asks([['search_products', { query: 'desk' }]]), says('Found.'));
    await t.ask(id, 'and?', says('I ran two searches. It costs 499.'), says('Fine.'));
    const told = JSON.stringify(t.requests.at(-1)?.messages.at(-1));
    expect(told).toContain('It holds a digit outside a placeholder');
    expect(told).not.toContain('written as a word');
    expect(told).toContain('The fault is in the last sentence.');
  });

  it('the model is told that it chose a name with no number in it too', async () => {
    t.script('Acme desk', { [urlOf('shop')]: { read: { title: 'Acme desk' } } });
    await t.ask(id, 'a desk?', asks([['search_products', { query: 'Acme desk' }]]), says('Found.'));
    await t.ask(id, 'and?', says('It costs 499.'), says('Fine.'));
    const sent = t.requests.at(-1)?.messages ?? [];
    expect(JSON.stringify(sent.slice(0, -1))).toContain(
      '{asked:2} is its only name; you chose it, not the person',
    );
    expect(JSON.stringify(sent.at(-1))).toContain(
      'You chose the words of {asked:2}, not the person: call it',
    );
  });

  it('the rewrite is shown without the sentence that is refused, and the run says so', async () => {
    await t.ask(id, 'a desk?', asks([['search_products', { query: 'desk' }]]), says('Found.'));
    const said = 'I searched for {asked:1} and {asked:2}. Both came from two shops.';
    const view = await t.ask(id, 'and?', says(said), says(said));
    expect(t.texts(id).at(-1)).toBe('I searched for {asked:1} and {asked:2}.');
    expect(lastReply(view).ending).toBeNull();
    expect(detail()).toEqual({ reply_changed: 'refused_sentence' });
    const steps = t.db.orm.select().from(schema.runStep).all();
    expect(JSON.stringify(steps.at(-1)?.payload)).toContain('two shops');
    // Only the last writing: a first one is sent back whole.
    const mended = await t.ask(id, 'and?', says(said), says('Fine.'));
    expect(wordsOf(mended)).toBe('Fine.');
    expect(detail()).toBeNull();
    await t.ask(id, 'and?', says(said), fails('bad_request'));
    expect(detail()).toEqual({ reply_changed: 'refused_sentence' });
  });
});
