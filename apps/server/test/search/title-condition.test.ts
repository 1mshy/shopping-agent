// The title signal at stage 6 (S§5.5 "Title signal"): the saved title and the intent's name give
// the row its class, the stored result keeps it, and the listing row is stored as its page said.
import { schema } from '@agentic-dasher/db';
import { afterEach, describe, expect, it } from 'vitest';
import type { StoredResult } from '../../src/search/types.ts';
import { hits, World } from './harness.ts';

const RENEWED = 'https://shop-a.example.ca/products/wh-1000xm5-r';
const NEW = 'https://shop-b.example.ca/products/wh-1000xm5';
const TITLE =
  'Sony WH-1000XM5 Wireless Noise Cancelling Headphones - Refurbished (90 Day Warranty)';

describe('a condition word in a title, through a search', () => {
  let w: World;
  afterEach(() => w.dispose());

  async function search(input: string) {
    w.webAnswers.set(input, { outcome: { hits: hits('searxng:duckduckgo', RENEWED, NEW) } });
    const started = w.build().start({ input, origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    const stored = w.run(started.searchRunId)?.result as StoredResult;
    if (stored.kind !== 'ranked') throw new Error(`not ranked: ${stored.kind}`);
    const { groups, apart } = stored.result;
    const rows = [...groups.exact, ...groups.substitute, ...groups.used, ...apart];
    return { result: stored.result, row: (host: string) => rows.find((r) => r.host === host) };
  }

  it('keeps the offer seen live out of the headline of a search for new', async () => {
    w = new World();
    w.reads.set(RENEWED, [{ read: { title: TITLE, condition: 'unknown', sticker: 44_999 } }]);
    w.reads.set(NEW, [{ read: { title: 'Sony WH-1000XM5', condition: 'new', sticker: 49_999 } }]);
    const { result, row } = await search('Sony WH-1000XM5');
    expect(row('shop-a.example.ca')).toMatchObject({
      relation: 'exact',
      condition: 'unknown',
      titleCondition: 'refurbished',
      group: 'used',
      exclusions: ['condition_not_asked'],
    });
    expect(row('shop-b.example.ca')).toMatchObject({ titleCondition: null, group: 'exact' });
    expect(result.headline?.listingId).toBe(row('shop-b.example.ca')?.listingId);
    // Nothing of the signal is stored on the listing: its condition is what its page stated.
    const listings = w.db.orm.select().from(schema.listing).all();
    expect(listings.find((l) => l.title === TITLE)?.condition).toBe('unknown');
  });

  it('gives no signal for a word the search asked', async () => {
    w = new World();
    w.reads.set(RENEWED, [{ read: { title: TITLE, condition: 'unknown' } }]);
    const { row } = await search('refurbished Sony WH-1000XM5');
    expect(row('shop-a.example.ca')).toMatchObject({ titleCondition: null });
  });

  it('reads no signal from the address that stands in for a missing title', async () => {
    w = new World();
    const bare = 'https://shop-a.example.ca/refurbished/42';
    w.webAnswers.set('Sony WH-1000XM5', { outcome: { hits: hits('searxng:duckduckgo', bare) } });
    w.reads.set(bare, [{ read: { title: null, condition: 'unknown' } }]);
    const started = w.build().start({ input: bare, origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    const stored = w.run(started.searchRunId)?.result as StoredResult;
    if (stored.kind !== 'ranked') throw new Error(`not ranked: ${stored.kind}`);
    const { groups, apart } = stored.result;
    const rows = [...groups.exact, ...groups.substitute, ...groups.used, ...apart];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ titleCondition: null });
  });
});
