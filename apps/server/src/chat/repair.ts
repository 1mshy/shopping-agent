// What a reply the check refused is sent back with (S§5.7 "Chat run"), once a run: a fixed sentence for
// each rule it broke, all of them at once, since there is no second repair: a fault that was not named
// lost half of the replies that were lost (live, P2-8d-f1). It names the placeholder to use, which
// searches of this conversation can be named, and the number words that were found, as the check's own
// list has them (reply.ts). It holds no character of the reply, no figure of a tool's and nothing the
// person typed.
import type { ReplyFault, ReplyFaults } from './reply.ts';
import { NO_NAME } from './slots.ts';

/** What a refused reply is told of: its faults, and the searches that `{asked:ID}` may name. */
export interface Broken extends ReplyFaults {
  readonly asked: readonly number[];
}

/** Searches it names, the newest: a long conversation has many. */
const ASKED_SHOWN = 20;

const RULES: Record<ReplyFault, (broken: Broken) => string> = {
  brace: ({ asked }) =>
    `It holds a curly brace that is no placeholder. Use only {listing:ID}, {store:ID}, {price:ID}, {headline:ID}, {watch:ID}, {proposal:ID}, ${asked.length === 0 ? '' : '{asked:ID}, '}{shops:ID}, {qualified:ID} and {found:ID}, each with an id you were given.`,
  number: () =>
    "It holds a digit outside a placeholder: often one in a product's name or model, or the number of a search. Take every one out. Name a listing as {listing:ID}, a price as {price:ID}, and give no search a number.",
  currency_or_percent: () =>
    'It holds a currency or percent sign. Name a price as {price:ID} and leave out any other amount.',
  number_word: ({ numberWords }) =>
    `It holds a number written as a word (${numberWords.map((w) => `"${w}"`).join(', ')}): often how many things you just named, or how many are left of them, or how many searches you made. Take every one out: write "all of them", "each" or "the others" there, with no number.`,
  price_touched: () =>
    'A letter, a sign or a hyphen stands against a placeholder that shows a figure or a name, such as {price:ID} or {asked:ID}. Put a space or a stop there.',
  unknown_id: () =>
    'It names an id that no tool result or earlier reply gave, or a placeholder that the search does not offer. Use {listing:ID} and {price:ID} only with ids you were given.',
  too_many_references: () =>
    'It holds too many placeholders. Name fewer listings, each once, as {listing:ID}.',
};

const COUNTS =
  'A count stands only as its placeholder, which shows the number and its noun: {shops:ID} the shops a search read, {qualified:ID} those that qualified, {found:ID} the listings it found. Leave out the sentence that gives any other count, and never put a vague word in its place.';
const TITLES =
  'Do not repeat a number from a title: name the listing as {listing:ID}, or leave that out.';

/** How a search may be named here. Only what is offered: told of `{asked:ID}` alone, a model used it where it is not. */
function names(asked: readonly number[]): string {
  if (asked.length === 0) return `No search here can be named as {asked:ID}: say ${NO_NAME}.`;
  const newest = asked.toSorted((a, b) => a - b).slice(-ASKED_SHOWN);
  return `Name what was searched only as ${newest.map((id) => `{asked:${id}}`).join(', ')}, each with its own search; for any other search say ${NO_NAME}.`;
}

export function sendBackWords(broken: Broken): string {
  const has = (...faults: ReplyFault[]) => faults.some((f) => broken.faults.includes(f));
  const told = [
    ...broken.faults.map((fault) => RULES[fault](broken)),
    ...(has('number', 'number_word') ? [COUNTS, TITLES] : []),
    ...(has('number', 'unknown_id') ? [names(broken.asked)] : []),
  ];
  return `Written by code, not by the person: your reply was not shown to them. ${told.join(' ')} Write the whole reply again with nothing else changed, and do not put the figure another way. Do not mention this.`;
}
