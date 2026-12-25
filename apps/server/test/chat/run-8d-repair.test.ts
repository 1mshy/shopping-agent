// P2-8d: a reply the check refuses is written once more, told by a fixed sentence which rule it
// broke; and what a person reads of the placeholders for a search's name and its counts. Through the
// routes, with a scripted model.
import { schema } from '@agentic-dasher/db';
import type { ChatSegment, ConversationResponse } from '@agentic-dasher/shared';
import { asc } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Nameable, sendBackWords } from '../../src/chat/repair.ts';
import type { KnownIds, ReplyFault } from '../../src/chat/reply.ts';
import { SENTENCES } from '../../src/chat/sentences.ts';
import { UNNAMED } from '../../src/chat/slots.ts';
import { SEC } from '../search/harness.ts';
import { A, urlOf } from './harness.ts';
import { asks, type Call, lastReply, says, Talk, wordsOf } from './run-harness.ts';

const none = new Set<number>();
const known: KnownIds = {
  ...{ listing: none, search: none, watch: none, proposal: none, asked: none, counted: none },
};
/** The words for one fault of this reply, which is one sentence and holds no number word. */
const sentFor = (fault: ReplyFault, text: string, ...asked: Nameable[]) =>
  sendBackWords({ faults: [fault], numberWords: [], text, known, asked, unnamed: [] });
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
function look(query: string, shops: readonly string[] = ['shop']) {
  const pages = shops.map((s) => [urlOf(s), { read: { title: query } }] as const);
  t.script(query, Object.fromEntries(pages));
  return asks([search(query)]);
}
const segments = (view: ConversationResponse): readonly ChatSegment[] => lastReply(view).segments;
const user = (request: number) => {
  const last = t.requests[request]?.messages.at(-1);
  return last?.role === 'user' ? last.content.map((p) => ('text' in p ? p.text : '')).join() : null;
};
const detail = () => t.runRows().at(-1)?.detail ?? null;
/** What the model said at each model call of the last run, as its record has it. */
const writings = () => {
  const runId = t.runRows().at(-1)?.id;
  const step = schema.runStep;
  return t.db.orm
    .select()
    .from(step)
    .orderBy(asc(step.index))
    .all()
    .filter((s) => s.runId === runId && s.operationName === 'chat')
    .map((s) => {
      const { attempts } = s.payload as { attempts: { reply: { content: object[] } | null }[] };
      return attempts
        .at(-1)
        ?.reply?.content.map((p) => ('text' in p ? p.text : ''))
        .join('');
    });
};

describe('the name of what was asked for', () => {
  it('`{asked:1}` reads as the person typed it', async () => {
    const view = await t.ask(
      ...([id, 'Find me an Acme ZX100.'] as const),
      ...[look('Acme ZX100'), says('I looked for {asked:1}.')],
    );
    expect(t.results(1)[0].asked_for).toContain('{asked:1}');
    expect(segments(view)).toEqual([
      { kind: 'text', text: 'I looked for ' },
      { kind: 'asked', searchId: 1, name: 'Acme ZX100' },
      { kind: 'text', text: '.' },
    ]);
    expect(t.requests).toHaveLength(2);
  });

  it('written by hand it is refused, sent back once and mended', async () => {
    const view = await t.ask(
      ...([id, 'Find me an Acme ZX100.'] as const),
      ...[look('Acme ZX100'), says('The ZX100 is there.'), says('The {asked:1} is there.')],
    );
    expect(wordsOf(view)).toBe('The <asked> is there.');
    expect(lastReply(view)).toMatchObject({ ending: null, refs: { searchRunIds: [1] } });
    expect(t.requests).toHaveLength(3);
    // No tool, what it wrote, and the words of the rule, with the search it can name and its query.
    expect(t.requests[2]?.tools).toEqual([]);
    expect(t.requests[2]?.messages.at(-2)).toMatchObject({
      ...{ role: 'assistant', content: [{ type: 'text', text: 'The ZX100 is there.' }] },
    });
    const asked = { id: 1, query: 'Acme ZX100' };
    expect(user(2)).toBe(sentFor('number', 'The ZX100 is there.', asked));
    expect(user(2)).toContain('{asked:1} for <data name="query">"Acme ZX100"</data>');
    // Both writings are in the run's record; what is stored is the second, and nothing was left out.
    expect(writings()).toEqual(['', 'The ZX100 is there.', 'The {asked:1} is there.']);
    expect(t.texts(id).at(-1)).toBe('The {asked:1} is there.');
    expect([detail(), t.logs]).toEqual([null, []]);
    expect(t.runRows().at(-1)).toMatchObject({ status: 'completed', turns: 3 });
  });

  it('written by hand twice it ends in the fixed sentence, and is never sent back again', async () => {
    const view = await t.ask(
      ...([id, 'Find me an Acme ZX100.'] as const),
      ...[look('Acme ZX100'), says('The ZX100.'), says('It costs nine.'), says('never sent')],
    );
    expect(wordsOf(view)).toBe(SENTENCES.figures + LEFT);
    expect(t.requests).toHaveLength(3);
    // The rule on record is the one that refused the second writing.
    expect(detail()).toEqual({ reply_left_out: 'number_word' });
    expect(writings()).toEqual(['', 'The ZX100.', 'It costs nine.']);
    expect(JSON.stringify(lastReply(view))).not.toMatch(/ZX100|nine/);
  });

  // The owner's yes of 2026-12-25 to the name, on the condition that the app says whose words they are.
  it('is offered with a digit nobody typed, and says wherever it is read that the chat chose it', async () => {
    const view = await t.ask(
      ...([id, 'Find me an Acme ZX100.'] as const),
      ...[look('Acme ZX200'), says('I looked for {asked:1}.')],
    );
    expect(t.results(1)[0].asked_for).toBe(
      '{asked:1} is the only way to name what this search looked for; you chose the words, the app says so',
    );
    expect(t.requests).toHaveLength(2);
    const labelled = { kind: 'chosen', searchId: 1, name: 'Acme ZX200' };
    expect(segments(view)[1]).toEqual(labelled);
    // What is stored is the placeholder alone, so no reading of it can miss who chose the words.
    expect(t.texts(id).at(-1)).toBe('I looked for {asked:1}.');
    // Typed only after the search, it is still the chat's: in the new reply and in the old one.
    const typed = await t.ask(id, 'did you look for a ZX200?', says('Yes: {asked:1}.'));
    expect(segments(typed)[1]).toEqual(labelled);
    const again = (await t.read(id)).messages.filter((m) => m.author === 'assistant');
    expect(again.map((m) => m.segments[1])).toEqual([labelled, labelled]);
    // A search made once it was typed is the person's, and the first one's words stay the chat's.
    const own = await t.ask(id, 'look again', look('Acme ZX200'), says('{asked:2} as {asked:1}.'));
    expect(segments(own).filter((s) => s.kind !== 'text')).toEqual([
      { ...labelled, kind: 'asked', searchId: 2 },
      labelled,
    ]);
  });

  it('is not said to be the person\u2019s where the search was started by no answer that is kept', async () => {
    await t.ask(id, 'an Acme ZX100?', look('Acme ZX100'), says('Found {asked:1}.'));
    const messages = t.store.messages.bind(t.store);
    t.store.messages = (...of) =>
      messages(...of)?.map((m) =>
        m.author === 'assistant' ? { ...m, refs: { ...m.refs, searchRunIds: [] } } : m,
      ) as ReturnType<typeof messages>;
    // When it was started is not known then, so neither is that the words came first.
    const name = { kind: 'chosen', searchId: 1, name: 'Acme ZX100' };
    expect(segments(await t.read(id))[1]).toEqual(name);
  });

  it('is not offered, and never shown, when the search has a sign of money', async () => {
    const view = await t.ask(
      ...([id, 'Find me an Acme ZX100.'] as const),
      ...[look('Acme ZX100 $200'), says('I looked for {asked:1}.'), says('I found {listing:1}.')],
    );
    expect(t.results(1)[0].asked_for).toBe(
      'no placeholder for this search: say "my search", or what kind of product it was for, with no number',
    );
    const text = 'I looked for {asked:1}.';
    expect(user(2)).toBe(
      sendBackWords({
        ...{ faults: ['unknown_id'], numberWords: [], text, known, asked: [], unnamed: [1] },
      }),
    );
    expect(user(2)).not.toContain('200');
    expect(wordsOf(view)).toBe('I found <listing>.');
    // Written the same way again, the person reads fixed words in its place (P2-8d-f2).
    const again = [says('It was {asked:1}.'), says('It was {asked:1}.')];
    const refused = await t.ask(id, 'what was it?', ...again);
    expect(wordsOf(refused)).toBe(`It was ${UNNAMED}.`);
    expect(JSON.stringify(segments(refused))).not.toContain('200');
    // Nor once the person has typed it.
    const typed = [says('Yes: {asked:1}.'), says('Yes: {asked:1}.')];
    expect(wordsOf(await t.ask(id, 'for an Acme ZX100 $200?', ...typed))).toBe(`Yes: ${UNNAMED}.`);
  });

  it.each([
    ['an Acme kettle under 900', 'Acme kettle 900 万'],
    ['an Acme kettle under 900', 'Acme kettle CAD 900'],
    ['an Acme kettle under 900', 'Acme kettle - 900'],
    ['an Acme kettle', 'Acme kettle 900 CAD'],
  ])(
    'is not a number that the model changed by a word beside it: typed "%s", searched "%s"',
    async (typed, query) => {
      const said = 'I looked for {asked:1}.';
      const view = await t.ask(id, typed, look(query), says(said), says(said));
      expect(t.searchRows()[0]?.input).toBe(query);
      expect(wordsOf(view)).toBe(`I looked for ${UNNAMED}.`);
    },
  );

  it.each([
    ['an Acme kettle under 900', 'Acme kettle -900'],
    ['an Acme kettle under 900', 'Acme kettle .900'],
    ['an Acme kettle under 900', 'Acme kettle ≤900'],
    ['a new final fantasy game', 'Final Fantasy Ⅶ'],
    ['an Acme kettle', 'Acme kettle ni\u0301ne'],
  ])(
    'is the chat\u2019s with a number the model changed: typed "%s", searched "%s"',
    async (typed, query) => {
      const view = await t.ask(id, typed, look(query), says('I looked for {asked:1}.'));
      expect(t.searchRows()[0]?.input).toBe(query);
      expect(segments(view)[1]).toEqual({ kind: 'chosen', searchId: 1, name: query });
    },
  );

  it.each([
    ['a gift for someone who loves coffee?', 'burr grinder'],
    ['something like that but cheaper', 'Acme Aurora kettle'],
    ['best price for an iphone 15 pro?', 'Apple iPhone 15 Pro'],
    ['noise cancelling headphones?', 'noise-cancelling headphones'],
  ])('is what was searched, whoever chose it: typed "%s", searched "%s"', async (typed, query) => {
    const view = await t.ask(id, typed, look(query), says('I looked for {asked:1}.'));
    expect(t.results(1)[0].asked_for).toContain('{asked:1}');
    expect(segments(view)[1]).toEqual({ kind: 'asked', searchId: 1, name: query });
  });

  it('two searches of one gift, neither named by the person, have each its own', async () => {
    await t.ask(id, 'a gift for a coffee lover?', look('burr grinder'), says('For {asked:1}.'));
    const view = await t.ask(id, 'or else?', look('milk frother'), says('{asked:1} or {asked:2}.'));
    expect(segments(view).flatMap((s) => (s.kind === 'asked' ? [s.name] : []))).toEqual([
      ...['burr grinder', 'milk frother'],
    ]);
  });
});

describe('the counts of a search', () => {
  it('are what its result says, and only of a search of this conversation', async () => {
    const shops = ['shop', 'mart', 'depot'];
    const text = '{shops:1}, {qualified:1} and {found:1}';
    const view = await t.ask(id, 'Aurora?', look('Acme Aurora', shops), says(text));
    const [result] = t.results(1);
    expect(segments(view).filter((s) => s.kind === 'count')).toEqual([
      { kind: 'count', of: 'shops', searchId: 1, count: result.coverage.stores.completed },
      { kind: 'count', of: 'qualified', searchId: 1, count: result.headline.qualified_stores },
      { kind: 'count', of: 'found', searchId: 1, count: result.exact.rows.length },
    ]);
    expect(result).toMatchObject({ coverage: { stores: { completed: 3 } } });

    // `get_listing` names the search that found a listing, which another conversation started: its
    // offer may be named here as on main, but not its query or its counts.
    const other = await t.open();
    const see = asks([['get_listing', { listing_id: 1 }]]);
    for (const own of ['{asked:1}', '{shops:1}', '{qualified:1}', '{found:1}']) {
      expect(wordsOf(await t.ask(other, 'Aurora?', see, says(own))), own).toBe(SENTENCES.figures);
      expect(detail()).toEqual({ reply_left_out: 'unknown_id' });
    }
    expect(wordsOf(await t.ask(other, 'Aurora?', see, says('{headline:1}')))).toBe('<headline>');
  });

  it('two searches in one conversation: the count of the one beside the name of the other', async () => {
    await t.ask(id, 'Acme Aurora?', look('Acme Aurora', ['shop', 'mart']), says('Found.'));
    const view = await t.ask(
      ...([id, 'And Borealis?'] as const),
      ...[look('Acme Borealis', ['depot']), says('For {asked:1} I read {shops:2}.')],
    );
    // The stated gap: each value is right for the id it names, and the sentence is wrong.
    expect(segments(view)).toEqual([
      { kind: 'text', text: 'For ' },
      { kind: 'asked', searchId: 1, name: 'Acme Aurora' },
      { kind: 'text', text: ' I read ' },
      { kind: 'count', of: 'shops', searchId: 2, count: 1 },
      { kind: 'text', text: '.' },
    ]);
    expect(t.requests).toHaveLength(4);
  });

  it('an id of no search, and of one that failed, is refused; of one cut short only its counts are', async () => {
    expect(wordsOf(await t.ask(id, 'hm', says('{shops:7}'), says('{asked:7}')))).toBe(
      SENTENCES.figures,
    );
    expect(detail()).toEqual({ reply_left_out: 'unknown_id' });

    // Cut by the time it had: it stored what it found, and its counts are of that.
    t.world.webAnswers.set('Acme Corona', { hang: true, outcome: {} });
    const short = asks([search('Acme Corona')]);
    const part = await t.ask(id, 'Acme Corona?', short, says('{found:1} of {asked:1} so far.'));
    expect(t.results(t.requests.length - 1).at(-1)).toMatchObject({ partial: true });
    expect(segments(part)[0]).toEqual({ kind: 'count', of: 'found', searchId: 1, count: 0 });

    // Cancelled before it had a result: it has a name and no count.
    const get = t.search.get.bind(t.search);
    t.search.get = (n) => {
      const view = get(n);
      return n === 2 && view !== null ? { ...view, status: 'cancelled', result: null } : view;
    };
    const run = look('Acme Aurora');
    const cut = await t.ask(id, 'Aurora?', run, says('{found:2}'), says('{asked:2} was cut.'));
    expect(t.results(t.requests.length - 1).at(-1)).toMatchObject({ no_result: true });
    const both = ['Acme Corona', 'Acme Aurora'].map((query, i) => ({ id: i + 1, query }));
    expect(user(t.requests.length - 1)).toBe(sentFor('unknown_id', '{found:2}', ...both));
    expect(wordsOf(cut)).toBe('<asked> was cut.');

    // One that stopped on an error of its own: the tool gives the model no id of it.
    t.search.get = (n) => {
      const view = get(n);
      const failed = { kind: 'failed', code: 'crashed', detail: 'Error' } as const;
      return n === 3 && view !== null ? { ...view, status: 'failed', result: failed } : view;
    };
    const borealis = look('Acme Borealis');
    const none = await t.ask(id, 'Borealis?', borealis, says('{asked:3}'), says('{found:3}'));
    expect(t.results(t.requests.length - 1).at(-1).code).toBe('search_failed');
    expect(lastReply(none).refs.searchRunIds).toEqual([3]);
    expect(wordsOf(none)).toBe(SENTENCES.figures + LEFT);
  });

  it('a stored reply says what is missing once its search is gone', async () => {
    const text = '{asked:1} {shops:1} {qualified:1} {found:1}';
    await t.ask(id, 'Acme Aurora?', look('Acme Aurora'), says(text));
    const get = t.search.get.bind(t.search);
    t.search.get = (n) => (n === 1 ? null : get(n));
    const missing = segments(await t.read(id)).filter((s) => s.kind !== 'text');
    expect(missing).toEqual(
      ['asked', 'shops', 'qualified', 'found'].map((of) => ({ kind: 'missing', of, id: 1 })),
    );
    t.search.get = get;
    // Nor is another profile's search read, whatever a stored text says.
    const theirs = t.search.start({ input: 'Their thing', profileId: 2, origin: 'user' });
    if (!theirs.ok) throw new Error(theirs.code);
    await t.world.finish(theirs.searchRunId);
    t.answered(id, `{asked:${theirs.searchRunId}} {shops:${theirs.searchRunId}}`);
    const kinds = segments(await t.read(id)).map((s) => s.kind);
    expect(kinds).toEqual(['missing', 'text', 'missing']);
  });
});

describe('the one repair', () => {
  it('mends a reply first refused for an id that no tool gave', async () => {
    const view = await t.ask(id, 'hm', says('{listing:9}'), says('Which one do you mean?'));
    expect(user(1)).toBe(sentFor('unknown_id', '{listing:9}'));
    expect(wordsOf(view)).toBe('Which one do you mean?');
    expect(writings()).toEqual(['{listing:9}', 'Which one do you mean?']);
  });

  it.each([
    ['input_tokens', { input: 120_000, output: 1 }],
    ['spend', { input: 1, output: 99_990 }],
  ] as const)('is not asked for when the run has no %s left for it', async (hit, used) => {
    const usage = {
      'gen_ai.usage.input_tokens': used.input,
      'gen_ai.usage.cache_read.input_tokens': 0,
      'gen_ai.usage.cache_write.input_tokens': 0,
      'gen_ai.usage.output_tokens': used.output,
      'gen_ai.usage.reasoning.output_tokens': 0,
    };
    const view = await t.ask(id, 'hm', says('It is 9.', { usage }), says('never sent'));
    expect(t.requests).toHaveLength(1);
    expect(wordsOf(view)).toBe(SENTENCES.figures);
    expect(t.runRows()).toMatchObject([
      { status: 'completed', budgetHits: [hit], detail: { reply_left_out: 'number' } },
    ]);
  });

  it('ends as a cancel when the person stops it meanwhile', async () => {
    t.steps.push(says('It is 9.'), t.hangs);
    await t.post(id, 'hm');
    await t.world.advance(SEC);
    expect(t.requests).toHaveLength(2);
    expect(await (await t.cancel(id)).json()).toEqual({ ok: true });
    await t.settle();
    expect(wordsOf(await t.read(id))).toBe(SENTENCES.cancelled);
    expect(t.runRows()).toMatchObject([{ status: 'cancelled', turns: 2, detail: null }]);
    expect(writings()).toEqual(['It is 9.', undefined]);
  });

  it('is not made for what storing the reply takes out', async () => {
    // Written so, the check of the raw text would see a brace that is no placeholder.
    const text = 'I looked for {asked\0:1}.';
    const view = await t.ask(
      id,
      'an Acme ZX100',
      look('Acme ZX100'),
      says(text),
      says('never sent'),
    );
    expect(t.requests).toHaveLength(2);
    expect(wordsOf(view)).toBe('I looked for <asked>.');
  });

  it('leaves the first writing refused when the second call fails', async () => {
    const view = await t.ask(id, 'hm', says('It is 9.'), t.hangs);
    expect(wordsOf(view)).toBe(SENTENCES.figures);
    expect(detail()).toEqual({ reply_left_out: 'number' });
  });

  it('is not made after a forced finish, whose call was the last', async () => {
    const looks = Array.from({ length: 7 }, (_, i) =>
      asks([['get_listing', { listing_id: i + 1 }]]),
    );
    const view = await t.ask(id, 'go on', ...looks, says('It is 9.'), says('never sent'));
    expect(t.requests).toHaveLength(8);
    expect(wordsOf(view)).toBe(SENTENCES.figures);
  });

  // P2-8d-f8: read again for every search and every check, they held the server for half a minute.
  it('reads the person’s messages once for all the names it judges', async () => {
    for (const name of ['Aurora', 'Borealis', 'Corona']) {
      await t.ask(id, `an Acme ${name} 5?`, look(`Acme ${name} 5`), says('Found.'));
    }
    const reads: number[] = [];
    const of = t.store.userMessagesOf;
    t.store.userMessagesOf = (...conversation) => {
      const typed = of(...conversation);
      const call = reads.push(0) - 1;
      return (
        typed &&
        new Proxy(typed, {
          get(messages, key) {
            if (key === '0') reads[call] = (reads[call] ?? 0) + 1;
            return Reflect.get(messages, key);
          },
        })
      );
    };
    const mended = says('{asked:1}, {asked:2} and {asked:3}.');
    const view = await t.ask(id, 'which were they?', says('The Aurora 5.'), mended);
    expect(segments(view).flatMap((s) => (s.kind === 'asked' ? [s.name] : []))).toEqual([
      ...['Acme Aurora 5', 'Acme Borealis 5', 'Acme Corona 5'],
    ]);
    expect(user(t.requests.length - 1)).toContain('{asked:3} for');
    // Once for the run, and once for the page that shows its reply.
    expect(reads).toEqual([1, 1]);
  });

  it('says to the person nothing of itself, and pins what the second writing names', async () => {
    const view = await t.ask(
      ...([id, 'Aurora?'] as const),
      ...[look('Acme Aurora'), says('It is 9.'), says('It is {price:1}.')],
    );
    expect(segments(view)[1]).toMatchObject({ kind: 'price', listingId: 1, kept: true });
    expect(t.store.messages(A, id)?.at(-1)).toMatchObject({
      pins: { listings: [{ listingId: 1 }] },
    });
    expect(JSON.stringify(view)).not.toContain('Written by code');
    // Nor to a later turn, which is given the second writing alone.
    await t.ask(id, 'and?', says('Ok.'));
    const later = JSON.stringify(t.requests.at(-1)?.messages);
    expect(later).toContain('It is {price:1}.');
    expect(later).not.toMatch(/It is 9|Written by code/);
  });
});
