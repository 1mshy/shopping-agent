// Migration 0016: a sweep's observation records the condition and the title its own read stated. The
// listing keeps what it adopted, which the reference price and the verdict cache rest on.
import { schema } from '@agentic-dasher/db';
import type { ListingRead } from '@agentic-dasher/sources';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkListing } from '../../src/sweep/index.ts';
import {
  Clock,
  depsOf,
  follow,
  insertListing,
  insertStore,
  insertWatch,
  listingRow,
  MIN,
  observationsOf,
  readOf,
  TempDb,
} from './harness.ts';

let tmp: TempDb;
let clock: Clock;
let listing: number;
beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
  listing = tracked();
});
afterEach(() => tmp.dispose());

function tracked(condition: 'new' | 'unknown' = 'new'): number {
  const id = insertListing(tmp.db, clock, { storeId: insertStore(tmp.db), condition });
  follow(tmp.db, insertWatch(tmp.db, clock), id);
  return id;
}
async function check(read: Partial<ListingRead>, id = listing) {
  clock.advance(30 * MIN);
  const full = readOf(read);
  const { outcome } = await checkListing(
    depsOf(tmp, clock, async () => ({ kind: 'read', read: full, methods: [], candidates: [] })),
    id,
    { force: true },
  );
  return outcome.kind;
}
const titles = () => tmp.db.orm.select().from(schema.listingTitle).all();
const titleOf = (id: number | null) => titles().find((t) => t.id === id)?.title ?? null;
/** The condition and title each observation of the listing says its read stated. */
const stated = (id = listing) =>
  observationsOf(tmp.db, id).map((o) => [o.statedCondition, titleOf(o.statedTitleId)]);

describe('what a sweep read stated', () => {
  it('is kept with its observation, and the listing keeps what it adopted', async () => {
    const id = tracked('unknown');
    await check({ title: 'Widget Pro', condition: 'new' }, id);
    const adopted = listingRow(tmp.db, id);
    await check({ title: 'Widget Pro for parts', condition: 'used_fair' }, id);
    await check({ title: 'Widget Pro', condition: 'unknown' }, id);
    expect(stated(id)).toEqual([
      ['new', 'Widget Pro'],
      ['used_fair', 'Widget Pro for parts'],
      ['unknown', 'Widget Pro'],
    ]);
    expect(listingRow(tmp.db, id)).toMatchObject({ condition: 'new', title: adopted?.title });
  });

  it('is `new` for a page that turned new, on a listing that is not', async () => {
    const id = tracked('unknown');
    await check({ condition: 'used_fair' }, id);
    await check({ condition: 'new' }, id);
    expect(stated(id).map(([condition]) => condition)).toEqual(['used_fair', 'new']);
    expect(listingRow(tmp.db, id)?.condition).toBe('used_fair');
  });

  it('holds one row for a title however often it is read, and one per listing', async () => {
    const other = tracked();
    for (const title of ['Widget Pro', ' Widget Pro ', 'Widget Pro']) await check({ title });
    await check({ title: 'Widget Pro' }, other);
    expect(titles().map((t) => [t.listingId, t.title])).toEqual([
      [listing, 'Widget Pro'],
      [other, 'Widget Pro'],
    ]);
    expect(stated()).toEqual(Array(3).fill(['new', 'Widget Pro']));
  });

  it.each([
    ['none', null, null],
    ['a blank one', ' \n\t\u00A0 ', null],
    ['600 characters', 'x'.repeat(600), 'x'.repeat(500)],
    ['a NUL character', 'Widget\0Pro', 'Widget\0Pro'],
    ['half a character', 'Widget \ud800 Pro', 'Widget \ufffd Pro'],
    ['a cut through a character', `${'x'.repeat(499)}🛒`, `${'x'.repeat(499)}\ufffd`],
    ['markup', '<b>Widget</b> "Pro"', '<b>Widget</b> "Pro"'],
  ])('a title that is %s never costs the observation', async (_, title, kept) => {
    expect([await check({ title }), await check({ title })]).toEqual(['read', 'read']);
    expect(stated()).toEqual(Array(2).fill(['new', kept]));
    expect(titles()).toHaveLength(kept === null ? 0 : 1);
  });

  it('is not kept of a read that makes no observation', async () => {
    await check({ title: 'Widget Pro' });
    // A default variant on a listing that has prices, and a figure no record can hold.
    const variants = { byDefault: true, chosen: null, seen: [] } as ListingRead['variants'];
    expect(await check({ title: 'Another', variants })).toBe('failed');
    expect(await check({ title: 'Another', referenceClaimed: -5 })).toBe('failed');
    expect(titles().map((t) => t.title)).toEqual(['Widget Pro']);
  });

  it('goes with the observation: when one cannot be written, neither is', async () => {
    tmp.db.exec(`CREATE TEMP TRIGGER full BEFORE INSERT ON main.price_observation
      BEGIN SELECT RAISE(ABORT, 'no room'); END`);
    await expect(check({ title: 'Widget Pro' })).rejects.toThrow();
    expect(titles()).toEqual([]);
    expect(observationsOf(tmp.db, listing)).toEqual([]);
  });

  it('leaves an observation from before it was recorded as not recorded', async () => {
    await check({ title: 'Widget Pro' });
    const [first] = observationsOf(tmp.db, listing);
    if (first === undefined) throw new Error('no observation');
    const { id: _, statedCondition: _c, statedTitleId: _t, ...old } = first;
    tmp.db.orm.insert(schema.priceObservation).values(old).run();
    await check({ title: 'Widget Pro' });
    expect(stated()).toEqual([
      ['new', 'Widget Pro'],
      [null, null],
      ['new', 'Widget Pro'],
    ]);
    expect(
      tmp.db.orm
        .select()
        .from(schema.listingTitle)
        .where(eq(schema.listingTitle.listingId, listing))
        .all(),
    ).toHaveLength(1);
  });
});
