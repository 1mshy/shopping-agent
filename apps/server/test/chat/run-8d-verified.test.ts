// P2-8d-f4 through the routes, with a scripted model: a typed name and a count that code can verify
// stand in a reply, each held against the stored rows of this conversation; and a stored search result
// that cannot be read ends no later answer. The rule itself is tested in verified.test.ts.
import { schema } from '@agentic-dasher/db';
import type { ChatSegment, ConversationResponse } from '@agentic-dasher/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sendBackWords } from '../../src/chat/repair.ts';
import { SENTENCES } from '../../src/chat/sentences.ts';
import { A, urlOf } from './harness.ts';
import { asks, type Call, lastReply, says, Talk, wordsOf } from './run-harness.ts';

const LEFT = ' What was searched or proposed before that is kept with this message.';
const search = (query: string): Call => ['search_products', { query }];

let t: Talk;
let id: number;
beforeEach(async () => {
  t = new Talk();
  id = await t.open();
});
afterEach(() => t.dispose());

/** Scripts what a search of `query` finds, a page a shop, and asks for that search. */
function look(query: string, shops: readonly string[] = ['shop'], title = query) {
  t.script(query, Object.fromEntries(shops.map((s) => [urlOf(s), { read: { title } }] as const)));
  return asks([search(query)]);
}
const segments = (view: ConversationResponse): readonly ChatSegment[] => lastReply(view).segments;
const user = () => {
  const last = t.requests.at(-1)?.messages.at(-1);
  return last?.role === 'user' ? last.content.map((p) => ('text' in p ? p.text : '')).join() : null;
};
const detail = () => t.runRows().at(-1)?.detail ?? null;
/** Whether a reply is shown as written; one that is not is sent back, and is written so again. */
async function stands(text: string, conversation = id): Promise<boolean> {
  const view = await t.ask(conversation, 'and?', says(text), says(text));
  const unused = t.steps.splice(0).length;
  if (lastReply(view).ending === null) {
    expect(t.texts(conversation).at(-1)).toBe(text);
    expect(unused).toBe(1);
    return true;
  }
  expect(wordsOf(view)).toBe(SENTENCES.figures);
  expect(unused).toBe(0);
  return false;
}

describe('a name the person typed', () => {
  it('with a model number stands as it was typed, with no repair', async () => {
    const said = 'The ZX100 is there: {listing:1}.';
    const run = look('Acme ZX100', ['shop'], 'ACME zx100 (2026) - 20% OFF');
    const view = await t.ask(id, 'Find me an Acme ZX100.', run, says(said));
    expect(t.requests).toHaveLength(2);
    expect(segments(view)[0]).toEqual({ kind: 'text', text: 'The ZX100 is there: ' });
    expect(t.texts(id).at(-1)).toBe(said);
    expect([detail(), t.logs]).toEqual([null, []]);
    // Also in a later turn; and not with other digits, or beside a price.
    expect(await stands('It was the ZX100.')).toBe(true);
    for (const other of ['It was the ZX200.', 'It was the zx100.', 'The ZX100, {price:1}.']) {
      expect(await stands(other), other).toBe(false);
    }
  });

  it('with a bare number is shown by the placeholder of its search, as it was typed', async () => {
    const run = look('Acme Sound 7 Pro', ['shop'], 'ACME SOUND 7 PRO, 20% OFF');
    const said = says('The Acme Sound 7 Pro is there.');
    const view = await t.ask(id, 'Find me an Acme Sound 7 Pro.', run, said);
    expect(t.requests).toHaveLength(2);
    expect(t.texts(id).at(-1)).toBe('The {asked:1} is there.');
    expect(segments(view)).toEqual([
      { kind: 'text', text: 'The ' },
      { kind: 'asked', searchId: 1, name: 'Acme Sound 7 Pro' },
      { kind: 'text', text: ' is there.' },
    ]);
    for (const other of ['It has 7 offers.', 'It costs 7.', 'The Sound 7 is there.']) {
      expect(await stands(other), other).toBe(false);
    }
  });

  it('is none that only a title, a search or another conversation holds', async () => {
    const run = look('Acme ZX100', ['shop'], 'Acme ZX100 KX250');
    await t.ask(id, 'Find me an Acme ZX100.', run, says('Found.'));
    expect(await stands('The KX250 is there.')).toBe(false);
    // In the other the person typed no name, and the model searched for one.
    const other = await t.open();
    await t.ask(other, 'something like it', look('Acme ZX100'), says('Found.'));
    expect(await stands('The ZX100 is there.', other)).toBe(false);
    expect(await stands('The ZX100 is there.')).toBe(true);
    // Typed there too, it is that conversation's as well.
    await t.ask(other, 'the ZX100?', says('Yes.'));
    expect(await stands('The ZX100 is there.', other)).toBe(true);
  });

  it('is not what the reply is sent back for, where something else is wrong with it', async () => {
    const twice = says('Two shops have the ZX100.');
    const view = await t.ask(id, 'an Acme ZX100', look('Acme ZX100'), twice, says('Found.'));
    expect(user()).toBe(
      sendBackWords({ faults: ['number_word'], numberWords: ['two'], asked: [1] }),
    );
    expect(wordsOf(view)).toBe('Found.');
  });
});

describe('a count', () => {
  it('of the searches is that of the whole conversation, this run’s too', async () => {
    await t.ask(id, 'Aurora?', look('Acme Aurora'), says('Found.'));
    await t.ask(id, 'Borealis?', look('Acme Borealis'), says('Found.'));
    expect(await stands('I have run two searches.')).toBe(true);
    expect(await stands('I have run three searches.')).toBe(false);
    const said = says('I have run three searches.');
    const view = await t.ask(id, 'Corona?', look('Acme Corona'), said);
    expect(wordsOf(view)).toBe('I have run three searches.');
    expect(await stands('I have run two searches.')).toBe(false);
    expect(await stands('I searched for three things.')).toBe(true);
    // A search made in another conversation is not one of these.
    const other = await t.open();
    await t.ask(other, 'Aurora?', look('Acme Aurora'), says('Found.'));
    expect(await stands('I have run three searches.')).toBe(true);
    expect(await stands('I have run three searches.', other)).toBe(false);
    // The same looked for again: four searches, for three things.
    await t.ask(id, 'Aurora?', look('Acme Aurora'), says('Found.'));
    expect(await stands('I have run four searches.')).toBe(true);
    expect(await stands('I searched for four things.')).toBe(false);
  });

  it('of the shops is that of every search, and none where they differ', async () => {
    const said = 'It came from two shops.';
    await t.ask(id, 'Aurora?', look('Acme Aurora', ['shop', 'mart']), says('Found.'));
    expect(await stands(said)).toBe(true);
    expect(await stands('It came from three shops.')).toBe(false);
    await t.ask(id, 'Borealis?', look('Acme Borealis', ['mart', 'shop']), says('Found.'));
    expect(await stands(said)).toBe(true);
    // As many, and others: all three searches together have three shops.
    await t.ask(id, 'Corona?', look('Acme Corona', ['shop', 'depot']), says('Found.'));
    expect(await stands(said)).toBe(false);
  });

  it('is none of the shops where a search read more of them than it lists, or stored no result', async () => {
    const said = 'It came from two shops.';
    await t.ask(id, 'Aurora?', look('Acme Aurora', ['shop', 'mart']), says('Found.'));
    const run = schema.searchRun;
    const row = t.searchRows()[0];
    const change = (values: Partial<typeof run.$inferInsert>) =>
      t.db.orm.update(run).set(values).where(eq(run.id, 1)).run();
    expect(await stands(said)).toBe(true);
    const coverage = structuredClone(row?.coverage) as { sources: object[] };
    coverage.sources.push({ ...coverage.sources.at(-1), kind: 'store', completed: true });
    change({ coverage: coverage as never });
    expect(await stands(said)).toBe(false);
    change({ coverage: row?.coverage });
    // One read as many, and lists only one of them.
    await t.ask(id, 'Borealis?', look('Acme Borealis', ['shop', 'mart']), says('Found.'));
    expect(await stands(said)).toBe(true);
    const result = structuredClone(row?.result) as unknown as {
      result: { groups: { exact: { host: string }[] } };
    };
    const { groups } = result.result;
    groups.exact = groups.exact.filter((r) => r.host !== 'mart.example.ca');
    expect(groups.exact).toHaveLength(1);
    change({ result: result as never });
    expect(await stands(said)).toBe(false);
    change({ result: null });
    expect(await stands(said)).toBe(false);
  });

  it('is none where a message has no answer, or one that lost what its run had started', async () => {
    await t.ask(id, 'an Acme ZX100?', look('Acme ZX100'), says('Found.'));
    await t.ask(id, 'Borealis?', look('Acme Borealis'), says('Found.'));
    expect(await stands('I ran two searches.')).toBe(true);
    // A process that died left the first without an answer; the second was stored without its searches.
    const left = await t.open();
    await t.ask(left, 'Aurora?', look('Acme Aurora'), says('Found.'));
    await t.ask(left, 'Corona?', look('Acme Corona'), says('Found.'));
    expect(await stands('I ran two searches.', left)).toBe(true);
    t.store.appendUser(A, left, 'hi');
    expect(await stands('I ran two searches.', left)).toBe(false);
    t.store.appendUser(A, id, 'hi');
    const refs = { searchRunIds: [], proposalIds: [] };
    t.store.appendAssistant(A, id, { text: 'Sorry.', runId: null, refs, ending: 'crashed' });
    for (const text of [
      'I ran two searches.',
      'I ran three searches.',
      'It came from two shops.',
    ]) {
      expect(await stands(text), text).toBe(false);
    }
    // What was typed is stored all the same.
    expect(await stands('It was the ZX100.')).toBe(true);
  });
});

describe('a stored search result that this version cannot read', () => {
  it.each([{ kind: 'ranked' }, { kind: 'ranked', result: null }])(
    'ends no answer that meets the search: %j',
    async (result) => {
      await t.ask(id, 'Aurora?', look('Acme Aurora'), says('Found.'));
      // Named in a conversation where no record says at which shop its first offer is.
      const other = await t.open();
      t.answered(other, 'It was {headline:1}.');
      const run = schema.searchRun;
      t.db.orm
        .update(run)
        .set({ result: result as never })
        .where(eq(run.id, 1))
        .run();
      const view = await t.ask(other, 'and?', says('Ok.'));
      expect(wordsOf(view)).toBe('Ok.');
      expect(t.runRows().at(-1)).toMatchObject({ status: 'completed' });
      expect(t.logs.filter((l) => l.level === 'error')).toEqual([]);
    },
  );
});

it('the fixed sentence for a refused reply is still what the person reads', async () => {
  const wrong = says('I ran nine searches for the ZX100.');
  const view = await t.ask(id, 'an Acme ZX100', look('Acme ZX100'), wrong, wrong);
  expect(wordsOf(view)).toBe(SENTENCES.figures + LEFT);
  expect(detail()).toEqual({ reply_left_out: 'number_word' });
});
