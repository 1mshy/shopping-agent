// What the searches of a profile made of one listing (S§5.7 "Chat tools"). A match is to what a search
// looked for, so none is said without that: told only that the newest search called a listing another
// model, and not that it had looked for another product, a model took back an answer that was true
// (live, P2-8d-f2).
//
// Every search counts alike. Code does not say which of them an answer was about, nor which is right.
// Its id stands under `by_search`, which the reply check reads no id from (`knownIds`): a reply that
// named one could show the first offer of a search nothing here tells the shop of.
// Pure: the rows are read in stored.ts.
import { type ResultRow, searchInputPath } from '@agentic-dasher/core';
import { quotedText } from './tools/common.ts';
import { type Fields, unusual } from './unusual.ts';

/** Searches said of one listing at most. */
export const VERDICTS_MAX = 4;
/** What a search looked for is cut to so many characters. */
export const LOOKED_FOR_MAX = 80;
/**
 * And to so many UTF-8 bytes as they are sent, or four of them would not fit in what a later turn is
 * given of the result (carried-fit.ts). Eighty characters of any script or emoji do; only text full of
 * what is escaped (`<`, control characters) is cut shorter by it.
 */
const LOOKED_FOR_MAX_BYTES = 360;

/** What one search made of a listing. */
export interface Verdict {
  readonly searchId: number;
  /** The search's own text; null in a row that has none. */
  readonly input: string | null;
  /** It was cancelled, and ranked what it had by then. */
  readonly partial?: boolean;
  readonly match: ResultRow['relation'];
  readonly decidedBy: ResultRow['decidedBy'];
  readonly apart: ResultRow['apart'];
  readonly group: ResultRow['group'];
  readonly section: ResultRow['section'];
}

/** An address in a longer text: it says nothing, and can hold what is nobody's to read. */
const LINK = /\b(?:https?:\/\/|www\.)\S+/giu;

/** What a search looked for, as quoted data; an address says nothing and is named as what it is. */
export function lookedFor(input: string | null): string {
  if (input === null) return 'not recorded';
  const path = searchInputPath(input);
  if (path.ok && path.path === 'deterministic' && path.input.kind === 'url') {
    return 'a link the person pasted';
  }
  const characters = [...input.replace(LINK, '[a link]').trim()].slice(0, LOOKED_FOR_MAX);
  for (;;) {
    const text = quotedText('query', characters.join('')) ?? '';
    if (Buffer.byteLength(JSON.stringify(text), 'utf8') <= LOOKED_FOR_MAX_BYTES) return text;
    characters.pop();
  }
}

/** The same for two searches of the same text, by the search's own key; one with no text is its own. */
function textOf({ input, searchId }: Verdict): string {
  if (input === null) return `search ${searchId}`;
  const path = searchInputPath(input);
  return path.ok ? path.key : `text:${input}`;
}

/** Of these, newest first, the newest search for each text. */
function newestByText<T extends Verdict>(all: readonly T[]): T[] {
  const texts = new Set<string>();
  return all.filter((v) => !texts.has(textOf(v)) && texts.add(textOf(v)));
}

/** What a price is shown with of what a search made of its listing. */
export interface Made extends Pick<Verdict, 'match' | 'apart'> {
  readonly titleCondition: ResultRow['titleCondition'] | null;
}
const saidBy = ({ match, apart, titleCondition }: Made): string[] => [
  `match ${match}`,
  ...(apart === null ? [] : [`apart ${apart}`]),
  ...(titleCondition ? [`title ${titleCondition}`] : []),
];

/**
 * Of these, newest first, the searches that say what `own`, and those before them here, do not: a match,
 * a reason it was set apart, a class of its title. So all that the newest search for each text said of
 * the listing is said by `own` or by one of them, each thing by the newest that said it; that a search
 * gave no reason or no class is nothing said. Not four at most: there are so few things to say.
 */
export function otherwise<T extends Verdict & Made>(all: readonly T[], own: Made | null): T[] {
  const said = new Set(own === null ? [] : saidBy(own));
  return newestByText(all).filter((v) => {
    const more = saidBy(v).filter((one) => !said.has(one));
    for (const one of more) said.add(one);
    return more.length > 0;
  });
}

/**
 * Of these, newest first, the newest search for each text, `VERDICTS_MAX` at most. Where they are more,
 * the newest that found it exact is always among them, so that no number of searches for other products
 * hides it; then the newest of each other kind of match, then the newest. The newest of all is always
 * among them too, as the first of its kind. `leftOut`: how many texts nothing is said of.
 */
export function newestOfEach(all: readonly Verdict[]): {
  readonly kept: readonly Verdict[];
  readonly leftOut: number;
} {
  const each = newestByText(all);
  const kinds = new Set<string>();
  const first = each.filter((v) => !kinds.has(v.match) && kinds.add(v.match));
  const exact = first.filter((v) => v.match === 'exact');
  const chosen = [...new Set([...exact, ...first, ...each])].slice(0, VERDICTS_MAX);
  return { kept: each.filter((v) => chosen.includes(v)), leftOut: each.length - chosen.length };
}

/** Said beside them, true of any number of them. */
export const A_MATCH_IS =
  'to what that search looked for, and to nothing else. Given is the newest search for each text, four at most. by_search tells them apart and is no id to write.';

/**
 * What a tool says of one. Where it placed the listing is said only where that is out of the ordinary:
 * among the used ones, or below the ranked offers, for want of a price (`unpriced`) or of stock.
 */
export const shownVerdict = (v: Verdict) => ({
  by_search: v.searchId,
  looked_for: lookedFor(v.input),
  ...(v.partial ? { partial: true } : {}),
  match: v.match,
  match_decided_by: v.decidedBy,
  ...(v.apart === null ? {} : { set_apart_because: v.apart }),
  ...(v.group === 'used' ? { group: v.group } : {}),
  ...(v.section === null || v.section === 'ranked' ? {} : { section: v.section }),
});

/** Whether one of these says more than that it was found exact, and in its ordinary place. */
export const isOdd = (s: Fields): boolean =>
  Object.keys(unusual(s)).length > 0 || 'group' in s || 'section' in s;

/**
 * These with one less each time: the oldest whose match another has too, else the oldest. The newest
 * that found it exact goes last, and the newest of all never: its match stands in the record without
 * these too, and then without what that search looked for.
 */
export function fewer(searches: readonly Fields[]): readonly (readonly Fields[])[] {
  const exact = searches.findIndex((s) => s.match === 'exact');
  const may = searches.map((_, i) => i).filter((i) => i > 0 && i !== exact);
  const twice = may.filter((i) =>
    searches.some((s, j) => j !== i && s.match === searches[i]?.match),
  );
  const last = twice.at(-1) ?? may.at(-1) ?? exact;
  return last <= 0 ? [searches] : [searches, ...fewer(searches.toSpliced(last, 1))];
}
