// What the placeholders of a search show (S§5.7 "Chat run"), each from the search's own stored row:
//
//   {asked:12}      what search 12 looked for: its query
//   {shops:12}      stores whose pages it finished reading
//   {qualified:12}  stores with an offer that qualified for its headline
//   {found:12}      listings in its result, those set apart too
//
// The model wrote the query, and the view shows it as what was searched, which is true whoever chose
// its words. Where a word of it is what the reply check would refuse as a number in plain text, and the
// person had not typed that word in this conversation when the search was started, the view says beside
// it that the assistant chose the words (`chosenByChat`): the owner's condition for showing such a name
// at all (2026-12-25, P2-8d-f26; before, none was shown). It is asked of the messages before the search,
// so a person who repeats the name later does not take the label off what stands there already.
//
// Nothing is shown of a query that holds a currency or percent sign or a brace, since a part of it
// would name another search ("Acme" of "Acme ZX200"), and `{asked:12}` is refused as an id no tool
// gave. A word is a run with no white space, less the quotes, brackets and closing punctuation at its
// ends and a closing 's; two are the same after compatibility forms are undone, in lower case. Whether
// it bears a number is asked before that too, which makes letters of "Ⅸ". Any other mark is part of
// the word, so "-900", ".900" and "900+" are not "900". Nor is a query shown where something beside a
// number, whoever chose that number, would change it and was not typed: a mark alone ("- 900"), a word
// with a sign on that side ("kettle- 900"), a word of the check's lists of scales, currencies and minus
// ("900 万"), and beside one with no letter in it a word of a short Latin list or a currency's code
// ("900 k", "minus 900", "CAD 900"). A mark on such a word or in it takes it off no list ("900 k/",
// "900 CAD/unit").
//
// What this cannot see: a number the person did type and the model put into the query ("Acme ZX100
// under 900"), two of them side by side that read as a third ("Acme 1 299"), a word beside one that is
// on none of those lists ("900 plus", "900 pounds"), a number in the words of a language other than
// English, and typed words in another order.
import type { SearchRunView } from '../search/types.ts';
import {
  bearsNumber,
  bearsSign,
  changesBareNumber,
  changesNumber,
  type KnownIds,
  type ReplyFault,
  replacing,
  replyFault,
  seen,
  storable,
  unmarked,
} from './reply.ts';
import type { StoredMessage } from './store.ts';
import { readableRows } from './stored.ts';

/** What a reply calls a search whose name it may not show. */
export const NO_NAME = '"my search", or what kind of product it was for, with no number';

/**
 * What the last writing of a reply says where it names such a search all the same: a repair cannot
 * follow it, and refusing the whole reply lost what else it said. Code writes it into the reply and the
 * reply is stored so: a stored `{asked:12}` would be filled with the query itself.
 */
export const UNNAMED = "something whose name can't be shown here";

/** The searches a reply may speak of, and may not name: this conversation's, with no name to show. */
export const unnamedOf = (known: KnownIds, isOurs: (searchId: number) => boolean) =>
  [...known.search].filter((id) => isOurs(id) && !known.asked.has(id));

/**
 * The last writing as it is stored, and why it cannot be shown, if it cannot. It is checked twice. First
 * as the model wrote it, as if each such search could be named: the fixed words begin and end with a
 * letter, and would take what stands against them for a part of a word ("nine{asked:12}"). Then as it is
 * stored: the words are longer than the placeholder, so storing may cut it, and stand as letters against
 * a figure's placeholder. `read` gives the text as the check is to read it, no longer and no shorter: with
 * a true count of the searches as no number (own-count.ts). What is stored is the text as written.
 */
export function lastWriting(
  text: string,
  known: KnownIds,
  isOurs: (searchId: number) => boolean,
  read: (text: string) => string = (as) => as,
): { readonly reply: string; readonly fault: ReplyFault | null } {
  const unnamed = new Set(unnamedOf(known, isOurs));
  const written = storable(text);
  const stored = (as: string) =>
    storable(replacing(as, (ref, id) => (ref === 'asked' && unnamed.has(id) ? UNNAMED : null)));
  const asIfNamed = { ...known, asked: new Set([...known.asked, ...unnamed]) };
  const asRead = read(written);
  const fault = replyFault(asRead, asIfNamed) ?? replyFault(stored(asRead), known);
  return { reply: stored(written), fault };
}

const QUOTE = /^[\p{Pi}\p{Pf}"']$/u;
const OPENING = /^[\p{Ps}¿¡]$/u;
const CLOSING = /^[\p{Pe}.,;:!?。、]$/u;
const DIGIT = /^\p{N}$/u;
const MARKS = /^[^\p{L}\p{N}]+$/u;

/**
 * The words of a text. A quote right after a digit can be the mark of inches or feet, so `units`
 * keeps it.
 */
function wordsOf(text: string, units: boolean): string[] {
  const runs = text.normalize('NFKC').match(/\S+/g) ?? [];
  return runs.map((run) => {
    const chars = [...run];
    const at = (i: number) => chars[i] ?? '';
    let [from, to] = [0, chars.length];
    while (to - from > 1 && (OPENING.test(at(from)) || QUOTE.test(at(from)))) from += 1;
    const closes = (i: number) =>
      CLOSING.test(at(i)) || (QUOTE.test(at(i)) && !(units && DIGIT.test(at(i - 1))));
    while (to - from > 1 && closes(to - 1)) to -= 1;
    return chars
      .slice(from, to)
      .join('')
      .replace(/(?<=.)['’]s$/iu, '');
  });
}

/**
 * The words of a text, each with whether it bears a number as it was written or as it is read. One that
 * does is told by its `key` from the word that only folding makes of it: "x" of "Ⅹ", "102" of "10²".
 * It is `bare` with no letter beside its digits: "900" and "nine", not "ZX100".
 */
const numberedWords = (text: string, units: boolean) =>
  (text.match(/\S+/g) ?? []).flatMap((run) => {
    const words = wordsOf(run, units);
    const plain = wordsOf(unmarked(run), units);
    const numbered = bearsNumber(run) || words.some(bearsNumber);
    const folded = (run.match(/[\p{Nl}\p{No}]/gu) ?? []).join('');
    return words.map((word, i) => {
      const lower = word.toLowerCase();
      const key = numbered ? `${lower}\0${folded}` : lower;
      return {
        word,
        // As it is, and without its loose marks: those that folding joins to a letter ("mi\u0301lle"),
        // taken out before it, and those it makes of a mark that stands alone ("´mille").
        forms: [word, unmarked(plain[i] ?? word)],
        numbered,
        bare: numbered && !(/\p{N}/u.test(word) && /\p{L}/u.test(word)),
        key,
      };
    });
  });

/** Unseen characters can stand in a word and part or join two: each text is read with and without. */
const both = (text: string) => [text, seen(text)];

/** A text's letters and figures in small letters, all else a space: "noise-cancelling" is two words. */
const plainly = (text: string) =>
  ` ${
    unmarked(text)
      .normalize('NFKC')
      .toLowerCase()
      .match(/[\p{L}\p{M}\p{N}]+/gu)
      ?.join(' ') ?? ''
  } `;

interface Typed {
  /** The words, by their `key`, each with the place of the first message that holds it. */
  readonly words: ReadonlyMap<string, number>;
  /** Each message, `plainly`. */
  readonly plain: readonly string[];
}
/** What messages that cannot change hold, by the list that holds them, for as long as it is held. */
const READ = new WeakMap<readonly string[], Typed>();
/**
 * What the person typed. Reading it is the slow part, and a run asks about every search of its
 * conversation more than once: a list that is frozen, as the store's is, is read once.
 */
function typedIn(messages: readonly string[]): Typed {
  const read = READ.get(messages);
  if (read !== undefined) return read;
  const words = new Map<string, number>();
  const plain: string[] = [];
  messages.forEach((message, place) => {
    plain.push(plainly(message));
    for (const text of both(message)) {
      for (const { key } of [...numberedWords(text, true), ...numberedWords(text, false)]) {
        if (!words.has(key)) words.set(key, place);
      }
    }
  });
  const typed = { words, plain };
  if (Object.isFrozen(messages)) READ.set(messages, typed);
  return typed;
}

/**
 * What of a query stands in none of the first `among` messages: a word that bears a number, and one
 * beside a number that changes it.
 */
function untypedIn(query: string, messages: readonly string[], among: number) {
  const told = both(query).flatMap((text) => {
    const words = numberedWords(text, true);
    return words.flatMap(({ word, forms, numbered, key }, i) => {
      const beside = (side: 'before' | 'after') => {
        const number = words[side === 'before' ? i + 1 : i - 1];
        if (!number?.numbered) return false;
        if (number.bare && forms.some((w) => changesBareNumber(w, side))) return true;
        return MARKS.test(word) || forms.some((w) => changesNumber(w, side));
      };
      const changes = beside('before') || beside('after');
      return numbered || changes ? [{ key, numbered, changes }] : [];
    });
  });
  // A name with no number asks nothing of the messages: they are not read for it.
  const typed = told.length === 0 ? null : typedIn(messages).words;
  const untyped = told.filter(({ key }) => (typed?.get(key) ?? among) >= among);
  return {
    number: untyped.some((w) => w.numbered),
    change: untyped.some((w) => w.changes),
  };
}

/** The search's query, when it may be shown to the person who typed these messages; else null. */
export function askedOf(
  view: Pick<SearchRunView, 'input'> | null,
  messages: readonly string[],
): string | null {
  const query = view?.input ?? null;
  if (query === null || query.trim() === '' || bearsSign(query)) return null;
  return untypedIn(query, messages, messages.length).change ? null : query;
}

/**
 * Whether the model chose the words of this query that hold a number, or what changes one: the person
 * had typed only the first `typedBefore` of these messages when the search was started. Wherever such a
 * query is shown, the view says so beside it.
 */
export function chosenByChat(
  query: string,
  messages: readonly string[],
  typedBefore: number,
): boolean {
  const { number, change } = untypedIn(query, messages, typedBefore);
  return number || change;
}

/** Scripts written without spaces between words: there a word is looked for inside others. */
const NO_SPACES =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/**
 * Whether the chat, and not the person, chose what this search was for: `chosenByChat`, or its first word,
 * nearly always the brand, stands in none of the first `typedBefore` messages. For what the model is told:
 * told so of some of its searches only, it took the others for the person's ("the product you asked for",
 * P2-8d-f28). The person's view goes by `chosenByChat`. It is no proof: of the person's "XM5 headphones"
 * the query "Sony WH-1000XM5" counts as the chat's.
 */
export function pickedByChat(
  query: string,
  messages: readonly string[],
  typedBefore: number,
): boolean {
  if (chosenByChat(query, messages, typedBefore)) return true;
  const first = plainly(query.trim().match(/^\S+/)?.[0] ?? '');
  const word = NO_SPACES.test(first) ? first.trim() : first;
  // A first word of marks alone says nothing.
  if (word.trim() === '') return false;
  return !typedIn(messages)
    .plain.slice(0, typedBefore)
    .some((message) => message.includes(word));
}

/**
 * The searches that the runs of these answers started, each with how many messages the person had
 * written by then. One that is still being answered has none of its own here yet.
 */
export function startedIn(messages: readonly StoredMessage[]): ReadonlyMap<number, number> {
  const started = new Map<number, number>();
  let typed = 0;
  for (const message of messages) {
    if (message.author === 'user') typed += 1;
    else for (const id of message.refs.searchRunIds) started.set(id, typed);
  }
  return started;
}

export interface SearchCounts {
  readonly shops: number;
  readonly qualified: number;
  readonly found: number;
}

/** Null when the search stored no ranked result this version can read. */
export function countsOf(
  view: Pick<SearchRunView, 'result' | 'coverage'> | null,
): SearchCounts | null {
  const result = view?.result ?? null;
  const rows = readableRows(result);
  if (!view?.coverage || result?.kind !== 'ranked' || rows === null) return null;
  return {
    shops: view.coverage.sources.filter((s) => s.kind === 'store' && s.completed).length,
    qualified: result.result.headline?.qualifiedStores ?? 0,
    found: rows.length,
  };
}

/**
 * What stands beside a search's result: the placeholders that a reply may name it by, or what to say
 * for its name. That of its listings says what it counts: other products are among them. `typedBefore`:
 * how many of the messages were there when it was started, all of them for one of this run.
 */
export function searchHandles(
  view: SearchRunView | null,
  messages: readonly string[],
  typedBefore = messages.length,
): object {
  if (view === null) return {};
  const { id } = view;
  const query = askedOf(view, messages);
  // Shorter than the words for the person's own, so that what is carried is cut no sooner.
  const shown =
    query !== null && pickedByChat(query, messages, typedBefore)
      ? 'is its only name; you chose it, not the person'
      : 'is the only way to name what this search looked for';
  return {
    asked_for:
      query === null ? `no placeholder for this search: say ${NO_NAME}` : `{asked:${id}} ${shown}`,
    ...(countsOf(view) === null
      ? {}
      : {
          counts: {
            shops_read: `{shops:${id}}`,
            shops_that_qualified: `{qualified:${id}}`,
            listings_found_other_products_included: `{found:${id}}`,
          },
        }),
  };
}
