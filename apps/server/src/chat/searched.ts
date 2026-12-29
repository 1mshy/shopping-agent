// What every search of a profile made of a listing (S§5.7 "Chat tools"), without going through the text
// of every stored result for each question: a chat run asks four times and more, and the searches only
// grow in number. What an ended search said of its listings is kept in this process, in under a thousand
// bytes for a text of some fifteen thousand.
//
// It says what the rows hold now, and not what they held:
// - Each question asks the database first for all the profile's searches: which there are, how each
//   stands, and how long its result and its words are. SQLite tells a length from the row's header, so no
//   text is read for it. A search kept with all of these the same is not read again, any other is, and
//   one that is no longer there is forgotten. So a search made or ended since, by this process or by
//   another, counts from the next question on.
// - Only a search that has ended is kept: of its row no code writes anything after that but `run_id`
//   (`finishRun` in search/store.ts ends it once), and none deletes one. A row put in the place of an
//   ended one with the same lengths would not be noticed: that takes a hand on the file of a server that
//   runs (docs/restore.md: never do that).
// - What is kept is kept by profile, and read by the profile's own id.
import type { ResultRow } from '@agentic-dasher/core';
import { type Database, schema } from '@agentic-dasher/db';
import { and, desc, eq, isNotNull, sql } from 'drizzle-orm';
import type { Judgement } from './stored.ts';

export interface SearchedLimits {
  /** What is kept at most, as reckoned below. Past it searches are read each time. */
  readonly maxBytes: number;
}
/** Some 40,000 searches of 25 listings. */
const LIMITS: SearchedLimits = { maxBytes: 32 * 1024 * 1024 };
/** Results read at a time: their texts are in memory together. */
const TEXTS_PER_PAGE = 50;
const ENDED: ReadonlySet<string> = new Set(['completed', 'cancelled', 'failed']);

/** What a search made of a listing, but for which search, which words and which read. */
type Said = Omit<Judgement, 'searchId' | 'input' | 'partial' | 'observationId'>;

/** How a search's row stands; the same for a row that was not written since, but for `run_id`. */
interface Stand {
  readonly status: string;
  readonly resultBytes: number;
  readonly inputBytes: number | null;
}
/** A search's judgements: the listing, what was said of it and the read it was said of, in step. */
interface Search extends Stand {
  readonly input: string | null;
  readonly listings: readonly number[];
  readonly said: readonly Said[];
  readonly reads: readonly (number | null)[];
}

const isSame = (a: Stand, b: Stand) =>
  a.status === b.status && a.resultBytes === b.resultBytes && a.inputBytes === b.inputBytes;

/** What one takes in memory, reckoned: its objects, two bytes a character, three words a listing. */
const bytesOf = ({ input, listings }: Search) =>
  300 + 2 * (input?.length ?? 0) + 24 * listings.length;

export type Searched = ReturnType<typeof searchedBy>;

export function searchedBy(
  db: Database,
  rowsOf: (stored: unknown) => readonly ResultRow[] | null,
  { maxBytes }: SearchedLimits = LIMITS,
) {
  const run = schema.searchRun;
  /** By profile and search. */
  const kept = new Map<number, Map<number, Search>>();
  /** Each thing said once, for all the searches that said it: there are few. */
  const kinds = new Map<string, Said>();
  let bytes = 0;

  const stand = {
    id: run.id,
    status: run.status,
    resultBytes: sql<number>`octet_length(${run.result})`,
    inputBytes: sql<number | null>`octet_length(${run.input})`,
  };

  /** What a row says; `shared` where it is one of the kinds, which are counted. */
  function saidIn(row: ResultRow): { readonly said: Said; readonly shared: boolean } {
    const { relation: match, decidedBy, apart, group, section } = row;
    const titleCondition = row.titleCondition ?? null;
    const said = { match, decidedBy, apart, group, section, titleCondition };
    // Of a field that is not there it says nothing, and of one that is null that it is.
    const key = JSON.stringify(said);
    const known = kinds.get(key);
    if (known !== undefined) return { said: known, shared: true };
    const size = 200 + 4 * key.length;
    if (bytes + size > maxBytes) return { said, shared: false };
    kinds.set(key, said);
    bytes += size;
    return { said, shared: true };
  }

  function forget(its: Map<number, Search>, id: number): void {
    const search = its.get(id);
    if (search === undefined) return;
    its.delete(id);
    bytes -= bytesOf(search);
  }

  /** The profile's searches of these ids, read; `isCounted`: all that each says is counted. */
  function read(profileId: number, ids: readonly number[]) {
    const among = sql`${run.id} in (select value from json_each(${JSON.stringify(ids)}))`;
    const rows = db.orm
      .select({ ...stand, input: run.input, result: run.result })
      .from(run)
      .where(and(eq(run.profileId, profileId), isNotNull(run.result), among))
      .all();
    return rows.map(({ id, result, ...row }) => {
      // A result holds a listing once; were it there twice, its first row speaks.
      const first = new Map<number, ResultRow>();
      for (const r of rowsOf(result) ?? []) if (!first.has(r.listingId)) first.set(r.listingId, r);
      const all = [...first.values()];
      const made = all.map(saidIn);
      const search: Search = {
        ...row,
        listings: all.map((r) => r.listingId),
        said: made.map(({ said }) => said),
        reads: all.map((r) => r.observationId),
      };
      return { id, search, isCounted: made.every(({ shared }) => shared) };
    });
  }

  return {
    /** For each listing what every search of the profile that holds it made of it, newest first. */
    judged(profileId: number, ids: readonly number[]): ReadonlyMap<number, readonly Judgement[]> {
      const all = new Map<number, Judgement[]>(ids.map((id) => [id, []]));
      if (ids.length === 0) return all;
      const now = db.orm
        .select(stand)
        .from(run)
        .where(and(eq(run.profileId, profileId), isNotNull(run.result)))
        .orderBy(desc(run.id))
        .all();
      const its = kept.get(profileId) ?? new Map<number, Search>();
      kept.set(profileId, its);
      const unread: number[] = [];
      for (const row of now) {
        const search = its.get(row.id);
        if (search !== undefined && isSame(search, row)) continue;
        forget(its, row.id);
        unread.push(row.id);
      }
      if (its.size > now.length - unread.length) {
        const there = new Set(now.map(({ id }) => id));
        for (const id of [...its.keys()]) if (!there.has(id)) forget(its, id);
      }
      /** Those that are not kept: open, or past the bound. */
      const passing = new Map<number, Search>();
      for (let i = 0; i < unread.length; i += TEXTS_PER_PAGE) {
        const page = read(profileId, unread.slice(i, i + TEXTS_PER_PAGE));
        for (const { id, search, isCounted } of page) {
          const size = bytesOf(search);
          if (ENDED.has(search.status) && isCounted && bytes + size <= maxBytes) {
            its.set(id, search);
            bytes += size;
          } else passing.set(id, search);
        }
      }
      for (const { id: searchId } of now) {
        const search = its.get(searchId) ?? passing.get(searchId);
        if (search === undefined) continue;
        const { input, listings, said, reads } = search;
        const partial = search.status === 'cancelled';
        for (let i = 0; i < listings.length; i++) {
          const its = all.get(listings[i] ?? 0);
          const what = said[i];
          if (its === undefined || what === undefined) continue;
          its.push({ searchId, input, partial, ...what, observationId: reads[i] ?? null });
        }
      }
      return all;
    },

    /** What is kept: the searches, and what they are reckoned to take. */
    size: () => ({
      bytes,
      searches: [...kept.values()].reduce((sum, its) => sum + its.size, 0),
    }),
  };
}
