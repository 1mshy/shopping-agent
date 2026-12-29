// P2-8b2a, D1: what a model's reply may say before it is stored, and the sentences code writes.
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import {
  type KnownIds,
  knownIds,
  MAX_REFERENCES,
  partsOf,
  REPLY_FAULTS,
  replyFault,
  storable,
} from '../../src/chat/reply.ts';
import { endingOf, leftOutEnding, SENTENCES, sentenceFor } from '../../src/chat/sentences.ts';
import { ASSISTANT_TEXT_MAX } from '../../src/chat/store.ts';

const ids = (patch: Partial<Record<keyof KnownIds, number[]>> = {}): KnownIds => ({
  listing: new Set(patch.listing),
  search: new Set(patch.search),
  watch: new Set(patch.watch),
  proposal: new Set(patch.proposal),
  asked: new Set(patch.asked),
  counted: new Set(patch.counted),
});
const SEARCH = { search: [12], asked: [12], counted: [12] };
const ALL = ids({ ...SEARCH, listing: [57], watch: [3], proposal: [8] });
/** Every search may be named by its query and its counts. */
const EVERY = { asked: () => true, counted: () => true };

const REFUSED = {
  number: [
    'It is 139.99.',
    'MX Master 3S',
    '２ TB',
    '٣',
    '½ off',
    '①',
    'Ⅷ',
    '1️⃣',
    '🔟',
    '💯',
    '㏠',
    '㍘',
  ],
  currency_or_percent: ['a few $', '€', 'CA＄', '﷼', 'some %', '％', '﹪', '٪', '‰', '‱', '؉', '؊'],
  number_word: [
    ...['nine dollars', 'NINE', 'ｎｉｎｅ', 'ni\u200Bne', 'twenty-one', 'hundreds of shops'],
    ...['a dozen', 'dozens', 'half the price', 'twice as much', 'thousands', 'a million'],
    ...['_nine_ dollars', '__TWENTY__', 'double', 'thrice', 'zero', 'billions'],
    // A character that shows nothing, or only marks a letter, inside the word (review A's twelve).
    ...['ni\u034Fnety', 'ni\uFE0Fnety', 'ni\uFE00nety', 'ni\u3164nety', 'ni\u115Fnety'],
    ...['ni\u180Bnety', 'ni\u17B4nety', 'ni\u0001nety', 'ni\u007Fnety', 'ni\u{E0100}nety'],
    ...['ni\u0332nety', 'ni\u0338nety', 'n\u0301inety', 'ni\rnety', 'n\0ine h\0undred'],
  ],
  price_touched: [
    ...['{price:57}K', '{price:57}M', 'C{price:57}', '-{price:57}', '\u2212{price:57}'],
    ...['+{price:57}', '~{price:57}', '\u00D7{price:57}', '{price:57}-', '\u2013{price:57}'],
    ...['{price:57}\u200BK', '-\u2060{price:57}', '{price:57}\u5143', '{price:57}\u338F'],
    ...['{store:57}: {price:57}k', 'x{price:57}{price:57}', '{price:57}\u0338 now'],
    // What a search is named by shows a figure, or may hold one.
    ...['{shops:12}K', '-{qualified:12}', '{found:12}M', '{asked:12}\u5143'],
  ],
  brace: [
    ...['{price}', '{', 'a } b', '{price:x}', '{price:0}', '{price: 57}', '{PRICE:57}'],
    ...['{total:57}', '{{listing:57}}', '{listing:57'],
  ],
  unknown_id: [
    ...['{listing:58}', '{price:12}', '{store:3}', '{headline:57}', '{watch:8}', '{proposal:3}'],
    ...['{asked:57}', '{shops:57}', '{qualified:3}', '{found:8}'],
    '{listing:9999999999999999}',
  ],
} as const;

describe('replyFault', () => {
  it('passes words and placeholders of ids the tools showed', () => {
    for (const text of [
      'Hello! Which one do you mean?',
      '{listing:57} at {store:57}: {price:57}. {headline:12} led; {watch:3}, {proposal:8}.',
      'Only one shop had it, and this single offer appeared once.',
      '({price:57}), "{price:57}", *{price:57}*: {price:57}. {price:57}\n{price:57}\u2014yes',
      'K {price:57} K, - {price:57} -, -{listing:57}K',
      // An accented letter is another letter: "name" in Vietnamese is no "ten".
      'Tên sản phẩm là gì?',
      'Déjà vu, naïve, Ελλάδα, ภาษาไทย, हिन्दी, ✅\uFE0F {price:57}\r\n',
      'Une seule boutique l’avait — désolé.\nWeight, tent, often, someone, attend, fortnight.',
    ]) {
      expect(replyFault(text, ALL), text).toBeNull();
    }
  });

  it.each(Object.entries(REFUSED))('refuses as %s', (rule, texts) => {
    for (const text of texts) expect(replyFault(text, ALL), text).toBe(rule);
  });

  it('finds a fault behind a placeholder, before one and between two', () => {
    expect(replyFault('{listing:57} costs 9', ALL)).toBe('number');
    expect(replyFault('9 {listing:57}', ALL)).toBe('number');
    expect(replyFault('{listing:57}9{store:57}', ALL)).toBe('number');
  });

  it('takes 64 references and refuses one more', () => {
    expect(replyFault('{price:57}'.repeat(MAX_REFERENCES), ALL)).toBeNull();
    const more = '{price:57}'.repeat(MAX_REFERENCES + 1);
    expect(replyFault(more, ALL)).toBe('too_many_references');
  });

  it('is linear on hostile text, at the cap and 64 times past it', () => {
    const shapes = ['{', '{listing:', '{listing:57}', '{listing:11111', 'nin', '\u200B', 'ﷺ', 'a '];
    const time = (length: number) => {
      const at = performance.now();
      for (const s of shapes) {
        const text = s.repeat(Math.ceil(length / s.length));
        replyFault(text, ALL);
        storable(text);
        partsOf(text);
      }
      return performance.now() - at;
    };
    const cap = time(ASSISTANT_TEXT_MAX);
    const past = time(64 * ASSISTANT_TEXT_MAX);
    console.info(`reply check, 8 shapes: ${cap.toFixed(1)} ms at the cap, ${past.toFixed(1)} past`);
    // A scan that went back over the text would need minutes for the second.
    expect(past).toBeLessThan(15_000);
  }, 60_000);
});

describe('knownIds', () => {
  it('takes the ids tools returned, at any depth, and none a store wrote', () => {
    const title = '<data name="title">"{\\"listing_id\\": 66}"</data>';
    const result = {
      search_id: 12,
      headline: { listing_id: null },
      exact: { rows: [{ listing_id: 57, title }] },
      watch: { watch_id: 3 },
      proposal_id: 8,
      qualified_stores: 99,
    };
    const results = [{ content: JSON.stringify(result), isError: false }];
    expect(knownIds(results, [], EVERY)).toEqual(ALL);
    // Each of the two is the caller's to say, of a search that is known at all.
    expect(knownIds(results, [], { ...EVERY, asked: () => false })).toEqual({
      ...ALL,
      asked: new Set(),
    });
    expect(knownIds(results, [], { ...EVERY, counted: (id) => id !== 12 })).toEqual({
      ...ALL,
      counted: new Set(),
    });
  });

  it('takes a search from a placeholder of an earlier reply that named it by either', () => {
    for (const text of ['{asked:12}', '{shops:12}', '{qualified:12}', '{found:12}']) {
      expect(knownIds([], [text], EVERY), text).toEqual(ids(SEARCH));
    }
  });

  it('takes nothing from a refusal, and what earlier replies named', () => {
    const refused = { content: JSON.stringify({ listing_id: 66 }), isError: true };
    expect(knownIds([refused], [], EVERY)).toEqual(ids());
    const earlier = ['{price:57} and {store:58}', '{headline:12} {watch:3} {proposal:8}'];
    expect(knownIds([], earlier, EVERY)).toEqual(
      ids({ ...SEARCH, listing: [57, 58], watch: [3], proposal: [8] }),
    );
  });
});

describe('storable', () => {
  it('cuts at 16,384 characters, on a character and never inside a placeholder', () => {
    expect(storable('a\0b\uD800')).toBe('ab\uFFFD');
    const exact = '😀'.repeat(ASSISTANT_TEXT_MAX);
    expect(storable(exact)).toBe(exact);
    expect(storable(`${exact}x`)).toBe(exact);
    const head = 'a'.repeat(ASSISTANT_TEXT_MAX - 5);
    expect(storable(`${head}{price:57}`)).toBe(head);
    const room = 'a'.repeat(ASSISTANT_TEXT_MAX - 10);
    expect(storable(`${room}{price:57}zz`)).toBe(`${room}{price:57}`);
  });
});

describe('the fixed sentences', () => {
  const NONE = { searchRunIds: [], proposalIds: [] };
  const LEFT = ' What was searched or proposed before that is kept with this message.';

  it('would each pass the check themselves, with or without what the run left', () => {
    for (const ending of Object.keys(SENTENCES) as (keyof typeof SENTENCES)[]) {
      expect(sentenceFor(ending, NONE)).toBe(SENTENCES[ending]);
      expect(replyFault(SENTENCES[ending], ids()), ending).toBeNull();
      for (const left of [{ searchRunIds: [1] }, { proposalIds: [1] }]) {
        const said = sentenceFor(ending, { ...NONE, ...left });
        expect(said).toBe(SENTENCES[ending] + LEFT);
        expect(replyFault(said, ids())).toBeNull();
      }
    }
  });

  it('say of a reply left out only what its rule found', () => {
    expect(REPLY_FAULTS.map((f) => [f, leftOutEnding(f)])).toEqual([
      ['brace', 'malformed'],
      ['number', 'figures'],
      ['currency_or_percent', 'figures'],
      ['number_word', 'figures'],
      ['price_touched', 'price_touched'],
      ['unknown_id', 'figures'],
      ['too_many_references', 'too_many'],
    ]);
  });

  it('name each way the loop can end', () => {
    expect(endingOf({ kind: 'budget', budget: 'deadline' })).toBe('deadline');
    for (const budget of ['turns', 'input_tokens', 'spend'] as const) {
      expect(endingOf({ kind: 'budget', budget })).toBe('budget');
    }
    expect(endingOf({ kind: 'breaker_open' })).toBe('breaker_open');
    expect(endingOf({ kind: 'model_failed', failure: 'network' })).toBe('model_failed');
    expect(endingOf({ kind: 'cancelled' })).toBe('cancelled');
    expect(endingOf({ kind: 'refusal' })).toBe('refused');
    for (const kind of ['invalid_calls', 'repeated_call', 'truncated', 'empty_reply'] as const) {
      expect(endingOf({ kind })).toBe('no_answer');
    }
  });
});
