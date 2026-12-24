// What the searches of a profile made of a listing, kept in the process (searched.ts): the stored text
// of a search that has ended is read once, and what is said is still what the rows hold now.
import { openDatabase, schema } from '@agentic-dasher/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type SearchedLimits, searchedBy } from '../../src/chat/searched.ts';
import { readableRows, storedReads } from '../../src/chat/stored.ts';
import { A, B, Chat } from './harness.ts';

const run = schema.searchRun;
type Row = typeof run.$inferSelect;
/** A stored row's fields by which it is said what the search made of the listing. */
type Said = Partial<Record<'relation' | 'apart' | 'group' | 'decidedBy', unknown>>;

let chat: Chat;
let id: number;
let one: Omit<Row, 'id'>;
/** The statements prepared since, which hold the text of a stored result. */
let texts: string[];

beforeEach(async () => {
  chat = new Chat();
  id = await chat.found();
  const { id: _, ...row } = chat.db.orm.select().from(run).get() as Row;
  one = row;
  chat.db.orm.delete(run).run();
  texts = [];
  const client = (
    chat.db.orm as unknown as { $client: { prepare(s: string): { all(...a: unknown[]): unknown } } }
  ).$client;
  const prepare = client.prepare.bind(client);
  client.prepare = (statement) => {
    if (
      /(?<!octet_length\()"search_run"\."result_json"(?! is not null)|, "result_json"/.test(
        statement,
      )
    )
      texts.push(statement);
    return prepare(statement);
  };
});
afterEach(() => chat.dispose());

/** The stored result with its one row changed, or without a row. */
function resultOf(said: Said | null, listingId = id): Row['result'] {
  const stored = structuredClone(one.result) as {
    result: { groups: Record<string, unknown[]>; apart: unknown[] };
  };
  const [row] = readableRows(stored) ?? [];
  stored.result.groups = { exact: [], substitute: [], used: [] };
  stored.result.apart = said === null ? [] : [{ ...row, listingId, ...said }];
  return stored;
}
const add = (values: Partial<Row> = {}): number =>
  chat.db.orm
    .insert(run)
    .values({ ...one, runId: null, ...values })
    .returning({ id: run.id })
    .get().id;
const set = (searchId: number, values: Partial<Row>) =>
  chat.db.orm.update(run).set(values).where(eq(run.id, searchId)).run();
const reads = () => storedReads(chat.db);
/** Which searches say what of the listing, newest first. */
const said = (profileId = A, of = id) =>
  (reads().judged(profileId, [of]).get(of) ?? []).map((v) => [v.searchId, v.match]);
const OPEN = { status: 'running', endedAt: null } as const;

describe('what is kept', () => {
  it('reads the text of an ended search once, whoever asks and of whatever listing', () => {
    const first = add({ result: resultOf({ relation: 'exact' }) });
    const second = add({ result: resultOf({ relation: 'other_model' }) });
    const all = [
      [second, 'other_model'],
      [first, 'exact'],
    ];
    expect(said()).toEqual(all);
    expect(texts.length).toBeGreaterThan(0);
    texts.length = 0;
    expect(said()).toEqual(all);
    expect(said(A, id + 1)).toEqual([]);
    expect(texts).toEqual([]);
  });

  it('then reads a new search alone', () => {
    const first = add({ result: resultOf({ relation: 'exact' }) });
    said();
    const second = add({ result: resultOf({ relation: 'variant' }) });
    texts.length = 0;
    expect(said()).toEqual([
      [second, 'variant'],
      [first, 'exact'],
    ]);
    expect(texts).toHaveLength(1);
    texts.length = 0;
    said();
    expect(texts).toEqual([]);
  });

  it('gives a listing that only an old search holds without reading the rest again', () => {
    add({ result: resultOf({ relation: 'variant' }) });
    const old = add({ result: resultOf({ relation: 'exact' }) });
    for (let i = 0; i < 120; i++) add({ result: resultOf({ relation: 'exact' }, id + 7) });
    const found = () => reads().listing(A, id)?.found;
    const row = readableRows(resultOf({ relation: 'exact' }))?.[0];
    expect(found()).toEqual({ searchId: old, row });
    texts.length = 0;
    expect(found()).toEqual({ searchId: old, row });
    // The newest page, as always, and the page that holds the one search.
    expect(texts).toHaveLength(2);
  });

  it('keeps each profile’s own beside the others’', () => {
    add({ result: resultOf({ relation: 'exact' }) });
    add({ profileId: B, result: resultOf({ relation: 'variant' }) });
    for (const profileId of [A, B]) said(profileId);
    texts.length = 0;
    for (const profileId of [A, B, A]) expect(said(profileId)).toHaveLength(1);
    expect(texts).toEqual([]);
  });

  it('is not asked where the searches to look in are given', () => {
    add({ result: resultOf({ relation: 'exact' }) });
    const others = Array.from({ length: 60 }, () =>
      add({ result: resultOf({ relation: 'exact' }, id + 7) }),
    );
    expect(reads().ownAmong(A, [id], others).size).toBe(0);
    expect(reads().ownListings(A, [id]).size).toBe(1);
  });
});

describe('what is said is what the rows hold now', () => {
  it('of a search that ends after it was asked about', () => {
    const open = add({ ...OPEN, result: null });
    expect(said()).toEqual([]);
    set(open, {
      status: 'completed',
      endedAt: one.endedAt,
      result: resultOf({ relation: 'exact' }),
    });
    expect(said()).toEqual([[open, 'exact']]);
  });

  it('of a search that is open and holds a result: read each time, never kept', () => {
    const open = add({ ...OPEN, result: resultOf({ relation: 'exact' }) });
    expect(said()).toEqual([[open, 'exact']]);
    // As long as the one before.
    set(open, { result: resultOf({ relation: 'other' as never }) });
    set(open, { result: resultOf({ relation: 'exact', decidedBy: 'x' }) });
    expect(reads().judged(A, [id]).get(id)?.[0]?.decidedBy).toBe('x');
    set(open, { result: resultOf({ relation: 'exact', decidedBy: 'y' }) });
    expect(reads().judged(A, [id]).get(id)?.[0]?.decidedBy).toBe('y');
  });

  it('of a search that was cancelled: partial', () => {
    add({ status: 'cancelled', result: resultOf({ relation: 'exact' }) });
    for (const _ of [1, 2]) expect(reads().judged(A, [id]).get(id)?.[0]?.partial).toBe(true);
  });

  it('of a search that is gone: nothing', () => {
    const first = add({ result: resultOf({ relation: 'exact' }) });
    const second = add({ result: resultOf({ relation: 'variant' }) });
    said();
    chat.db.orm.delete(run).where(eq(run.id, second)).run();
    expect(said()).toEqual([[first, 'exact']]);
    // Its id is given again, to a search that found something else.
    expect(add({ result: resultOf({ relation: 'other_model' }) })).toBe(second);
    expect(said()).toEqual([
      [second, 'other_model'],
      [first, 'exact'],
    ]);
  });

  it.each([
    ['its result', () => ({ result: resultOf({ relation: 'other_model' }) })],
    ['its status', () => ({ status: 'cancelled' as const })],
    ['its words', () => ({ input: 'Something longer than it was' })],
  ])('of an ended search of which %s is no longer as it was', (_what, change) => {
    const search = add({ result: resultOf({ relation: 'exact' }) });
    said();
    set(search, change());
    const [now] = reads().judged(A, [id]).get(id) ?? [];
    const row = chat.db.orm.select().from(run).where(eq(run.id, search)).get();
    expect(now).toMatchObject({
      input: row?.input,
      partial: row?.status === 'cancelled',
      match: readableRows(row?.result)?.[0]?.relation,
    });
  });

  it('of another connection’s writes', () => {
    const first = add({ result: resultOf({ relation: 'exact' }) });
    said();
    const other = openDatabase(
      (chat.db.orm as unknown as { $client: { name: string } }).$client.name,
    );
    try {
      other.orm
        .insert(run)
        .values({ ...one, runId: null, result: resultOf({ relation: 'variant' }) })
        .run();
    } finally {
      other.close();
    }
    expect(said()).toEqual([
      [first + 1, 'variant'],
      [first, 'exact'],
    ]);
  });

  it('never of another profile’s search', () => {
    const mine = add({ result: resultOf({ relation: 'exact' }) });
    const theirs = add({ profileId: B, result: resultOf({ relation: 'other_model' }) });
    for (const _ of [1, 2]) {
      expect(said(A)).toEqual([[mine, 'exact']]);
      expect(said(B)).toEqual([[theirs, 'other_model']]);
    }
    chat.db.orm.delete(run).where(eq(run.id, mine)).run();
    expect(said(A)).toEqual([]);
    expect(said(B)).toEqual([[theirs, 'other_model']]);
  });

  it('tells a field that is not there from one that is null', () => {
    add({ result: resultOf({ relation: 'exact', apart: null }) });
    add({ result: resultOf({ relation: 'exact', apart: undefined }) });
    for (const _ of [1, 2]) {
      const [newer, older] = reads().judged(A, [id]).get(id) ?? [];
      expect([newer?.apart, older?.apart]).toEqual([undefined, null]);
    }
  });

  it('passes over a result this version cannot read, and a listing’s second row in one', () => {
    const twice = resultOf({ relation: 'exact' }) as { result: { apart: object[] } };
    twice.result.apart.push({ ...twice.result.apart[0], relation: 'variant' });
    const first = add({ result: twice as never });
    add({ result: { kind: 'later', result: resultOf({ relation: 'exact' }) } as never });
    for (const _ of [1, 2]) expect(said()).toEqual([[first, 'exact']]);
  });
});

describe('its bound', () => {
  const small: SearchedLimits = { maxBytes: 1_000 };
  it('past it searches are read each time, and nothing else is said', () => {
    const all = Array.from({ length: 30 }, (_, i) => [
      add({ result: resultOf({ relation: i % 2 ? 'exact' : 'variant' }) }),
      i % 2 ? 'exact' : 'variant',
    ]).reverse();
    const searched = searchedBy(chat.db, readableRows, small);
    const now = () =>
      searched
        .judged(A, [id])
        .get(id)
        ?.map((v) => [v.searchId, v.match]);
    expect(now()).toEqual(all);
    const { bytes, searches } = searched.size();
    expect(bytes).toBeLessThanOrEqual(small.maxBytes);
    expect(searches).toBeGreaterThan(0);
    expect(searches).toBeLessThan(30);
    texts.length = 0;
    expect(now()).toEqual(all);
    expect(texts.length).toBeGreaterThan(0);
  });

  it('counts what a search says that none said before it', () => {
    const like = (decidedBy: string) => ({ result: resultOf({ relation: 'exact', decidedBy }) });
    add(like('x'));
    const second = add(like('x'));
    const free = searchedBy(chat.db, readableRows);
    free.judged(A, [id]);
    // Room for two searches that say the same, and not for another thing to say.
    const maxBytes = free.size().bytes;
    set(second, { result: null });
    const searched = searchedBy(chat.db, readableRows, { maxBytes });
    expect(searched.judged(A, [id]).get(id)).toHaveLength(1);
    set(second, like('y'));
    expect(searched.judged(A, [id]).get(id)).toHaveLength(2);
    expect(searched.size().searches).toBe(1);
    set(second, like('x'));
    expect(searched.judged(A, [id]).get(id)).toHaveLength(2);
    expect(searched.size()).toEqual({ searches: 2, bytes: maxBytes });
  });

  it('gives back what a search took once it is gone', () => {
    const searched = searchedBy(chat.db, readableRows);
    const search = add({ result: resultOf({ relation: 'exact' }) });
    const before = searched.size();
    expect(before).toEqual({ bytes: 0, searches: 0 });
    searched.judged(A, [id]);
    expect(searched.size().searches).toBe(1);
    const { bytes } = searched.size();
    for (let i = 0; i < 5; i++) {
      set(search, { status: i % 2 ? 'completed' : 'cancelled' });
      searched.judged(A, [id]);
      expect(searched.size()).toEqual({ bytes, searches: 1 });
    }
    chat.db.orm.delete(run).run();
    searched.judged(A, [id]);
    // Kinds of judgement stay counted: they are few, and shared by all searches.
    expect(searched.size().searches).toBe(0);
    expect(searched.size().bytes).toBeLessThan(bytes);
  });
});
