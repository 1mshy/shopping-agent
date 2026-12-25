// P2-8d-f13: what the repair says of a search whose name may not be shown, and a rewrite that copied
// the repair's own words for a search beside its placeholder.
import type { Message } from '@agentic-dasher/llm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Nameable, rewritten, type SentBack, sendBackWords } from '../../src/chat/repair.ts';
import {
  type KnownIds,
  REPLY_FAULTS,
  type ReplyFault,
  replyFault,
  replyFaults,
  storable,
} from '../../src/chat/reply.ts';
import { SENTENCES } from '../../src/chat/sentences.ts';
import { lastWriting, NO_NAME, UNNAMED } from '../../src/chat/slots.ts';
import { urlOf } from './harness.ts';
import { asks, fails, lastReply, says, Talk, wordsOf } from './run-harness.ts';

const of = (...ids: number[]) => new Set(ids);
const none: KnownIds = {
  ...{ listing: of(), search: of(), watch: of(), proposal: of(), asked: of(), counted: of() },
};
const told = (faults: readonly ReplyFault[], asked: readonly Nameable[], unnamed: number[]) =>
  sendBackWords({ faults, numberWords: [], text: '', known: none, asked, unnamed });
const ZX = { id: 1, query: 'Acme ZX100' };
const QT = { id: 2, query: 'Acme QT350' };
const LONG = { id: 3, query: `Acme 7 ${'steel '.repeat(20)}` };
const item = (id: number, query: string) =>
  `{asked:${id}} for <data name="query">"${query}"</data>`;
const NOT_THESE = (ids: string) =>
  `Do not use ${ids}: what such a search was for holds a number or a sign that cannot be shown. Say only what kind of product it was for, in your own words, and leave out every word that holds a digit or is a number word, a model's name too.`;

describe('a search whose words the model chose, in the repair', () => {
  const OWN = (ids: string) =>
    ` You chose the words of ${ids}, not the person, and the app says so beside them: do not say that the person asked for that name.`;

  it('is told by its id wherever the names are told, and no other is', () => {
    for (const fault of ['number', 'number_word', 'unknown_id'] as const) {
      const words = told([fault], [ZX, { ...QT, chosen: true }, { ...LONG, chosen: false }], [4]);
      expect(words.split(OWN('{asked:2}')), fault).toHaveLength(2);
      // Before the ones it may not name, so that "them" is these.
      expect(words.indexOf('You chose')).toBeLessThan(words.indexOf('Do not use'));
      // Nothing else is changed by it.
      expect(words.replace(OWN('{asked:2}'), '')).toBe(told([fault], [ZX, QT, LONG], [4]));
    }
    expect(
      told(
        ['number'],
        [ZX, QT].map((s) => ({ ...s, chosen: true })),
        [],
      ),
    ).toContain(OWN('{asked:1}, {asked:2}'));
  });

  it('is not told where nothing was chosen, nor where the names are not', () => {
    expect(told(REPLY_FAULTS, [ZX, { ...QT, chosen: false }], [4])).not.toContain('You chose');
    for (const fault of ['brace', 'currency_or_percent', 'price_touched'] as const) {
      expect(told([fault], [{ ...ZX, chosen: true }], []), fault).not.toContain('You chose');
    }
  });

  it('is told in words that the check would pass', () => {
    const words = OWN('{asked:2}').replace('{asked:2}', 'it');
    expect(replyFault(words, none)).toBeNull();
  });
});

describe('a search with no name to show, in the repair', () => {
  it('is told by its id, with what to write of it, wherever the names are told', () => {
    for (const fault of ['number', 'number_word', 'unknown_id'] as const) {
      const some = told([fault], [ZX], [4, 2]);
      expect(some.split(NOT_THESE('{asked:2}, {asked:4}')), fault).toHaveLength(2);
      expect(some.indexOf(item(1, 'Acme ZX100'))).toBeLessThan(some.indexOf('Do not use'));
      const none = told([fault], [], [2]);
      expect(none).toContain(`No search here can be named as {asked:ID}: say ${NO_NAME}. `);
      expect(none.split(NOT_THESE('{asked:2}')), fault).toHaveLength(2);
    }
  });

  it('is told of once, and not where the names are not', () => {
    expect(told(REPLY_FAULTS, [ZX], [2]).split('Do not use')).toHaveLength(2);
    for (const fault of REPLY_FAULTS) {
      const names = ['number', 'number_word', 'unknown_id'].includes(fault);
      expect(told([fault], [ZX], [2]).includes('Do not use'), fault).toBe(names);
      expect(told([fault], [ZX], []).includes('Do not use'), fault).toBe(false);
    }
  });

  it('is one of twenty at most, the newest', () => {
    const ids = Array.from({ length: 30 }, (_, i) => i + 1);
    const newest = ids.slice(10).map((id) => `{asked:${id}}`);
    expect(told(['number'], [ZX], ids.toReversed())).toContain(NOT_THESE(newest.join(', ')));
  });

  it('is told in words the check would pass, that hold a digit in a placeholder only', () => {
    const words = told(['number'], [], [2, 3]).replace(/\{[a-z]+:(?:ID|\d+)\}/g, 'it');
    expect(replyFault(words, none)).toBeNull();
  });

  it('is told apart from one that is shown: only its placeholder is to be written', () => {
    const only =
      'A placeholder shows the person what stands beside it here: write the placeholder alone.';
    expect(told(['number'], [ZX], [])).toContain(only);
    expect(told(['number'], [], [2])).not.toContain(only);
  });
});

// Searches 1 to 3 can be named, 4 cannot, 9 nobody knows.
const known: KnownIds = {
  ...{ listing: of(1), search: of(1, 2, 3, 4), watch: of(), proposal: of() },
  ...{ asked: of(1, 2, 3), counted: of(1) },
};
const judge = (text: string) => lastWriting(text, known, () => true);
const ALL = [ZX, QT, LONG];
const sent: SentBack = { words: told(['number'], ALL, [4]), asked: ALL };
const last = (text: string, by: SentBack | null = sent) => rewritten(text, by, judge);

describe('a rewrite that holds what the repair wrote beside a placeholder', () => {
  const cut = `{asked:3} for what begins with <data name="query">"Acme 7 ${'steel '.repeat(12).trim()}"</data>`;

  // The three such rewrites of the live run, shortened.
  it.each([
    [
      `So far I have searched for {asked:1} and {asked:2}. The searches were ${item(1, 'Acme ZX100')}, and ${item(2, 'Acme QT350')}.`,
      'So far I have searched for {asked:1} and {asked:2}. The searches were {asked:1}, and {asked:2}.',
    ],
    [`My search was ${item(1, 'Acme ZX100')}.`, 'My search was {asked:1}.'],
    [
      `Fine.\n\n${item(1, 'Acme ZX100')}, ${item(2, 'Acme QT350')}`,
      'Fine.\n\n{asked:1}, {asked:2}',
    ],
    [`It was ${cut}.`, 'It was {asked:3}.'],
    [
      `First ${item(1, 'Acme ZX100')}, and again ${item(1, 'Acme ZX100')}.`,
      'First {asked:1}, and again {asked:1}.',
    ],
    // Read as it is stored: storing takes the character out.
    [`It was ${item(1, 'Acme Z\u0000X100')}.`, 'It was {asked:1}.'],
  ])('is shown without it: %s', (said, shown) => {
    expect(judge(said).fault).toBe('number');
    expect(last(said)).toEqual({ reply: shown, fault: null });
  });

  it('is shown without it also where the check had nothing against it', () => {
    const plain = { id: 1, query: 'burr grinder' };
    const by = { words: told(['number'], [plain], []), asked: [plain] };
    const said = `It was ${item(1, 'burr grinder')}, and {asked:4}.`;
    expect(judge(said).fault).toBeNull();
    expect(last(said, by)).toEqual({ reply: `It was {asked:1}, and ${UNNAMED}.`, fault: null });
  });

  it('is refused where nothing was sent back, or that search was not in it', () => {
    const said = `It was ${item(1, 'Acme ZX100')}.`;
    expect(last(said, null).fault).toBe('number');
    expect(last(said, { ...sent, words: told(['number'], [QT], []) }).fault).toBe('number');
    expect(last(said, { ...sent, asked: [QT] }).fault).toBe('number');
  });

  it.each<[string, string]>([
    ['alone, with no placeholder', 'It was <data name="query">"Acme ZX100"</data>.'],
    ['of other words', `It was ${item(1, 'Acme ZX200')}.`],
    ['of a part of them', `It was ${item(1, 'ZX100')}.`],
    ['of another case', `It was ${item(1, 'acme zx100')}.`],
    ['beside another search', `It was ${item(2, 'Acme ZX100')}.`],
    ['beside one that has no name', `It was ${item(4, 'Acme ZX100')}.`],
    ['with a digit added', `It was ${item(1, 'Acme ZX100 5')}.`],
    ['with another attribute', `It was ${item(1, 'Acme ZX100').replace('query', 'title')}.`],
    ['not closed', `It was ${item(1, 'Acme ZX100').replace('</data>', '')}.`],
    ['with other words between', `It was ${item(1, 'Acme ZX100').replace(' for ', ' is ')}.`],
    ['said to be cut', `It was ${item(1, 'Acme ZX100').replace('for', 'for what begins with')}.`],
    ['in one of its own kind', `It was ${item(1, item(1, 'Acme ZX100'))}.`],
    ['in one with no placeholder', `It was <data name="query">"${item(1, 'Acme ZX100')}"</data>.`],
    ['with one end too many', `It was ${item(1, 'Acme ZX100')}</data>.`],
    // Nothing else is wrong with these: only a mark that could be a part of such an item is left.
    ['beside an end alone', `It was ${item(1, 'Acme ZX100')}, and </data> too.`],
    ['beside an opening mark', `It was ${item(1, 'Acme ZX100')}, and < too.`],
    ['beside a closing mark', `It was ${item(1, 'Acme ZX100')}, and > too.`],
    ['beside a fault of its own', `It was ${item(1, 'Acme ZX100')}, the ZX100.`],
    ['in a word', `Tw${item(1, 'Acme ZX100')}o shops.`],
    ['against a letter', `It was ${item(1, 'Acme ZX100')}K.`],
  ])('is refused as before %s', (_, said) => {
    expect(judge(said).fault).not.toBeNull();
    expect(last(said)).toEqual(judge(said));
  });

  it.each(['7.5', '7*', '7+', '7?', '(7)', '(7', '[7]', '[7', '7|8', '^7', '$7', '7\\d'])(
    'is compared as text, whatever a pattern would read in it: %s',
    (mark) => {
      const query = `Acme ${mark} kettle`;
      const by = { words: told(['number'], [{ id: 1, query }], []), asked: [{ id: 1, query }] };
      const as = (words: string) => `It was ${item(1, JSON.stringify(words).slice(1, -1))}.`;
      expect(last(as(query), by)).toEqual({ reply: 'It was {asked:1}.', fault: null });
      // What a pattern made of it would take for the same.
      for (const other of ['7x5', '7', '77', '8', '777']) {
        const said = as(`Acme ${other} kettle`);
        expect(last(said, by), said).toEqual(judge(said));
      }
    },
  );

  it('stands as it was written where only without it something is wrong', () => {
    const plain = { id: 1, query: 'burr grinder' };
    const by = { words: told(['number'], [plain], []), asked: [plain] };
    const said = `It was ${item(1, 'burr grinder')}K.`;
    expect(judge(said).fault).toBeNull();
    expect(last(said, by)).toEqual({ reply: said, fault: null });
  });

  it('leaves every other text its verdict', () => {
    for (const said of ['Fine.', 'The ZX100.', '{asked:1}', '{asked:4}', '{asked:9}', 'a < b']) {
      expect(last(said)).toEqual(judge(said));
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
  const look = (query: string, store = 'shop') => {
    t.script(query, { [urlOf(store)]: { read: { title: query } } });
    return asks([['search_products', { query }]]);
  };
  const lastOf = (messages: readonly Message[] | undefined) => {
    const m = messages?.at(-1);
    return m?.role === 'user' ? m.content.map((p) => ('text' in p ? p.text : '')).join() : '';
  };

  it('the searches told of are this conversation\u2019s that have no name, and none of their words', async () => {
    const other = await t.open();
    await t.ask(other, 'a gift?', look('Acme MV810', 'elsewhere'), says('Found.'));
    await t.ask(id, 'an Acme ZX100?', look('Acme ZX100'), says('Found.'));
    await t.ask(id, 'a gift?', look('Hario V60 dripper 20%'), says('Found.'));
    const see = asks([['get_listing', { listing_id: 1 }]]);
    const said = 'The V60, and the MV810.';
    const view = await t.ask(id, 'and?', see, says(said), says('A dripper, and {asked:2}.'));
    // The model was given the first search's id too, and may not be told that it is one of these.
    expect(t.results(t.requests.length - 1)[0].last_search.search_id).toBe(1);
    const words = lastOf(t.requests.at(-1)?.messages);
    expect(words).toBe(
      sendBackWords({
        ...replyFaults(storable(said), known),
        ...{ text: said, known, asked: [{ id: 2, query: 'Acme ZX100' }], unnamed: [3] },
      }),
    );
    expect(words).toContain('Do not use {asked:3}:');
    expect(words).not.toMatch(/V60|MV810/);
    expect(wordsOf(view)).toBe('A dripper, and <asked>.');
  });

  it('the first writing is read the same way where no rewrite came', async () => {
    await t.ask(id, 'an Acme ZX100?', look('Acme ZX100'), says('Found.'));
    const said = `It was ${item(1, 'Acme ZX100')}.`;
    const view = await t.ask(id, 'and?', says(said), fails('bad_request'));
    expect(t.texts(id).at(-1)).toBe('It was {asked:1}.');
    expect(lastReply(view).ending).toBeNull();
  });

  it('a number word is told of too, where the first fault was a digit', async () => {
    await t.ask(id, 'something for my cat?', look('Nine Lives feeder 20%'), says('Found.'));
    const said = 'It was a feeder, for 1 cat.';
    const view = await t.ask(id, 'and?', says(said), says('It was a Nine Lives feeder.'));
    const words = lastOf(t.requests.at(-1)?.messages);
    expect(words).toContain(NOT_THESE('{asked:1}'));
    expect(words).not.toMatch(/nine|lives/i);
    expect(wordsOf(view)).toBe(SENTENCES.figures);
  });

  it('a rewrite that copied a name of the repair is stored and shown without it', async () => {
    await t.ask(id, 'an Acme ZX100?', look('Acme ZX100'), says('Found.'));
    const copied = `It was ${item(1, 'Acme ZX100')}.`;
    const view = await t.ask(id, 'and?', says('The ZX100.'), says(copied));
    expect(t.texts(id).at(-1)).toBe('It was {asked:1}.');
    expect(lastReply(view).ending).toBeNull();
    expect(t.runRows().at(-1)?.detail ?? null).toBeNull();
    // Each run's own repair only: here none was sent before it, and the second copies another's words.
    const wrong = `It was ${item(1, 'Acme ZX200')}.`;
    const again = await t.ask(id, 'and?', says(copied), says(wrong));
    expect(lastOf(t.requests.at(-1)?.messages)).toContain('Written by code');
    expect(wordsOf(again)).toBe(SENTENCES.figures);
  });
});
