// P2-8d-f19: the number of searches that the assistant says it made goes out of the last writing, and
// nothing else does. The sentences were written for this rule by its builder.
import { schema } from '@agentic-dasher/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type KnownIds, replyFault, replyFaults } from '../../src/chat/reply.ts';
import { withoutSearchTotal, withoutTotal } from '../../src/chat/search-total.ts';
import { SENTENCES } from '../../src/chat/sentences.ts';
import { lastWriting } from '../../src/chat/slots.ts';
import { urlOf } from './harness.ts';
import corpus from './reply-corpus.json' with { type: 'json' };
import { asks, fails, lastReply, says, Talk, wordsOf } from './run-harness.ts';
import cases from './search-total-cases.json' with { type: 'json' };

const upTo = (n: number) => new Set(Array.from({ length: n }, (_, i) => i + 1));
const ANY: KnownIds = {
  ...{ listing: upTo(99), search: upTo(99), watch: upTo(99), proposal: upTo(99) },
  ...{ asked: upTo(99), counted: upTo(99) },
};
const judge = (text: string) => lastWriting(text, ANY, () => true);
const last = withoutTotal(judge);
const removed = cases.removed as [string, string][];

describe('the total of searches in a text', () => {
  it('has at least 150 sentences, 90 of them to be left alone', () => {
    expect(cases.left.length).toBeGreaterThanOrEqual(90);
    expect(removed.length + cases.left.length + cases.mixed.length).toBeGreaterThanOrEqual(150);
  });

  it.each(removed)('goes: %s', (said, shown) => {
    expect(replyFault(said, ANY)).not.toBeNull();
    expect(withoutSearchTotal(said)).toBe(shown);
    expect(last(said)).toEqual({ reply: shown, fault: null, searchTotal: true });
  });

  it.each(cases.left)('stays: %s', (said) => {
    expect(withoutSearchTotal(said)).toBeNull();
    expect(last(said)).toEqual(judge(said));
  });

  it.each(cases.mixed)('is refused as today beside another number: %s', (said) => {
    expect(judge(said).fault).not.toBeNull();
    expect(last(said)).toEqual(judge(said));
  });

  it('goes for every number the check knows as a word from two to ninety, and no other', () => {
    const words = replyFaults(
      'zero two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty ninety hundred thousand million billion dozen half double twice thrice',
      ANY,
    ).numberWords;
    const gone = words.filter((w) => withoutSearchTotal(`I ran ${w} searches.`) !== null);
    expect(gone).toEqual(words.slice(1, words.indexOf('ninety') + 1));
    expect(gone).toHaveLength(26);
    const digits = Array.from({ length: 130 }, (_, n) => n);
    const cut = digits.filter((n) => withoutSearchTotal(`I ran ${n} searches.`) !== null);
    expect(cut).toEqual(digits.slice(2, 100));
  });

  it('only ever takes characters out, but for one capital', () => {
    for (const [said, shown] of removed) {
      let at = 0;
      for (const c of said.toLowerCase()) if (c === shown.toLowerCase()[at]) at += 1;
      expect(at, said).toBe(shown.length);
    }
  });

  it('is not looked for in a text that passes, nor beside the repair’s own marks', () => {
    // A text that passes as it was written is the reply to the letter.
    for (const said of ['I ran one search.', 'I ran searches.', 'Fine.']) {
      expect(last(said)).toEqual({ reply: said, fault: null });
    }
    const marked = 'I ran two searches: {asked:1} for <data name="query">"a lamp"</data>.';
    expect(last(marked)).toEqual(judge(marked));
  });

  it('lets no text of the check’s corpus through', () => {
    const texts = [
      ...Object.values(corpus.adversarial).flat(),
      ...corpus.own.flatMap(({ fault, texts }) => (fault === null ? [] : texts)),
    ];
    const through = texts.filter((t) => judge(t).fault !== null && last(t).fault === null);
    expect(through).toEqual([]);
  });

  it('takes no longer on a long text', () => {
    const long = `${'I ran two searches, one for '.repeat(400)} ${'“ ( ** " '.repeat(500)}`;
    const from = performance.now();
    withoutSearchTotal(long);
    expect(performance.now() - from).toBeLessThan(500);
  });
});

describe('in a conversation', () => {
  let t: Talk;
  let id: number;
  beforeEach(async () => {
    t = new Talk();
    id = await t.open();
    t.script('lamp', { [urlOf('shop')]: { read: { title: 'lamp' } } });
    await t.ask(id, 'a lamp?', asks([['search_products', { query: 'lamp' }]]), says('Found.'));
  });
  afterEach(() => t.dispose());
  const SAID = 'I have run two searches in this chat: {asked:1}, and a desk.';
  const SHOWN = 'I have run searches in this chat: {asked:1}, and a desk.';
  const written = () =>
    t.db.orm
      .select()
      .from(schema.runStep)
      .all()
      .map((s) => JSON.stringify(s.payload))
      .join('\n');

  it('the rewrite is stored without it, the run keeps it as written, and says so', async () => {
    const view = await t.ask(id, 'what did you do?', says(SAID), says(SAID));
    expect(t.texts(id).at(-1)).toBe(SHOWN);
    expect(lastReply(view).ending).toBeNull();
    expect(t.runRows().at(-1)?.detail).toEqual({ reply_changed: 'search_total' });
    expect(written()).toContain(SAID);
    expect(written()).not.toContain(SHOWN);
  });

  it('the first writing is sent back all the same, and read this way only where no rewrite came', async () => {
    const mended = await t.ask(id, 'and?', says(SAID), says('For a lamp.'));
    expect(wordsOf(mended)).toBe('For a lamp.');
    expect(t.runRows().at(-1)?.detail ?? null).toBeNull();
    const none = await t.ask(id, 'and?', says(SAID), fails('bad_request'));
    expect(t.texts(id).at(-1)).toBe(SHOWN);
    expect(lastReply(none).ending).toBeNull();
    expect(t.runRows().at(-1)?.detail).toEqual({ reply_changed: 'search_total' });
  });

  it('a rewrite with another number is refused, and nothing says that it was changed', async () => {
    const view = await t.ask(id, 'and?', says(SAID), says(`${SAID} Two shops had it.`));
    expect(wordsOf(view)).toBe(SENTENCES.figures);
    expect(t.runRows().at(-1)?.detail).toEqual({ reply_left_out: 'number_word' });
  });
});
