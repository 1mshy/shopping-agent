// What the placeholders of a search show (S§5.7 "Chat run"), each from the search's own stored row:
//
//   {asked:12}      what search 12 looked for: its query
//   {shops:12}      stores whose pages it finished reading
//   {qualified:12}  stores with an offer that qualified for its headline
//   {found:12}      listings in its result, those set apart too
//
// The model wrote the query, so it is shown only when each word in it that holds a digit, or is a
// number word, is a word the person typed in this conversation, and it holds no currency or percent
// sign and no brace. Otherwise nothing of it is shown, and `{asked:12}` is refused as an id no tool
// gave. A word is a run with no white space, less the marks at its ends and a closing 's; two are the
// same after compatibility forms are undone, in lower case.
//
// What this cannot see: a figure the person did type and the model put into the query ("Acme ZX100
// under 900"), and typed words in another order.
import type { SearchRunView } from '../search/types.ts';
import { bearsNumber, bearsSign } from './reply.ts';
import { readableRows } from './stored.ts';

const NOT_WORD = /[^\p{L}\p{N}]/u;

function wordsOf(text: string): string[] {
  return (text.match(/\S+/g) ?? []).flatMap((run) => {
    const chars = [...run];
    const from = chars.findIndex((c) => !NOT_WORD.test(c));
    if (from < 0) return [];
    const to = chars.findLastIndex((c) => !NOT_WORD.test(c)) + 1;
    const word = chars
      .slice(from, to)
      .join('')
      .replace(/(?<=.)['’]s$/u, '');
    return word.normalize('NFKC').toLowerCase();
  });
}

/** The search's query, when it may be shown to the person who typed these messages; else null. */
export function askedOf(
  view: Pick<SearchRunView, 'input'> | null,
  messages: readonly string[],
): string | null {
  const query = view?.input ?? null;
  if (query === null || query.trim() === '' || bearsSign(query)) return null;
  const typed = new Set(messages.flatMap(wordsOf));
  return wordsOf(query).every((word) => !bearsNumber(word) || typed.has(word)) ? query : null;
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

/** What stands beside a search's result: the placeholders that a reply may name it by. */
export function searchHandles(view: SearchRunView | null, messages: readonly string[]): object {
  if (view === null) return {};
  const { id } = view;
  return {
    ...(askedOf(view, messages) === null
      ? {}
      : { asked_for: `{asked:${id}} is the only way to name what this search looked for` }),
    ...(countsOf(view) === null
      ? {}
      : {
          counts: {
            shops_read: `{shops:${id}}`,
            shops_that_qualified: `{qualified:${id}}`,
            listings_found: `{found:${id}}`,
          },
        }),
  };
}
