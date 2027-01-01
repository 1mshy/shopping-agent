// P2-8d-f5: `get_listing` says what every search made of a listing, each with what it looked for, and
// the condition a read stated last with the time of that read.
import type { ResultRow } from '@agentic-dasher/core';
import { schema } from '@agentic-dasher/db';
import { asc } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  A_MATCH_IS,
  fewer,
  lookedFor,
  type Made,
  newestOfEach,
  otherwise,
  shownVerdict,
  type Verdict,
} from '../../src/chat/verdicts.ts';
import { A, B, Chat, urlOf } from './harness.ts';

const DAY = 24 * 3_600_000;
const query = (text: string) => `<data name="query">${JSON.stringify(text)}</data>`;

describe('get_listing', () => {
  let chat: Chat;
  let id: number;
  beforeEach(async () => {
    chat = new Chat();
    // Search 1, "Widget Pro", which finds it exact.
    id = await chat.found();
  });
  afterEach(() => chat.dispose());

  const run = schema.searchRun;
  const get = async (listing = id) =>
    (await chat.call('get_listing', { listing_id: listing })).json;
  /** A later search as search 1 is stored, of this text and with this in its row of the listing. */
  function search(input: string | null, its: Partial<ResultRow> = {}, more: object = {}): void {
    const first = chat.db.orm.select().from(run).orderBy(asc(run.id)).get();
    if (first === undefined) throw new Error('no search to copy');
    const { id: _, ...copy } = first;
    const result = structuredClone(copy.result) as {
      result: { groups: { exact: ResultRow[] } };
    };
    result.result.groups.exact = result.result.groups.exact.map((row) => ({ ...row, ...its }));
    const values = { ...copy, input, result, ...more } as typeof run.$inferInsert;
    chat.db.orm.insert(run).values(values).run();
  }
  const other = { relation: 'other_model' } as const;
  const said = (json: { searches: { by_search: number; match: string }[] }) =>
    json.searches.map((s) => [s.by_search, s.match]);

  it('says what every search made of it, the newest first, each with what it looked for', async () => {
    // Live, P2-8d-f2: told only that the newest called it another model, ten of ten true answers over
    // a verdict were taken back. Three searches, three verdicts, and code picks none of them.
    search('Widget Max', other);
    search('Widget Pro strap', { relation: 'accessory_or_part', decidedBy: 'rules' });
    const json = await get();
    expect(json.searches).toEqual([
      {
        ...{ by_search: 3, looked_for: query('Widget Pro strap') },
        ...{ match: 'accessory_or_part', match_decided_by: 'rules', started_by: 'the person' },
      },
      {
        ...{ by_search: 2, looked_for: query('Widget Max') },
        ...{ match: 'other_model', match_decided_by: 'rules', started_by: 'the person' },
      },
      {
        ...{ by_search: 1, looked_for: query('Widget Pro') },
        ...{ match: 'exact', match_decided_by: 'rules', started_by: 'the person' },
      },
    ]);
    expect(json.a_match_is).toBe(A_MATCH_IS);
    expect(json).not.toHaveProperty('searches_left_out');
    // The newest one's verdict stands nowhere by itself: these are what that search read.
    expect(Object.keys(json.last_search).sort()).toEqual([
      ...['availability_read_at', 'availability_when_read', 'price', 'price_read_at', 'search_id'],
      ...['title_condition', 'trust'],
    ]);
    expect(json.last_search.search_id).toBe(3);
  });

  it('says of an answer that was wrong the one verdict there is', async () => {
    chat.db.orm.delete(run).run();
    id = await chat.found();
    const [only] = chat.db.orm.select().from(run).all();
    search('Widget Pro', other);
    // The same words again: the newest search of them, and the sentence beside it says so.
    expect(said(await get())).toEqual([[(only?.id ?? 0) + 1, 'other_model']]);
    expect(A_MATCH_IS).toContain('Given is the newest search for each text');
  });

  it('counts two spellings of the same words as one text, and calls nothing left out for it', async () => {
    search('  widget   PRO ', other);
    const json = await get();
    expect(said(json)).toEqual([[2, 'other_model']]);
    expect(json).not.toHaveProperty('searches_left_out');
  });

  it('keeps the one that found it exact where six later ones looked for other products', async () => {
    for (const k of [2, 3, 4, 5, 6, 7]) search(`Widget Max ${k}`, other);
    const json = await get();
    expect(said(json)).toEqual([...[7, 6, 5].map((n) => [n, 'other_model']), [1, 'exact']]);
    expect(json.searches_left_out).toBe(3);
  });

  it('finds the search that holds it however many were made since', async () => {
    const one = chat.db.orm.select().from(run).get();
    const { id: _, ...copy } = one as NonNullable<typeof one>;
    const none = { ...copy, result: null };
    for (let i = 0; i < 250; i++) chat.db.orm.insert(run).values(none).run();
    expect(said(await get())).toEqual([[1, 'exact']]);
  });

  it('says where a search placed it only where that is out of the ordinary, and why it was set apart', async () => {
    search('Widget Max', { ...other, group: 'used', section: 'unpriced' });
    search('Widget Mini', { ...other, group: null, section: null, apart: 'outlier' });
    search('Widget Air', { group: 'substitute', section: 'ranked' });
    const [air, mini, max, pro] = (await get()).searches;
    expect(max).toMatchObject({ group: 'used', section: 'unpriced' });
    expect(max).not.toHaveProperty('set_apart_because');
    expect(mini).toMatchObject({ set_apart_because: 'outlier' });
    for (const ordinary of [air, mini, pro]) {
      expect(ordinary).not.toHaveProperty('group');
      expect(ordinary).not.toHaveProperty('section');
    }
  });

  it('says of a search that was cancelled that it is partial, and of no other', async () => {
    search('Widget Max', other, { status: 'cancelled' });
    const [cut, whole] = (await get()).searches;
    expect(cut).toMatchObject({ by_search: 2, partial: true, match: 'other_model' });
    expect(whole).not.toHaveProperty('partial');
  });

  it('says nothing of another profile\u2019s search, of a listing whose id begins alike, nor of a result it cannot read', async () => {
    search('Widget of B', other, { profileId: B });
    search('Widget longer', { ...other, listingId: Number(`${id}7`) });
    search('Widget broken', other, {
      result: { kind: 'ranked', result: { note: `"listingId":${id}` } },
    });
    expect(said(await get())).toEqual([[1, 'exact']]);
  });

  it('says of a watched listing no search found that there is none, and no word on a match', async () => {
    const watch = chat.watches.create(A, { input: urlOf('w') }).watch.id;
    await chat.watches.runLookup(watch);
    const json = await get(chat.listing(urlOf('w')).id);
    expect([json.last_search, json.searches]).toEqual([null, []]);
    expect(json).not.toHaveProperty('a_match_is');
  });

  describe('its condition', () => {
    /** One read of the page, as the sweep writes it, so long after the last. */
    async function read(statedCondition: string | null, after: number): Promise<string> {
      await chat.world.advance(after);
      const o = schema.priceObservation;
      const first = chat.db.orm.select().from(o).orderBy(asc(o.id)).get();
      if (first === undefined) throw new Error('no read to copy');
      const { id: _, ...copy } = first;
      const observedAt = new Date(chat.world.clock.ms).toISOString();
      const values = {
        ...copy,
        observedAt,
        origin: null,
        statedCondition,
        // A read from before it was kept has neither of the two.
        ...(statedCondition === null ? { statedTitleId: null } : {}),
      } as typeof o.$inferInsert;
      chat.db.orm.insert(o).values(values).run();
      return observedAt;
    }
    const condition = async () => {
      const { condition_when_read: is, condition_read_at: at } = await get();
      return [is, at];
    };
    const first = () => chat.db.orm.select().from(schema.priceObservation).get()?.observedAt;
    /** A watch of this profile that follows the listing: the sweep's reads are its own then. */
    const watched = (profileId = A) =>
      chat.watches.runLookup(chat.watches.create(profileId, { input: urlOf('shop') }).watch.id);

    it('has the time of the read that stated it, and not of a later one that stated none', async () => {
      expect(await condition()).toEqual(['new', first()]);
      await read('unknown', 30 * DAY);
      await read(null, DAY);
      expect(await condition()).toEqual(['new', first()]);
    });

    it('is the one a read stated last, though the listing keeps the first', async () => {
      await watched();
      const at = await read('refurbished', 29 * DAY);
      await read('unknown', DAY);
      expect(await condition()).toEqual(['refurbished', at]);
      expect(chat.listing(urlOf('shop')).condition).toBe('new');
    });

    it('is the last by the time of the read, not by the order in which reads were stored', async () => {
      await watched();
      const at = await read('refurbished', 2 * DAY);
      // Stored after it, of a page read before it.
      await read('open_box', -DAY);
      expect(await condition()).toEqual(['refurbished', at]);
    });

    it('has no time where the read is not this profile\u2019s, whose looking that would tell', async () => {
      // The sweep reads it for a watch of B alone.
      await watched(B);
      const at = await read('refurbished', DAY);
      expect(await condition()).toEqual(['refurbished', null]);
      await watched();
      expect(await condition()).toEqual(['refurbished', at]);
      // A search of B reads it later still; a watch of A follows the listing, and did not make that read.
      await chat.world.advance(DAY);
      await chat.found({ condition: 'open_box' }, { profileId: B });
      expect(await condition()).toEqual(['open_box', null]);
      // Until a search of A reads the same.
      await chat.world.advance(DAY);
      await chat.found({ condition: 'open_box' });
      const last = chat.db.orm.select().from(schema.priceObservation).all().at(-1);
      expect(await condition()).toEqual(['open_box', last?.observedAt]);
    });

    it('has no time where no read that stated one is kept', async () => {
      const { listing } = schema;
      const { id: _, ...copy } = chat.listing(urlOf('shop'));
      const old = {
        ...copy,
        urlCanonical: urlOf('old'),
        condition: 'used_good',
      } as typeof listing.$inferInsert;
      const own = chat.db.orm.insert(listing).values(old).returning({ id: listing.id }).get().id;
      search('Widget Max', { listingId: own });
      const json = await get(own);
      expect([json.condition_when_read, json.condition_read_at]).toEqual(['used_good', null]);
    });
  });
});

describe('what a search looked for', () => {
  it('is its text as quoted data, a pasted address as what it is, and nothing where none is stored', () => {
    expect(lookedFor(' Acme ZX100 ')).toBe(query('Acme ZX100'));
    expect(lookedFor('https://shop.example/p/3')).toBe('a link the person pasted');
    expect(lookedFor(null)).toBe('not recorded');
    // In a longer text the address alone goes, with whatever stands in it.
    const pasted =
      'is https://shop.example/p/3?token=abc or www.mart.example/z cheaper, the ZX100?';
    expect(lookedFor(pasted)).toBe(query('is [a link] or [a link] cheaper, the ZX100?'));
  });

  it('is cut to eighty characters, and to 360 bytes as sent, between two characters', () => {
    const inside = (text: string): string => JSON.parse(/>(.*)</s.exec(text)?.[1] ?? '""');
    expect(inside(lookedFor('a'.repeat(300)))).toBe('a'.repeat(80));
    expect(inside(lookedFor('\u{1f3a7}'.repeat(300)))).toBe('\u{1f3a7}'.repeat(80));
    for (const fill of ['<', '\u0001', '"', '\u6700', '\\']) {
      const text = lookedFor(fill.repeat(300));
      expect(Buffer.byteLength(JSON.stringify(text))).toBeLessThanOrEqual(360);
      expect(inside(text).length).toBeGreaterThan(20);
    }
  });
});

describe('which searches are said', () => {
  const verdict = (searchId: number, input: string | null, match = 'exact'): Verdict => ({
    ...{ searchId, input, match: match as Verdict['match'], decidedBy: 'rules', apart: null },
    ...{ group: 'exact', section: 'ranked' },
  });

  it('four at most, one of each kind of match before a second of any, still the newest first', () => {
    const all = [
      ...[verdict(9, 'a', 'other_model'), verdict(8, 'b', 'other_model')],
      ...[verdict(7, 'c', 'other_model'), verdict(6, 'd', 'other_model')],
      ...[verdict(5, 'e', 'accessory_or_part'), verdict(4, 'f'), verdict(3, 'g')],
    ];
    const { kept, leftOut } = newestOfEach(all);
    expect(kept.map((v) => v.searchId)).toEqual([9, 8, 5, 4]);
    expect(leftOut).toBe(3);
  });

  it('the one that found it exact always, however many other kinds of match are newer', () => {
    const kinds = ['other_model', 'variant', 'bundle', 'accessory_or_part', 'other_line'];
    const all = kinds.map((kind, i) => verdict(9 - i, kind, kind));
    const { kept, leftOut } = newestOfEach([...all, verdict(2, 'x'), verdict(1, 'y')]);
    // And the newest of all, which is what the record of a look speaks of without these.
    expect(kept.map((v) => v.searchId)).toEqual([9, 8, 7, 2]);
    expect(leftOut).toBe(3);
  });

  it('of searches with no text each by itself', () => {
    const { kept } = newestOfEach([verdict(3, null), verdict(2, null), verdict(1, 'a')]);
    expect(kept.map((v) => v.searchId)).toEqual([3, 2, 1]);
  });

  it('one less each time: first of those whose match another has, the oldest; the exact one last and the newest never', () => {
    const all = [verdict(4, 'a', 'other_model'), verdict(3, 'b', 'other_model'), verdict(2, 'c')];
    const of = (...some: Verdict[]) =>
      fewer(some.map(shownVerdict)).map((left) => left.map((s) => s.by_search));
    expect(of(...all)).toEqual([[4, 3, 2], [4, 2], [4]]);
    const ids4 = of(
      ...[verdict(9, 'a', 'variant'), verdict(8, 'b', 'bundle'), verdict(7, 'c', 'other_model')],
      verdict(6, 'd'),
    );
    expect(ids4).toEqual([[9, 8, 7, 6], [9, 8, 6], [9, 6], [9]]);
    expect(of(verdict(3, 'a'), verdict(2, 'b', 'variant'), verdict(1, 'c'))).toEqual([
      [3, 2, 1],
      [3, 2],
      [3],
    ]);
    expect(of(verdict(2, 'a', 'variant'), verdict(1, 'b', 'bundle'))).toEqual([[2, 1], [2]]);
    expect(fewer([])).toEqual([[]]);
  });

  it('less a match that stands twice before an older one that stands once, and of those the oldest', () => {
    const of = (...matches: string[]) =>
      fewer(matches.map((match, i) => shownVerdict(verdict(9 - i, `t${i}`, match)))).map((left) =>
        left.map((s) => s.by_search),
      );
    expect(of('variant', 'variant', 'bundle', 'exact')).toEqual([
      [9, 8, 7, 6],
      [9, 7, 6],
      [9, 6],
      [9],
    ]);
    expect(of('bundle', 'variant', 'variant', 'exact')).toEqual([
      [9, 8, 7, 6],
      [9, 8, 6],
      [9, 6],
      [9],
    ]);
  });

  it('for the screen, those that say what the pin’s and the newer ones do not, however many', () => {
    const made = (searchId: number, input: string, match: string, more: Partial<Made> = {}) => ({
      ...{ ...verdict(searchId, input, match), titleCondition: null, ...more },
    });
    const ids = (all: ReturnType<typeof made>[], own: Made | null) =>
      otherwise(all, own).map((v) => v.searchId);
    const exact = made(1, 'a', 'exact');
    const kinds = ['other_model', 'variant', 'bundle', 'accessory_or_part', 'other_line'];
    const others = kinds.map((kind, i) => made(9 - i, kind, kind));
    expect(ids([...others, exact], exact)).toEqual([9, 8, 7, 6, 5]);
    expect(ids([...others, exact], null)).toEqual([9, 8, 7, 6, 5, 1]);
    // Said twice, once by the newest; of the same words only the newest speaks.
    expect(ids([made(4, 'd', 'variant'), made(3, 'c', 'variant'), exact], exact)).toEqual([4]);
    expect(ids([made(4, 'c', 'variant'), made(3, 'C ', 'bundle'), exact], exact)).toEqual([4]);
    // A reason or a class of its own is said; that it had none is nothing said.
    const apart = made(3, 'c', 'exact', { apart: 'outlier' });
    const parts = made(2, 'b', 'exact', { titleCondition: 'for_parts' });
    expect(ids([apart, parts, exact], exact)).toEqual([3, 2]);
    expect(ids([apart, exact], apart)).toEqual([]);
    expect(ids([parts, exact], parts)).toEqual([]);
  });

  it('beside a sentence that says what a match is, and that by_search is no id to write', () => {
    expect(A_MATCH_IS).toMatch(/^to what that search looked for, and to nothing else\. /);
    expect(A_MATCH_IS).toMatch(/ by_search tells them apart and is no id to write\.$/);
  });
});
