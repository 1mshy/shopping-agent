// Migration 0016: a search's observation records the condition and the title its own read stated, on
// a listing it writes as on one a watch follows, whose row it leaves alone.
import { schema } from '@agentic-dasher/db';
import type { ListingRead } from '@agentic-dasher/sources';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Clock, follow, insertListing, insertStore, insertWatch } from '../sweep/harness.ts';
import { hits, World } from './harness.ts';

const URL_W = 'https://w.example.ca/products/widget-pro';

let w: World;
beforeEach(() => {
  w = new World();
});
afterEach(() => w.dispose());

/** A search whose one web hit is `url`, read at the shop as `read`. */
async function search(read: Partial<ListingRead>, url = URL_W) {
  w.clock.ms += 60_000;
  w.webAnswers.set('Widget Pro', { outcome: { hits: hits('searxng:duckduckgo', url) } });
  w.reads.set(url, [{ read }]);
  const started = w.build().start({ input: 'Widget Pro', origin: 'user' });
  if (!started.ok) throw new Error('not started');
  await w.finish(started.searchRunId);
}
const titles = () => w.db.orm.select().from(schema.listingTitle).all();
const observations = () => w.db.orm.select().from(schema.priceObservation).all();
const stated = () =>
  observations().map((o) => [
    o.statedCondition,
    titles().find((t) => t.id === o.statedTitleId)?.title ?? null,
  ]);
const listings = () => w.db.orm.select().from(schema.listing).all();

describe('what a search read stated', () => {
  it('is kept with its observation, and the listing keeps what it adopted', async () => {
    await search({ title: 'Widget Pro', condition: 'new' });
    await search({ title: 'Widget Pro for parts', condition: 'used_fair' });
    await search({ title: ' Widget Pro ', condition: 'unknown' });
    expect(stated()).toEqual([
      ['new', 'Widget Pro'],
      ['used_fair', 'Widget Pro for parts'],
      ['unknown', 'Widget Pro'],
    ]);
    expect(titles()).toHaveLength(2);
    expect(listings()).toMatchObject([{ condition: 'new', title: 'Widget Pro' }]);
  });

  it('is `new` for a page that turned new, on a listing that is not', async () => {
    await search({ condition: 'used_fair' });
    await search({ condition: 'new' });
    expect(stated().map(([condition]) => condition)).toEqual(['used_fair', 'new']);
    expect(listings()).toMatchObject([{ condition: 'used_fair' }]);
  });

  it('is kept on a listing a watch follows, whose row the search does not touch', async () => {
    const clock = new Clock();
    const storeId = insertStore(w.db, { host: 'w.example.ca' });
    const id = insertListing(w.db, clock, { storeId, url: URL_W, condition: 'unknown' });
    follow(w.db, insertWatch(w.db, clock), id);
    const before = listings();
    await search({ title: 'Widget Pro for parts', condition: 'for_parts' });
    expect(stated()).toEqual([['for_parts', 'Widget Pro for parts']]);
    expect(listings()).toEqual(before);
  });

  it.each([
    ['none', null, null],
    ['a blank one', '   ', null],
    ['600 characters', 'x'.repeat(600), 'x'.repeat(500)],
    ['a NUL character', 'Widget\0Pro', 'Widget\0Pro'],
    ['half a character', 'Widget \ud800 Pro', 'Widget \ufffd Pro'],
  ])('a title that is %s never costs the observation', async (_, title, kept) => {
    for (let i = 0; i < 2; i++) await search({ title });
    // The address, which stands in for a missing title on the listing, is no title the page stated.
    expect(stated()).toEqual(Array(2).fill(['new', kept]));
    expect(titles()).toHaveLength(kept === null ? 0 : 1);
  });

  it('is not kept of a read that makes no observation', async () => {
    const variants = { byDefault: true, chosen: null, seen: [] } as ListingRead['variants'];
    await search({ title: 'Widget Pro', variants });
    await search({ title: 'Widget Pro', referenceClaimed: -5 });
    expect([observations(), titles()]).toEqual([[], []]);
  });

  it('is not kept of a refused read of a listing that is there, prices and titles with it', async () => {
    await search({ title: 'Widget Pro' });
    const before = [observations(), titles(), listings()];
    const variants = { byDefault: true, chosen: null, seen: [] } as ListingRead['variants'];
    await search({ title: 'Widget Pro for parts', variants });
    await search({ title: 'Widget Pro for parts', referenceClaimed: -5 });
    expect([observations(), titles(), listings()]).toEqual(before);
  });

  it('is not kept when the observation cannot be written', async () => {
    w.exec(`CREATE TEMP TRIGGER full BEFORE INSERT ON main.price_observation
      BEGIN SELECT RAISE(ABORT, 'no room'); END`);
    await search({ title: 'Widget Pro' });
    expect([observations(), titles(), listings()]).toEqual([[], [], []]);
  });
});
