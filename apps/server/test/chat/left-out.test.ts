// P2-8d-f28: the last writing goes without a sentence that is refused, where that sentence denies and
// limits nothing. The sentences are the builder's own.
import { schema } from '@agentic-dasher/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withoutRefused } from '../../src/chat/left-out.ts';
import { type KnownIds, replyFaults } from '../../src/chat/reply.ts';
import { lastWriting } from '../../src/chat/slots.ts';
import { urlOf } from './harness.ts';
import { asks, fails, lastReply, says, Talk, wordsOf } from './run-harness.ts';

const upTo = (n: number) => new Set(Array.from({ length: n }, (_, i) => i + 1));
const ANY: KnownIds = {
  ...{ listing: upTo(99), search: upTo(99), watch: upTo(99), proposal: upTo(99) },
  ...{ asked: upTo(99), counted: upTo(99) },
};

describe('the last writing without its refused sentences', () => {
  const judge = (text: string) => lastWriting(text, ANY, () => true);
  const last = (n: number, text: string) =>
    withoutRefused(judge, {
      judge,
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

  it.each([
    ...[
      'Neither of the two had it.',
      'None of the two shops had it.',
      'Nothing came from two shops.',
    ],
    ...['Both came from two shops, not the lamp itself.', 'Two shops had only a desk.'],
    ...[
      "The two shops didn't have it.",
      'The two shops didn’t have it.',
      'The two shops cannot send it.',
    ],
    ...['I found two without a price.', 'All but two had it.', 'NO shop of the two had it.'],
    ...['Both came from two unverified shops.', 'Two shops had a different one.'],
    ...['The two shops failed.', 'The V60 was n\u200Bot there.', 'The V60 was ｎｏｔ there.'],
  ])('is refused as it was where the sentence denies or limits something: %s', (sentence) => {
    const said = `I ran {asked:1} and {asked:2}. ${sentence} The match was decided by rules.`;
    expect(judge(said).fault).not.toBeNull();
    expect(last(2, said)).toEqual(judge(said));
  });

  it('is refused whole where one of two such sentences denies something', () => {
    const said = 'I ran {asked:1} and {asked:2}. Two shops had it. The last two did not.';
    expect(last(2, said)).toEqual(judge(said));
  });

  it('goes without a sentence whose words only begin or end as one that denies', () => {
    const said = 'I ran {asked:1} and {asked:2}. The two notes know another knot.';
    expect(last(2, said).refusedSentence).toBe(true);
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
