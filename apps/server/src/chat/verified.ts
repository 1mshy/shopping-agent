// What a writing may say in its own words that the check (reply.ts) would refuse (S§5.7 "Chat run"): a
// model number the person typed, and a small count that code has counted itself. A live run lost 32 of
// 356 replies over such names and counts, most of them as typed or right (P2-8d-f2).
//
// Nothing is relaxed in the check. Code verifies a token against stored rows, and asks the check about
// the text with letters in that token's place (`checked`), each as long as it was. The person reads the
// text itself (`reply`), so what stands there is what they typed, to the character, or a count of code's.
//
//   a model number   "ZX100": a word the person typed in this conversation, that is also a word of the
//                    query of a search `{asked:ID}` may name, and is built as a model number.
//   a whole name     "Acme Sound 7 Pro": a bare number is never let stand. Where the reply holds the whole
//                    query of such a search, typed by the person in one run, `{asked:ID}` is put there. Not
//                    for "iPhone 15": a number at its end is read with what follows ("iPhone 15 left").
//   a count          of the searches of this conversation; of its shops, where every search has as many;
//                    of what the paragraph has named by placeholder so far ("those two").
//
// None is verified beside a price, a currency or a scale, against a placeholder, or in a text that holds
// anything unseen. A right count can still stand in a wrong sentence, as `{shops:12}` can.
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
}

export interface Verified {
  /** The text to store. */
  readonly reply: string;
  /** What the check is asked about: as long, with letters for what was verified. */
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
  `^(${OPENING})([A-Z]{1,4}-?[0-9](?:[A-Z0-9-]*[A-Z0-9])?)(?:['’]s)?${CLOSING}$`,
);
const CODES: ReadonlySet<string> = new Set(MINOR_UNIT_CURRENCIES);
/**
 * Capitals that make an amount of the digits after them, a limit, a date or a count, and no model: "R900"
 * is a price in rand. So "K380" and "P30" are left to the check too, which has the reply name its search.
 */
const NO_MODEL: ReadonlySet<string> = new Set(
  [
    'X B D E F G K L N P Q R BS BTC CENT BUCK DH EURO FR FT GS KC KM KR LE MK NIS QR RF RM RP RS SR TK TL TT USDT ZK',
    'AU CA HK MX NT NZ SG US AT BY COST FOR FROM IN JUST LESS MAX MIN NO NOW OFF ON ONLY OVER PAY SAVE TO TOP UP WAS',
    'AM PM H FY DAY WEEK YEAR YR AGE NR PCS PCT QTY MON TUE WED THU FRI SAT SUN',
    'JAN FEB MAR APR MAY JUN JUNE JUL JULY AUG SEP SEPT OCT NOV DEC',
  ].flatMap((words) => words.split(' ')),
);

/** The model number a word is, with where it begins in it. */
function modelIn(word: string): { readonly model: string; readonly at: number } | null {
  const [, before = '', model = ''] = MODEL.exec(word) ?? [];
  const head = /^[A-Z]*/.exec(model)?.[0] ?? '';
  const tail = /[A-Z]*$/.exec(model)?.[0] ?? '';
  if (model === '' || CODES.has(head) || NO_MODEL.has(head) || CODES.has(tail)) return null;
  return { model, at: before.length };
}
const modelsOf = (text: string) =>
  new Set((text.match(/\S+/g) ?? []).flatMap((word) => modelIn(word)?.model ?? []));

/** Words that make an amount of what they stand beside, with those of the check's lists. */
const AMOUNT =
  /^(?:dollars?|pounds?|euros?|cents?|pence|quid|bucks?|us|canadian|american|australian|grand|per|percent|pct|k|m|mil|mio|minus|negative|times|x|off)$/i;
const UNIT =
  /^(?:mm|cm|m|km|ft|inch(?:es)?|g|kg|mg|lbs?|oz|ml|l|lit(?:er|re)s?|w|kw|watts?|v|volts?|hz|khz|mhz|ghz|mah|wh|kb|mb|gb|tb|seconds?|minutes?|hours?|days?|weeks?|months?|years?|stars?|points?)$/i;
/** Words that make a rate or a time of a count before them ("three searches a day"). */
const RATE = /^(?:an?|each|every|daily|weekly|ago|apiece)$/i;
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
        if (!unit && !mark && step > 0 && RATE.test(near(next.text, step))) return false;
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

/** The text with `{asked:ID}` for each whole name that holds a bare number. */
function withNames(text: string, { typed, names }: Behind): string {
  let out = text;
  const whole = [...names]
    .filter(([, name]) => name.split(' ').some((w) => bearsNumber(w) && modelIn(w) === null))
    .filter(([, name]) => holdsNumbers(name))
    .filter(([, name]) => typed.some((m) => runsOf(m, tokensOf(m), name).length > 0))
    .sort(([, a], [, b]) => b.length - a.length);
  for (const [id, name] of whole) {
    const { tokens, clear } = reading(out);
    for (const { i, last, at, end } of runsOf(out, tokens, name).reverse()) {
      if (clear(i, last, true)) out = `${out.slice(0, at)}{asked:${id}}${out.slice(end)}`;
    }
  }
  return storable(out) === out ? out : text;
}

const SMALL = [
  ...['two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'],
  ...['thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'],
];
const VALUE = new Map(
  SMALL.flatMap((w, i) => [w, `${w[0]?.toUpperCase()}${w.slice(1)}`].map((s) => [s, i + 2])),
);
/** What may stand before the number of all searches: with "more" or "another" it is not that number. */
const BEFORE_ALL = /^(?:run|ran|made|did|done|the|these|those|my|all|of|in)$/i;
const VERB = /^(?:are|were|have|had|do|did|came|gave|found|returned|showed)$/;
const STARTS_AFTER = /[:;]$/;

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
  // What does not show could stand between a number and its price, or turn how it is read.
  if (unmarked(text) !== text) return { reply: text, checked: text };
  const reply = withNames(text, behind);
  const { tokens, parted, clear } = reading(reply);
  const { typed, names, searches } = behind;
  const word = (i: number) => (tokens[i]?.ref === null ? tokens[i].text : '');
  const queried = new Set([...names.values()].flatMap((q) => [...modelsOf(q)]));
  const models = new Set(typed.flatMap((m) => [...modelsOf(m)]).filter((m) => queried.has(m)));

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

  function isCount(i: number): boolean {
    const [, said = '', closed = ''] = /^([A-Za-z]+)([.,;:!?)]*)$/.exec(word(i)) ?? [];
    const count = VALUE.get(said);
    if (count === undefined) return false;
    // The words of one line and sentence: none is read on over its end.
    const before = parted(i - 1) ? '' : word(i - 1).toLowerCase();
    const second = parted(i - 2) ? '' : word(i - 2).toLowerCase();
    const starts = before === '' ? parted(i - 1) : STARTS_AFTER.test(before);
    if (closed === '') {
      if (parted(i)) return false;
      const [, noun = '', stop = ''] = /^([a-z]+)([.,;:!?)]*)$/.exec(word(i + 1)) ?? [];
      const all = count === searches?.length;
      if (noun === 'searches' && all && (starts || BEFORE_ALL.test(before))) {
        return clear(i, i + 1, false);
      }
      if (/^(?:ideas|things)$/.test(noun) && all && before === 'for') {
        const each = new Set(searches?.map((q) => q?.trim().toLowerCase())).size === count;
        return each && /^search(?:es|ed)$/.test(second) && clear(i - 2, i + 1, false);
      }
      if (noun === 'shops' && stop !== '' && /^(?:from|at|of)$/.test(before)) {
        return clear(i - 1, i + 1, false) && behind.shops() === count;
      }
      if (!VERB.test(noun)) return false;
    }
    const first = before === 'first' && second === 'the' ? i - 2 : i - 1;
    if (first === i - 1 && !/^(?:those|these|the)$/.test(before)) return false;
    return clear(first, i, false) && namedBefore(first, count);
  }

  let checked = reply;
  const cover = (at: number, length: number) => {
    checked = checked.slice(0, at) + 'n'.repeat(length) + checked.slice(at + length);
  };
  for (const [i, { at, ref, text: run }] of tokens.entries()) {
    if (ref !== null) continue;
    const found = modelIn(run);
    if (found !== null && models.has(found.model)) {
      if (clear(i, i, true)) cover(at + found.at, found.model.length);
    } else if (isCount(i)) cover(at, /^[A-Za-z]+/.exec(run)?.[0].length ?? 0);
  }
  return { reply, checked };
}
