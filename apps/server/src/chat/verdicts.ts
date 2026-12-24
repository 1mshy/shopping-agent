// What the searches of a profile made of one listing (S§5.7 "Chat tools"). A match is to what a search
// looked for, so none is said without that: told only that the newest search called a listing another
// model, and not that it had looked for another product, a model took back an answer that was true
// (live, P2-8d-f2).
//
// Every search counts alike. Code does not say which of them an answer was about, nor which is right.
// Pure: the rows are read in stored.ts.
import { type ResultRow, searchInputPath } from '@agentic-dasher/core';
import { quotedText } from './tools/common.ts';
import type { Fields } from './unusual.ts';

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
  readonly match: ResultRow['relation'];
  readonly decidedBy: ResultRow['decidedBy'];
  readonly apart: ResultRow['apart'];
  readonly group: ResultRow['group'];
  readonly section: ResultRow['section'];
}

/** What a search looked for, as quoted data; an address says nothing and is named as what it is. */
export function lookedFor(input: string | null): string {
  if (input === null) return 'not recorded';
  const path = searchInputPath(input);
  if (path.ok && path.path === 'deterministic' && path.input.kind === 'url') {
    return 'a link the person pasted';
  }
  const characters = [...input.trim()].slice(0, LOOKED_FOR_MAX);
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

/**
 * Of these, newest first, the newest search for each text, `VERDICTS_MAX` at most: where they are more,
 * one of each kind of match goes before a second of any, so that six searches for other products do not
 * hide the one that found it exact. `leftOut`: how many texts nothing is said of.
 */
export function newestOfEach(all: readonly Verdict[]): {
  readonly kept: readonly Verdict[];
  readonly leftOut: number;
} {
  const texts = new Set<string>();
  const each = all.filter((v) => !texts.has(textOf(v)) && texts.add(textOf(v)));
  const kinds = new Set<string>();
  const first = each.filter((v) => !kinds.has(v.match) && kinds.add(v.match));
  const chosen = [...first, ...each.filter((v) => !first.includes(v))].slice(0, VERDICTS_MAX);
  return { kept: each.filter((v) => chosen.includes(v)), leftOut: each.length - chosen.length };
}

/** Said beside them, true of any number of them. */
export const A_MATCH_IS =
  'to what that search looked for, and to nothing else. Given is the newest search for each text, four at most.';

/**
 * What a tool says of one. Where it placed the listing is said only where that is out of the ordinary:
 * among the used ones, or below the ranked offers, for want of a price (`unpriced`) or of stock.
 */
export const shownVerdict = (v: Verdict) => ({
  search_id: v.searchId,
  looked_for: lookedFor(v.input),
  match: v.match,
  match_decided_by: v.decidedBy,
  ...(v.apart === null ? {} : { set_apart_because: v.apart }),
  ...(v.group === 'used' ? { group: v.group } : {}),
  ...(v.section === null || v.section === 'ranked' ? {} : { section: v.section }),
});

/** These with one less each time, to one: the oldest whose match another has too, else the oldest. */
export function fewer(searches: readonly Fields[]): readonly (readonly Fields[])[] {
  const last = searches.findLastIndex((s, i) =>
    searches.some((other, j) => j !== i && other.match === s.match),
  );
  return searches.length <= 1
    ? [searches]
    : [searches, ...fewer(searches.toSpliced(last === -1 ? searches.length - 1 : last, 1))];
}
