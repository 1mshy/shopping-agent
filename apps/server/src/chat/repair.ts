// What a reply the check refused is sent back with (S§5.7 "Chat run"), once a run: a fixed sentence for
// each rule it broke, all of them at once, since there is no second repair: a fault that was not named
// lost half of the replies that were lost (live, P2-8d-f1). It names the placeholder to use, which
// searches of this conversation can be named, each with its query, and the number words that were
// found, as the check's own list has them (reply.ts). It holds no character of the reply, which only
// decides which searches come first, nothing taken from a tool's result, and of the conversation's words
// only those queries, as quoted data, whoever chose their words: told of bare ids, a model could not tell
// which was which product once the search had left what it is sent (live, P2-8d-f2: none of 14 such
// names was mended).
import { quotedData } from '@agentic-dasher/agent';
import { partsOf, type ReplyFault, type ReplyFaults, replyFaults, seen } from './reply.ts';
import { NO_NAME } from './slots.ts';

/** A search that `{asked:ID}` may name, and its query, which that placeholder shows (slots.ts). */
export interface Nameable {
  readonly id: number;
  readonly query: string;
}

/** What a refused reply is told of: its faults, and the searches that may be named. */
export interface Broken extends ReplyFaults {
  /** The reply, as it was checked. */
  readonly text: string;
  readonly asked: readonly Nameable[];
}

/** Searches it names: a long conversation has many. */
const ASKED_SHOWN = 20;
/** Characters of a query it shows. */
const QUERY_SHOWN = 80;

const NOTHING = {
  ...{ listing: new Set<number>(), search: new Set<number>(), watch: new Set<number>() },
  ...{ proposal: new Set<number>(), asked: new Set<number>(), counted: new Set<number>() },
};
/** The numbers in a text, as it is read: "100" of "ZX100". */
const numbersOf = (text: string) =>
  new Set(
    seen(text)
      .normalize('NFKC')
      .match(/\p{N}+/gu),
  );

/**
 * Whether the reply may hold this search's name in words: it has a number of the query's, in digits or
 * as a word. That is enough to list a search first, and no judgement of what the reply speaks of.
 */
function mayStandIn({ text, numberWords }: Broken): (search: Nameable) => boolean {
  const words = partsOf(text).map((part) => ('text' in part ? part.text : ' '));
  const written = numbersOf(words.join('\n'));
  return ({ query }) =>
    [...numbersOf(query)].some((n) => written.has(n)) ||
    replyFaults(query, NOTHING).numberWords.some((w) => numberWords.includes(w));
}

const RULES: Record<ReplyFault, (broken: Broken) => string> = {
  brace: ({ asked }) =>
    `It holds a curly brace that is no placeholder. Use only {listing:ID}, {store:ID}, {price:ID}, {headline:ID}, {watch:ID}, {proposal:ID}, ${asked.length === 0 ? '' : '{asked:ID}, '}{shops:ID}, {qualified:ID} and {found:ID}, each with an id you were given.`,
  number: (broken) =>
    `It holds a digit outside a placeholder: often one in a product's name or model, the number of a search, or the number of a list item. Take every one out. ${names(broken)} Name a listing as {listing:ID}, a price as {price:ID}, and give no search a number.`,
  currency_or_percent: () =>
    'It holds a currency or percent sign. Name a price as {price:ID} and leave out any other amount.',
  number_word: ({ numberWords, asked }) =>
    `It holds a number written as a word (${numberWords.map((w) => `"${w}"`).join(', ')}): often how many things you just named, or how many are left of them, or how many searches you made. Take every one out: write "all of them", "each" or "the others" there, with no number. ${searches(asked.length > 0)} ${THOSE}`,
  price_touched: () =>
    'A letter, a sign or a hyphen stands against a placeholder that shows a figure or a name, such as {price:ID} or {asked:ID}. Put a space or a stop there.',
  unknown_id: () =>
    'It names an id that no tool result or earlier reply gave, or a placeholder that the search does not offer. Use {listing:ID} and {price:ID} only with ids you were given.',
  too_many_references: () =>
    'It holds too many placeholders. Name fewer listings, each once, as {listing:ID}.',
};

/** The count that rewrites repeated most (live, P2-8d-f2: 10 of 21, against 10 of 103 of all others). */
const searches = (some: boolean) =>
  `Do not say how many searches you made: where you did, name them one after another, each as ${some ? 'its {asked:ID}, or as what kind of product it was for where it has none' : 'what kind of product it was for'}, with no number and no total.`;
const THOSE = 'Say "those" with no number after it, and "other shops" with no number before it.';
/** Told how to speak of its searches, it is not also told to leave that sentence out. */
const counts = (besides: string) =>
  `A count stands only as its placeholder, which shows the number and its noun: {shops:ID} the shops a search read, {qualified:ID} those that qualified, {found:ID} the listings it found. Leave out the sentence that gives a count of anything ${besides}, and never put a vague word in its place.`;
const TITLES =
  'Do not repeat a number from a title: name the listing as {listing:ID}, or leave that out.';

/**
 * What `{asked:ID}` stands for. A long query is cut after a whole word, and said to be cut: a part of
 * "ZX12345" would be another model's name. Null where its first word is too long: such a search is not listed.
 */
function shownOf(query: string): string | null {
  const whole = query.trim();
  const start = [...whole].slice(0, QUERY_SHOWN + 1);
  if (start.length <= QUERY_SHOWN) return quotedData('query', whole.toWellFormed());
  const words = start.join('').match(/^.*\s/su)?.[0].trimEnd();
  return words === undefined
    ? null
    : `what begins with ${quotedData('query', words.toWellFormed())}`;
}

/**
 * How a search may be named here. Only what is offered: told of `{asked:ID}` alone, a model used it where
 * it is not. First those whose name may stand in the reply, the newest of them where they are too many,
 * then the newest others.
 */
function names(broken: Broken): string {
  const { asked } = broken;
  if (asked.length === 0) return `No search here can be named as {asked:ID}: say ${NO_NAME}.`;
  const oldestFirst = asked.toSorted((a, b) => a.id - b.id);
  const first = oldestFirst.filter(mayStandIn(broken)).slice(-ASKED_SHOWN);
  const others = oldestFirst.filter((search) => !first.includes(search));
  const newest = others.slice(Math.max(0, first.length + others.length - ASKED_SHOWN));
  const each = [...first, ...newest].map(({ id, query }) => `{asked:${id}} for ${shownOf(query)}`);
  return `Where you name exactly what a search was for, write it only as its placeholder, in a closing too: ${each.join(', ')}; for any other search say ${NO_NAME}.`;
}

export function sendBackWords(given: Broken): string {
  const broken = { ...given, asked: given.asked.filter(({ query }) => shownOf(query) !== null) };
  const has = (...faults: ReplyFault[]) => faults.some((f) => broken.faults.includes(f));
  const besides = has('number_word') ? 'but these and your searches' : 'else';
  const told = [
    ...broken.faults.map((fault) => RULES[fault](broken)),
    ...(has('number', 'number_word') ? [counts(besides), TITLES] : []),
    // The rule for a digit says the names itself.
    ...(has('number_word', 'unknown_id') && !has('number') ? [names(broken)] : []),
  ];
  return `Written by code, not by the person: your reply was not shown to them. ${told.join(' ')} Write the whole reply again and change only the sentences that hold a fault; do not put the figure another way. Do not mention this.`;
}
