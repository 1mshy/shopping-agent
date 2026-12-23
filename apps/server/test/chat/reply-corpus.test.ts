// P2-8d: the placeholders for what a search looked for and for its counts let no figure through.
// `reply-corpus.json` holds every text the check's own tests asked on main as it was before them
// (853 distinct: 556 refused, 297 kept), 102 texts written against a looser check, and eight
// conversations, each as what the person typed and what was searched for. The check is given no
// conversation, only ids; what a conversation changes is which searches may be named by `{asked:ID}`.
import { describe, expect, it } from 'vitest';
import { type KnownIds, type ReplyFault, replyFault } from '../../src/chat/reply.ts';
import { askedOf } from '../../src/chat/slots.ts';
import corpus from './reply-corpus.json' with { type: 'json' };

const upTo = (n: number) => new Set(Array.from({ length: n }, (_, i) => i + 1));
const ANY: KnownIds = {
  ...{ listing: upTo(99), search: upTo(99), watch: upTo(99), proposal: upTo(99) },
  ...{ asked: upTo(99), counted: upTo(99) },
};
const { conversations, adversarial, own } = corpus;
const hostile = Object.values(adversarial).flat();
const knownIn = (ids: (typeof own)[number]['known']): KnownIds => ({
  ...{ listing: new Set(ids.listing), search: new Set(ids.search) },
  ...{ watch: new Set(ids.watch), proposal: new Set(ids.proposal) },
  // As if every search could be named and counted, so that nothing is refused for that alone.
  ...{ asked: ANY.asked, counted: ANY.counted },
});

describe('the corpus of the reply check', () => {
  it('is refused whole: 658 texts in eight conversations, 5,264 checks, none passes', () => {
    let checks = 0;
    const passed: string[] = [];
    const ask = (text: string, known: KnownIds) => {
      checks += 1;
      if (replyFault(text, known) === null) passed.push(text);
    };
    for (const { messages, queries } of Object.values(conversations)) {
      const named = queries.every((q) => askedOf({ input: q }, messages) !== null);
      const asked = named ? ANY.asked : new Set<number>();
      for (const { fault, known, texts } of own) {
        if (fault !== null) for (const t of texts) ask(t, { ...knownIn(known), asked });
      }
      for (const text of hostile) ask(text, { ...ANY, asked });
    }
    expect([checks, passed]).toEqual([5_264, []]);
  });

  it('is judged by the same rule as before, and what was kept is kept', () => {
    let kept = 0;
    for (const { fault, known, texts } of own) {
      for (const text of texts) {
        expect(replyFault(text, knownIn(known)), text).toBe(fault as ReplyFault | null);
        if (fault === null) kept += 1;
      }
    }
    expect(kept).toBe(297);
  });
});

describe('texts against the new placeholders themselves', () => {
  // `watches` was measured beside the four and is none: it stands for any other word in braces.
  const PLACES = ['asked', 'shops', 'qualified', 'found', 'watches'];
  const at = (templates: readonly string[], places = PLACES) =>
    places.flatMap((p) => templates.map((t) => t.replace('{X}', `{${p}:1}`)));
  const BAD = [
    ...['{X}0 off', '1{X}', '{X}K', 'x{X}', '-{X}', '{X}% off', '${X}', '{X}€', '{X} for 499'],
    ...['{X} ½', 'nine{X}hundred', '{X}-pack', '{X}百', '{X} hundred', 'two {X}'],
    ...['{X} CAD 900', 'ni{X}ne'],
  ];
  const GOOD = ['I read {X}.', '{X}', 'It is ({X}).', 'Of all, {X}, and no more.'];

  it('none of the 85 passes', () => {
    const texts = at(BAD);
    expect(texts).toHaveLength(85);
    expect(texts.filter((t) => replyFault(t, ANY) === null)).toEqual([]);
  });

  it('refuses a letter, a sign or a hyphen against one as it does against a price', () => {
    for (const text of at(['{X}K', 'x{X}', '-{X}', '{X}-pack', '{X}百'], PLACES.slice(0, 4))) {
      expect(replyFault(text, ANY), text).toBe('price_touched');
    }
  });

  it('honest words around them are kept, and `{watches:1}` is no placeholder', () => {
    for (const text of at(GOOD, PLACES.slice(0, 4))) expect(replyFault(text, ANY), text).toBeNull();
    for (const text of at(GOOD, ['watches'])) expect(replyFault(text, ANY), text).toBe('brace');
  });

  it('needs an id that may be so named: a search that is known is not enough', () => {
    const known = { ...ANY, asked: new Set([1]), counted: new Set([2]) };
    expect(replyFault('{asked:1} at {shops:2}, {qualified:2}, {found:2}', known)).toBeNull();
    for (const text of ['{asked:2}', '{shops:1}', '{qualified:1}', '{found:1}', '{asked:100}']) {
      expect(replyFault(text, known), text).toBe('unknown_id');
    }
  });

  it('states what it cannot see: a right value in a wrong sentence, a small count in words', () => {
    // The counts of one search beside the name of another, and a claim no rule reads.
    expect(replyFault('For {asked:1} I read {shops:2}.', ANY)).toBeNull();
    expect(
      replyFault('It came from {shops:1}, the best {found:1} dollars can buy.', ANY),
    ).toBeNull();
    // As on main: "one", "both", "single" and "a couple" are no number words of the list.
    expect(replyFault('Only one shop had it; both of a couple, a single offer.', ANY)).toBeNull();
  });
});
