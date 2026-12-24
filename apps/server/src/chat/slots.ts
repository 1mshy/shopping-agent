// What the placeholders of a search show (S§5.7 "Chat run"), each from the search's own stored row:
//
//   {asked:12}      what search 12 looked for: its query
//   {shops:12}      stores whose pages it finished reading
//   {qualified:12}  stores with an offer that qualified for its headline
//   {found:12}      listings in its result, those set apart too
//
// The model wrote the query, and the view shows it as what was searched, which is true whoever chose
// its words. Its numbers are not the model's to choose: what the reply check would refuse as a number
// in plain text is shown only when it is a word the person typed in this conversation, and the query
// holds no currency or percent sign and no brace. Otherwise nothing of it is shown, since a part of it
// would name another search ("Acme" of "Acme ZX200"), and `{asked:12}` is refused as an id no tool
// gave. A word is a run with no white space, less the quotes, brackets and closing punctuation at its
// ends and a closing 's; two are the same after compatibility forms are undone, in lower case. Whether
// it bears a number is asked before that too, which makes letters of "Ⅸ". Any other mark is part of
// the word, so "-900", ".900" and "900+" are not "900". Beside a number, what would change it must
// have been typed as well: a mark alone ("- 900"), a word with a sign on that side ("kettle- 900"),
// a word of the check's lists of scales, currencies and minus ("900 万"), and beside one with no letter
// in it a word of a short Latin list or a currency's code ("900 k", "minus 900", "CAD 900"). A mark on
// such a word or in it takes it off no list ("900 k/", "900 CAD/unit").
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
import { readableRows, type StoredReads } from './stored.ts';
import { type Behind, verified } from './verified.ts';

/** What a reply calls a search whose name it may not show: true whoever chose the words. */
export const NO_NAME = '"my search", or what kind of product it was for, with no number';

/**
 * What the last writing of a reply says where it names such a search all the same: a repair cannot
 * follow it, and refusing the whole reply lost what else it said. Code writes it into the reply and the
 * reply is stored so: a stored `{asked:12}` would be filled with the query itself.
 */
export const UNNAMED = "something whose name can't be shown here";

/**
 * The last writing as it is stored, and why it cannot be shown, if it cannot. It is checked twice, each
 * time less what code verified (verified.ts). First as the model wrote it, as if each such search could
 * be named: the fixed words begin and end with a letter, and would take what stands against them for a
 * part of a word ("nine{asked:12}"). Then as it is stored: the words are longer than the placeholder, so
 * storing may cut it, also through what was verified, and stand as letters against a figure's placeholder.
 */
export function lastWriting(
  text: string,
  known: KnownIds,
  isOurs: (searchId: number) => boolean,
  behind: Behind,
): { readonly reply: string; readonly fault: ReplyFault | null } {
  const unnamed = new Set([...known.search].filter((id) => isOurs(id) && !known.asked.has(id)));
  const written = verified(storable(text), behind);
  const fill = (words: string) =>
    replacing(words, (ref, id) => (ref === 'asked' && unnamed.has(id) ? UNNAMED : null));
  const filled = fill(written.reply);
  const reply = storable(filled);
  const asIfNamed = { ...known, asked: new Set([...known.asked, ...unnamed]) };
  const stored = reply === filled ? fill(written.checked) : reply;
  return { reply, fault: replyFault(written.checked, asIfNamed) ?? replyFault(stored, known) };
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

/** The search's query, when it may be shown to the person who typed these messages; else null. */
export function askedOf(
  view: Pick<SearchRunView, 'input'> | null,
  messages: readonly string[],
): string | null {
  const query = view?.input ?? null;
  if (query === null || query.trim() === '' || bearsSign(query)) return null;
  // Unseen characters can stand in a word and part or join two: each text is read with and without.
  const both = (text: string) => [text, seen(text)];
  const typed = new Set(
    messages
      .flatMap(both)
      .flatMap((m) => [...numberedWords(m, true), ...numberedWords(m, false)])
      .map((w) => w.key),
  );
  const mayStand = (words: ReturnType<typeof numberedWords>) =>
    words.every(({ word, forms, numbered, key }, i) => {
      if (typed.has(key)) return true;
      const beside = (side: 'before' | 'after') => {
        const number = words[side === 'before' ? i + 1 : i - 1];
        if (!number?.numbered) return false;
        if (number.bare && forms.some((w) => changesBareNumber(w, side))) return true;
        return MARKS.test(word) || forms.some((w) => changesNumber(w, side));
      };
      return !numbered && !beside('before') && !beside('after');
    });
  return both(query).every((q) => mayStand(numberedWords(q, true))) ? query : null;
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
 * How many shops these searches have, where that is one number whichever of them is meant: each read so
 * many, each has listings of so many, and all of them together have no more. Else null.
 */
export function shopsOf(
  views: readonly (SearchRunView | null)[],
  listings: StoredReads['listings'],
): number | null {
  const rows = views.map((view) => readableRows(view?.result) ?? []);
  const own = listings([...new Set(rows.flat().map((r) => r.listingId))]);
  const hostOf = (id: number) => own.get(id)?.host ?? `listing ${id}`;
  const all = new Set(rows.flat().map((r) => hostOf(r.listingId))).size;
  const same = views.every(
    (view, i) =>
      countsOf(view)?.shops === all &&
      new Set(rows[i]?.map((r) => hostOf(r.listingId))).size === all,
  );
  return same && all > 0 ? all : null;
}

/** The stored titles of the listings these searches found. */
export function titlesOf(
  views: readonly (SearchRunView | null)[],
  listings: StoredReads['listings'],
): string[] {
  const ids = views.flatMap((view) => readableRows(view?.result) ?? []).map((r) => r.listingId);
  return [...listings([...new Set(ids)]).values()].flatMap(({ title }) => title ?? []);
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
