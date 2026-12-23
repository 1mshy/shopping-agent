// What a reply the check refused is sent back with (S§5.7 "Chat run"), once a run: a fixed sentence
// for the rule that refused it, which names the placeholder to use. It holds no word of the reply, no
// figure of a tool's and nothing the person typed.
import type { ReplyFault } from './reply.ts';
import { NO_NAME } from './slots.ts';

const COUNTS =
  'A count stands only as its placeholder, which shows the number and its noun: {shops:ID} the shops a search read, {qualified:ID} those that qualified, {found:ID} the listings it found. Leave out the sentence that gives any other count, and never put a vague word in its place.';

const RULES: Record<ReplyFault, string> = {
  number: `It holds a digit outside a placeholder: often one in a product's name or model, or the number of a search. Take every one out. Name what was searched only as {asked:ID} with the id of its search, or, where the result of that search has no such placeholder, say ${NO_NAME}. Name a listing as {listing:ID}, a price as {price:ID}, and give no search a number. ${COUNTS}`,
  number_word: `It holds a number written as a word: often how many things you just named, or how many are left of them, or how many searches you made. Take every one out: write "all of them", "each" or "the others" there, with no number. ${COUNTS}`,
  currency_or_percent:
    'It holds a currency or percent sign. Name a price as {price:ID} and leave out any other amount.',
  price_touched:
    'A letter, a sign or a hyphen stands against a placeholder that shows a figure or a name, such as {price:ID} or {asked:ID}. Put a space or a stop there.',
  brace:
    'It holds a curly brace that is no placeholder. Use only {listing:ID}, {store:ID}, {price:ID}, {headline:ID}, {watch:ID}, {proposal:ID}, {asked:ID}, {shops:ID}, {qualified:ID} and {found:ID}, each with an id you were given.',
  unknown_id: `It names an id that no tool result or earlier reply gave, or a placeholder that the search does not offer. Use {listing:ID} and {price:ID} only with ids you were given, and {asked:ID} only where the result of that search has it; elsewhere say ${NO_NAME}.`,
  too_many_references:
    'It holds too many placeholders. Name fewer listings, each once, as {listing:ID}.',
};

export const sendBackWords = (fault: ReplyFault): string =>
  `Written by code, not by the person: your reply was not shown to them. ${RULES[fault]} Write the whole reply again with nothing else changed, and do not put the figure another way. Do not mention this.`;
