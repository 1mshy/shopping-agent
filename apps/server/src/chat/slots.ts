// What the placeholders of a search show (S§5.7 "Chat run"), each from the search's own stored row:
//
//   {asked:12}      what search 12 looked for: its query
//   {shops:12}      stores whose pages it finished reading
//   {qualified:12}  stores with an offer that qualified for its headline
//   {found:12}      listings in its result, those set apart too
//
// The model wrote the query, and the view shows it as what was searched, which is true whoever chose
// its words. Its numbers are not the model's to choose: it is shown only when each word in it that
// holds a digit, or is a number word, is a word the person typed in this conversation, and it holds
// no currency or percent sign and no brace. Otherwise nothing of it is shown, since a part of it
// would name another search ("Acme" of "Acme ZX200"), and `{asked:12}` is refused as an id no tool
// gave. A word is a run with no white space, less the quotes, brackets and closing punctuation at its
// ends and a closing 's; two are the same after compatibility forms are undone, in lower case. Any
// other mark is part of the word, so "-900", ".900" and "900+" are not "900"; and a mark alone beside
// a number ("- 900") must have been typed too.
//
// What this cannot see: a number the person did type and the model put into the query ("Acme ZX100
// under 900"), words the model put beside one ("CAD 900"), a number in the words of a language other
// than English, and typed words in another order.
import type { SearchRunView } from '../search/types.ts';
import { bearsNumber, bearsSign } from './reply.ts';
import { readableRows } from './stored.ts';

/** What a reply calls a search whose name it may not show: true whoever chose the words. */
export const NO_NAME = '"my search", or what kind of product it was for, with no number';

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
  const runs = text.normalize('NFKC').toLowerCase().match(/\S+/g) ?? [];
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
      .replace(/(?<=.)['’]s$/u, '');
  });
}

/** The search's query, when it may be shown to the person who typed these messages; else null. */
export function askedOf(
  view: Pick<SearchRunView, 'input'> | null,
  messages: readonly string[],
): string | null {
  const query = view?.input ?? null;
  if (query === null || query.trim() === '' || bearsSign(query)) return null;
  const typed = new Set(messages.flatMap((m) => [...wordsOf(m, true), ...wordsOf(m, false)]));
  const words = wordsOf(query, true);
  const numbered = (word: string | undefined) => word !== undefined && bearsNumber(word);
  const free = (word: string, i: number) =>
    !numbered(word) && !(MARKS.test(word) && (numbered(words[i - 1]) || numbered(words[i + 1])));
  return words.every((word, i) => free(word, i) || typed.has(word)) ? query : null;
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
 * for its name. That of its listings says what it counts: other products are among them.
 */
export function searchHandles(view: SearchRunView | null, messages: readonly string[]): object {
  if (view === null) return {};
  const { id } = view;
  return {
    asked_for:
      askedOf(view, messages) === null
        ? `no placeholder for this search: say ${NO_NAME}`
        : `{asked:${id}} is the only way to name what this search looked for`,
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
