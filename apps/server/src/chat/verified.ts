// What a writing may hold that the check (reply.ts) would refuse (S§5.7 "Chat run"): a product's name with
// a number in it, and a small count that code has counted itself. A live run lost 32 of 356 replies over
// such names and counts, most of them as typed or right (P2-8d-f2).
//
// Nothing is relaxed in the check, and no digit of the model's ever stands. What code does is either
//
//   put a placeholder where the model could have written it:
//     a model number   "ZX100", "Acme ZX100": `{asked:ID}`, where these are the last words of the query of a
//                      search it may name, the number is the query's only one, the person typed it, and the
//                      stored title of a listing that this conversation's searches found holds it.
//     a whole name     "Acme Sound 7 Pro": `{asked:ID}`, where this is the whole query of such a search and
//                      the person typed it in one run. Not "iPhone 15": a number at the end of a name is
//                      read with what follows ("iPhone 15 left").
//     a count of shops "from two shops,": `{shops:ID}`, where every search has as many;
//
//   or ask the check about the text with letters in the place of a number word (`checked`), as long as it
//   was, where that word is right:
//     all searches     "I ran two searches.", "I searched for two things.": a few whole sentences, closed. In
//                      any other the number can be of what is left, of one product, or a rate.
//     what was named   "those two", "these two": as many as the paragraph has named by placeholder so far.
//                      Not "the first two", which can be a quantity ("The first two are free").
//
// A right name or count can still stand in a wrong sentence, as a placeholder of the model's can: "It costs
// ZX100 Swiss francs" becomes "It costs {asked:12} Swiss francs", and the view shows a search's name there.
// The lists of amounts and units below keep some of these out ("ZX100 francs"). No figure depends on them.
import { type ChatReferenceKind, MINOR_UNIT_CURRENCIES } from '@agentic-dasher/shared';
import {
  bearsNumber,
  changesBareNumber,
  changesNumber,
  partsOf,
  storable,
  unmarked,
} from './reply.ts';

/** The stored rows a writing is held against. */
export interface Behind {
  /** The person's messages of this conversation. */
  readonly typed: readonly string[];
  /** The query of each search that `{asked:ID}` may name in this reply. */
  readonly names: ReadonlyMap<number, string>;
  /** The query of every search this conversation has started, this run's too; null where that is not known. */
  readonly searches: readonly (string | null)[] | null;
  /** How many shops each of those searches has, where it is the same of every one and of all together. */
  readonly shops: () => number | null;
  /** One of those searches whose counts a reply may show; which one is all the same where `shops` is a number. */
  readonly counted: number | null;
  /** The stored titles of the listings that those searches found. */
  readonly titles: () => readonly string[];
}

export interface Verified {
  /** The text to store. */
  readonly reply: string;
  /** What the check is asked about: as long, with letters for each count word that is right. */
  readonly checked: string;
}

/** A run with no white space, or a placeholder. Two that touch have no space between them. */
interface Token {
  readonly text: string;
  readonly ref: ChatReferenceKind | null;
  readonly id: number;
  readonly at: number;
  readonly end: number;
}

function tokensOf(text: string): Token[] {
  let from = 0;
  return partsOf(text).flatMap((part): Token[] => {
    const at = from;
    if ('ref' in part) {
      from += `{${part.ref}:${part.id}}`.length;
      return [{ text: '', ref: part.ref, id: part.id, at, end: from }];
    }
    from += part.text.length;
    return [...part.text.matchAll(/\S+/g)].map((m) => {
      const start = at + m.index;
      return { text: m[0], ref: null, id: 0, at: start, end: start + m[0].length };
    });
  });
}

const OPENING = '["\'“‘«(\\[]*';
const CLOSING = '["\'”’»)\\].,;:!?]*';
const OPENS = new RegExp(`^${OPENING}$`);
const CLOSES = new RegExp(`^(?:['’]s)?${CLOSING}$`);

/** Capitals, then a digit, then capitals, digits and hyphens. */
const MODEL = new RegExp(
  `^${OPENING}([A-Z]{1,4}-?[0-9](?:[A-Z0-9-]*[A-Z0-9])?)(?:['’]s)?${CLOSING}$`,
);
const CODES: ReadonlySet<string> = new Set(MINOR_UNIT_CURRENCIES);

/** The model number a word is. With a currency's code at either end it is an amount ("CAD900"). */
function modelIn(word: string): string | null {
  const model = MODEL.exec(word)?.[1] ?? '';
  const head = /^[A-Z]*/.exec(model)?.[0] ?? '';
  const tail = /[A-Z]*$/.exec(model)?.[0] ?? '';
  return model === '' || CODES.has(head) || CODES.has(tail) ? null : model;
}
const modelsOf = (texts: readonly string[]) =>
  new Set(texts.flatMap((text) => text.match(/\S+/g) ?? []).flatMap((word) => modelIn(word) ?? []));

/** Words that make an amount of what they stand beside, with those of the check's lists. */
const AMOUNT =
  /^(?:dollars?|pounds?|euros?|cents?|pence|quid|bucks?|us|canadian|american|australian|grand|per|percent|pct|k|m|mil|mio|minus|negative|times|x|off)$/i;
const UNIT =
  /^(?:mm|cm|m|km|ft|inch(?:es)?|g|kg|mg|lbs?|oz|ml|l|lit(?:er|re)s?|w|kw|watts?|v|volts?|hz|khz|mhz|ghz|mah|wh|kb|mb|gb|tb|seconds?|minutes?|hours?|days?|weeks?|months?|years?|stars?|points?)$/i;
/** The letters of a word nearest to what it stands beside. */
const near = (word: string, step: number) =>
  (word.match(/\p{L}+/gu) ?? []).at(step > 0 ? 0 : -1) ?? '';
const isAmount = (word: string, step: number) =>
  AMOUNT.test(near(word, step)) ||
  (['before', 'after'] as const).some((s) => changesNumber(word, s) || changesBareNumber(word, s));

const ENDS_SENTENCE = /[.!?]["'”’»)\]]*$/;
const LETTER_OR_NUMBER = /[\p{L}\p{N}]/u;
const PRICES: ReadonlySet<ChatReferenceKind | null> = new Set(['price', 'headline']);
const FIGURES: ReadonlySet<ChatReferenceKind | null> = new Set([
  ...(['price', 'headline', 'asked', 'shops', 'qualified', 'found'] as const),
]);

function reading(text: string) {
  const tokens = tokensOf(text);
  /** Whether a sentence or a line ends between a token and the next. */
  const parted = (i: number) => {
    const [a, b] = [tokens[i], tokens[i + 1]];
    if (a === undefined || b === undefined) return true;
    if (text.slice(a.end, b.at).includes('\n')) return true;
    return a.end < b.at && a.ref === null && ENDS_SENTENCE.test(a.text);
  };
  const touching = (i: number) => tokens[i] !== undefined && tokens[i]?.end === tokens[i + 1]?.at;

  /** Whether nothing beside these tokens makes an amount of them, or could be read on into them. */
  function clear(first: number, last: number, unit: boolean): boolean {
    if (touching(first - 1) || touching(last)) return false;
    for (const step of [-1, 1]) {
      let mark = false;
      for (let i = step < 0 ? first : last; ; i += step) {
        if (parted(step < 0 ? i - 1 : i)) break;
        const [here, next] = [tokens[i], tokens[i + step]];
        if (here === undefined || next === undefined) break;
        const edge = step < 0 ? (next.ref === null ? next.text.at(-1) : '') : here.text.at(-1);
        mark ||= edge !== undefined && edge !== '' && !LETTER_OR_NUMBER.test(edge);
        if (PRICES.has(next.ref)) return false;
        if (next.ref !== null) {
          if (!mark && FIGURES.has(next.ref)) return false;
          break;
        }
        if (!LETTER_OR_NUMBER.test(next.text)) continue;
        if (isAmount(next.text, step)) return false;
        if (unit && step > 0 && UNIT.test(near(next.text, step))) return false;
        break;
      }
    }
    return true;
  }
  return { tokens, parted, clear };
}

/** Where a text holds these words as one run, by its tokens. */
function runsOf(text: string, tokens: readonly Token[], words: string) {
  const many = words.split(' ').length;
  return tokens.flatMap((first, i) => {
    const last = tokens[i + many - 1];
    if (last === undefined) return [];
    const run = text.slice(first.at, last.end);
    const at = run.indexOf(words);
    if (at < 0 || !OPENS.test(run.slice(0, at)) || !CLOSES.test(run.slice(at + words.length)))
      return [];
    return [{ i, last: i + many - 1, at: first.at + at, end: first.at + at + words.length }];
  });
}

/** Whether each number in a name is a model's, or stands bare between two words of a name ("Sound 7 Pro"). */
function holdsNumbers(name: string): boolean {
  const words = name.split(' ');
  const named = (w = '', step: number) =>
    /^[A-Z][A-Za-z]*$/.test(w) && !isAmount(w, step) && !UNIT.test(w);
  return words.every((w, i) => {
    if (!bearsNumber(w) || modelIn(w) !== null) return true;
    return /^[0-9]+$/.test(w) && named(words[i - 1], -1) && named(words[i + 1], 1);
  });
}

/** Words that `{asked:ID}` may stand for, wherever a reply holds them as one run. */
interface Name {
  readonly id: number;
  readonly words: string;
}

/** Whole names with a bare number in them, the longest first. */
function wholeNames({ typed, names }: Behind): Name[] {
  return [...names]
    .filter(([, name]) => name.split(' ').some((w) => bearsNumber(w) && modelIn(w) === null))
    .filter(([, name]) => holdsNumbers(name))
    .filter(([, name]) => typed.some((m) => runsOf(m, tokensOf(m), name).length > 0))
    .sort(([, a], [, b]) => b.length - a.length)
    .map(([id, words]) => ({ id, words }));
}

/**
 * The last words of each name that ends in its one number or in words after it, from every word up to that
 * number. The longest come first; of two searches with the same, the one with the shorter name, then the newer.
 */
function modelNames(text: string, { typed, names, titles }: Behind): Name[] {
  const asked = modelsOf(typed);
  const own = [...names].flatMap(([id, name]) => {
    const words = name.split(' ');
    const [at, ...more] = words.flatMap((w, i) => (bearsNumber(w) ? [i] : []));
    const model = words[at ?? -1] ?? '';
    const one = at !== undefined && more.length === 0 && modelIn(model) === model;
    return one && asked.has(model) && text.includes(model) ? [{ id, words, at, model }] : [];
  });
  if (own.length === 0) return [];
  const found = modelsOf(titles());
  return own
    .filter(({ model }) => found.has(model))
    .flatMap(({ id, words, at }) =>
      words.slice(0, at + 1).map((_, from) => ({ id, from, many: words.length - from, words })),
    )
    .sort((a, b) => b.many - a.many || a.from - b.from || b.id - a.id)
    .map(({ id, from, words }) => ({ id, words: words.slice(from).join(' ') }));
}

const SMALL = [
  ...['two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'],
  ...['thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'],
];
const VALUE = new Map(
  SMALL.flatMap((w, i) => [w, `${w[0]?.toUpperCase()}${w.slice(1)}`].map((s) => [s, i + 2])),
);
/** Without one of these there is nothing to verify. */
const HOLDS_NUMBER = new RegExp(`[0-9]|${SMALL.join('|')}`, 'i');

/** The text with `{shops:ID}` for "two shops" after "from" or "each of" and before a mark. */
function withShops(text: string, { shops, counted }: Behind): string {
  if (counted === null) return text;
  const { tokens, clear, parted } = reading(text);
  const word = (i: number) => (tokens[i]?.ref === null ? tokens[i].text : '');
  let out = text;
  for (let i = tokens.length - 2; i > 0; i--) {
    const [n, noun] = [tokens[i], tokens[i + 1]];
    const count = VALUE.get(word(i));
    if (count === undefined || n === undefined || noun === undefined) continue;
    if (!/^shops[.,;:!?)]+$/.test(word(i + 1)) || parted(i - 1) || parted(i)) continue;
    const each = /^of$/i.test(word(i - 1)) && !parted(i - 2) && /^each$/i.test(word(i - 2));
    if (!each && !/^from$/i.test(word(i - 1))) continue;
    if (!clear(i - 1, i + 1, false) || shops() !== count) continue;
    out = `${out.slice(0, n.at)}{shops:${counted}}${out.slice(noun.at + 'shops'.length)}`;
  }
  return out;
}

/** The text with placeholders for the names and the counts of shops that code has verified. */
function withPlaceholders(text: string, behind: Behind): string {
  let out = text;
  for (const { id, words } of [...wholeNames(behind), ...modelNames(text, behind)]) {
    if (!out.includes(words)) continue;
    const { tokens, clear } = reading(out);
    for (const { i, last, at, end } of runsOf(out, tokens, words).reverse()) {
      if (clear(i, last, true)) out = `${out.slice(0, at)}{asked:${id}}${out.slice(end)}`;
    }
  }
  out = withShops(out, behind);
  // A placeholder can be longer than what it stands for: none is put in where the store would cut the text.
  return storable(out) === out ? out : text;
}

/**
 * The sentences in which a number is that of all searches, from their first word to the mark after them.
 * Closed: what a sentence of any other form says ("I ran two searches for {asked:12}.") code cannot tell.
 */
const [SO_FAR, I_HAVE] = [
  '(?:(?:So far|In this (?:chat|conversation)|In all|Altogether),? )?',
  "I(?:['’]ve| have)?(?: now| so far)? ",
];
const IN_ALL = '(?: so far| in this (?:chat|conversation)| in all';
const RAN = new RegExp(
  `^(${SO_FAR}${I_HAVE}(?:run|ran|made|did|done) )([a-z]+) searches${IN_ALL}| for you)?[.:;!](?=\\s|$)`,
);
const SEARCHED_FOR = new RegExp(
  `^(${SO_FAR}${I_HAVE}(?:run searches|ran searches|searched) for )([a-z]+) (?:ideas|things)${IN_ALL})?[.:;!](?=\\s|$)`,
);
const VERB = /^(?:are|were|have|had|do|did|came|gave|found|returned|showed)$/;

const KIND_OF = {
  ...{
    listing: 'listing',
    store: 'listing',
    price: 'listing',
    watch: 'watch',
    proposal: 'proposal',
  },
  ...{ headline: 'search', asked: 'search', shops: 'search', qualified: 'search', found: 'search' },
} as const satisfies Record<ChatReferenceKind, string>;

export function verified(text: string, behind: Behind): Verified {
  const { typed, searches } = behind;
  const asWritten = { reply: text, checked: text };
  if (typed.length === 0 || !HOLDS_NUMBER.test(text)) return asWritten;
  // What does not show could stand between a number and its price, or turn how it is read.
  if (unmarked(text) !== text) return asWritten;
  const reply = withPlaceholders(text, behind);
  const { tokens, parted, clear } = reading(reply);
  const word = (i: number) => (tokens[i]?.ref === null ? tokens[i].text : '');

  /** Whether the paragraph named just so many different things before this, of each kind it named. */
  function namedBefore(i: number, count: number): boolean {
    const from = reply.lastIndexOf('\n', tokens[i]?.at) + 1;
    const ids = new Map<string, Set<number>>();
    for (const { ref, id, at } of tokens.slice(0, i)) {
      if (ref === null || at < from) continue;
      const kind = KIND_OF[ref];
      ids.set(kind, (ids.get(kind) ?? new Set()).add(id));
    }
    return ids.size > 0 && [...ids.values()].every((of) => of.size === count);
  }

  /** Whether the sentence this word stands in is of that form, with the number in this place. */
  function isIn(form: RegExp, i: number): boolean {
    let first = i;
    while (!parted(first - 1)) first -= 1;
    const from = tokens[first]?.at ?? 0;
    const [, before = '', number = ''] = form.exec(reply.slice(from)) ?? [];
    return number !== '' && from + before.length === tokens[i]?.at;
  }

  /** Whether this word is a number, and right. */
  function isCount(i: number): boolean {
    const [, said = '', closed = ''] = /^([A-Za-z]+)([.,;:!?)]*)$/.exec(word(i)) ?? [];
    const count = VALUE.get(said);
    if (count === undefined) return false;
    if (count === searches?.length && closed === '') {
      const noun = word(i + 1);
      if (/^searches/.test(noun) && isIn(RAN, i)) return clear(i, i + 1, false);
      const each = new Set(searches.map((q) => q?.trim().toLowerCase())).size === count;
      if (/^(?:ideas|things)/.test(noun) && each && isIn(SEARCHED_FOR, i)) {
        return clear(i, i + 1, false);
      }
    }
    if (parted(i - 1) || !/^(?:those|these)$/i.test(word(i - 1))) return false;
    const verb = !parted(i) && VERB.test(word(i + 1).replace(/[.,;:!?)]*$/, ''));
    return (closed !== '' || verb) && clear(i - 1, i, false) && namedBefore(i - 1, count);
  }

  let checked = reply;
  for (const [i, { at }] of tokens.entries()) {
    if (!isCount(i)) continue;
    const { length } = /^[A-Za-z]+/.exec(word(i))?.[0] ?? '';
    checked = checked.slice(0, at) + 'n'.repeat(length) + checked.slice(at + length);
  }
  return { reply, checked };
}
