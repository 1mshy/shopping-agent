// Who started each search that a look at a listing or the list of ids (untold.ts) speaks of (S§5.7 "Chat
// run"): the person, on the search page, or the chat, which is the model that is told it. Told of neither,
// a model called the person's search its own in two replies of five (live, P2-8d-f25). It is not named
// "you": a model copied that as "a search you started", which tells the person that it was theirs (live,
// P2-8d-f27). "The chat", the name its system prompt gives it, is true in whoever's mouth it stands.
//
// In what is carried of earlier turns it is the last thing given and the first left out: it takes only
// room that nothing else took, and only money that the first call leaves. It is said of every search
// that stands there or of none, since beside one that is marked an unmarked one reads as the other's.
// A result of `search_products` has no such field: it stands under the model's own call.
import type { Message } from '@agentic-dasher/llm';
import {
  CARRIED_MAX_BYTES,
  CARRIED_MORE_BYTES,
  CARRIED_RESULT_MAX_BYTES,
  type Carried,
} from './carried-fit.ts';
import { noteBytes, UNTOLD_MAX_BYTES } from './untold.ts';
import type { Fields } from './unusual.ts';

export type Starter = 'the person' | 'the chat';
/** By its id, who started each of these searches; one of which that is not known is absent. */
export type Starters = ReadonlyMap<unknown, Starter>;

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const isFields = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** What is said of a search, with who started it. */
export function startedBy<T extends object>(said: T, searchId: unknown, starters: Starters) {
  const starter = starters.get(searchId);
  return starter === undefined ? said : { ...said, started_by: starter };
}

/**
 * A look, or a listing's entry in the list: each search that made something of the listing with who
 * started it. The search of `last_search` is always among `searches`, where these stand.
 */
function ofListing(of: Fields, starters: Starters): Fields {
  const { searches, last_search: last } = of;
  if (Array.isArray(searches)) {
    return { ...of, searches: searches.map((s) => startedBy(s, s.by_search, starters)) };
  }
  return isFields(last) ? { ...of, last_search: startedBy(last, last.search_id, starters) } : of;
}

/** The words of the list of ids, and its entries. */
function partsOf(list: string | null): { readonly words: string; readonly entries: Fields[] } {
  const at = list?.indexOf('[{') ?? -1;
  return list === null || at < 0
    ? { words: list ?? '', entries: [] }
    : { words: list.slice(0, at), entries: JSON.parse(list.slice(at)) };
}

/** The ids of the searches that these results and this list speak of. */
export function searchesIn(
  results: readonly { readonly content: string }[],
  list: string | null,
): readonly number[] {
  const ids = new Set<number>();
  for (const text of [...results.map((r) => r.content), JSON.stringify(partsOf(list).entries)]) {
    JSON.parse(text, (_key, value) => {
      for (const id of [value?.search_id, value?.by_search])
        if (typeof id === 'number') ids.add(id);
      return value;
    });
  }
  return [...ids];
}

/** What goes along with the messages: the calls of earlier turns, and the list of ids. */
export interface Along {
  readonly calls: Carried;
  readonly list: string | null;
}

/**
 * The same with who started each search it speaks of; as it is where that says nothing, or where it does
 * not all fit in what one result, the list, and all of it together may take.
 */
export function withStarters(
  along: Along,
  startersOf: (searchIds: readonly number[]) => Starters,
): Along {
  const { calls, list } = along;
  const results = [...calls.values()].flat().flatMap((m) => (m.role === 'tool_result' ? [m] : []));
  const ids = searchesIn(results, list);
  const starters: Starters = ids.length === 0 ? new Map() : startersOf(ids);
  let fits = true;
  let isSame = true;
  const marked = (m: Message): Message => {
    if (m.role !== 'tool_result') return m;
    const content = JSON.stringify(ofListing(JSON.parse(m.content), starters));
    if (content === m.content) return m;
    isSame = false;
    fits &&= Buffer.byteLength(content, 'utf8') <= CARRIED_RESULT_MAX_BYTES;
    return { ...m, content };
  };
  const next = new Map([...calls].map(([id, all]) => [id, all.map(marked)] as const));
  const { words, entries } = partsOf(list);
  const its = entries.map((e) =>
    e.search_id === undefined ? ofListing(e, starters) : startedBy(e, e.search_id, starters),
  );
  const note = entries.length === 0 ? list : `${words}${JSON.stringify(its)}`;
  // Each answer's calls by themselves, as `transcriptOf` counts them.
  const all = [...next.values()].reduce((n, those) => n + bytes(those), noteBytes(note));
  fits &&= noteBytes(note) <= UNTOLD_MAX_BYTES && all <= CARRIED_MAX_BYTES + CARRIED_MORE_BYTES;
  return fits && !(isSame && note === list) ? { calls: next, list: note } : along;
}
