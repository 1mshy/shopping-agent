// The title signal at stage 6 (S§5.5 "Title signal"): the title this run read, the stored one and
// the options this run read each can give the row its class; no text the search holds changes it; the stored
// result keeps it, and the listing row is stored as its page said.
import { schema } from '@agentic-dasher/db';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import type { StoredResult } from '../../src/search/types.ts';
import { Clock, follow, insertListing, insertStore, insertWatch } from '../sweep/harness.ts';
import { hits, type ReadStep, World } from './harness.ts';

const ENGINE = 'searxng:duckduckgo';
const RENEWED = 'https://shop-a.example.ca/products/wh-1000xm5-r';
const NEW = 'https://shop-b.example.ca/products/wh-1000xm5';
const NEW_2 = 'https://shop-c.example.ca/products/wh-1000xm5';
const NAME = 'Sony WH-1000XM5';
const TITLE =
  'Sony WH-1000XM5 Wireless Noise Cancelling Headphones - Refurbished (90 Day Warranty)';

let w: World;
afterEach(() => w.dispose());

const page = (title: string | null, sticker: number, condition: 'new' | 'unknown'): ReadStep => ({
  read: { title, sticker, condition },
});

/** A search for `input`, whose web hits for every one of `queries` are `urls`. */
async function search(
  input: string,
  urls: readonly string[],
  extra: Parameters<World['build']>[0] = {},
  queries: readonly string[] = [input],
) {
  for (const q of queries) w.webAnswers.set(q, { outcome: { hits: hits(ENGINE, ...urls) } });
  const started = w.build(extra).start({ input, origin: 'user' });
  if (!started.ok) throw new Error('not started');
  await w.finish(started.searchRunId);
  const stored = w.run(started.searchRunId)?.result as StoredResult;
  if (stored.kind !== 'ranked') throw new Error(`not ranked: ${stored.kind}`);
  const { groups, apart } = stored.result;
  const rows = [...groups.exact, ...groups.substitute, ...groups.used, ...apart];
  return { result: stored.result, row: (host: string) => rows.find((r) => r.host === host) };
}

describe('a condition word in a title, through a search', () => {
  it('keeps the offer seen live out of the headline of a search for new', async () => {
    w = new World();
    w.reads.set(RENEWED, [page(TITLE, 44_999, 'unknown')]);
    w.reads.set(NEW, [page(NAME, 49_999, 'new')]);
    const { result, row } = await search(NAME, [RENEWED, NEW]);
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
});

describe('no text the search holds switches the signal off', () => {
  const REFURB = 'Sony WH-1000XM5 Refurbished';
  function setUp() {
    w = new World();
    w.reads.set(RENEWED, [page(REFURB, 29_999, 'unknown')]);
    w.reads.set(NEW, [page(NAME, 49_999, 'new')]);
    w.reads.set(NEW_2, [page(NAME, 49_999, 'new')]);
  }
  function newHeadlines({ result, row }: Awaited<ReturnType<typeof search>>) {
    expect(row('shop-a.example.ca')).toMatchObject({
      relation: 'exact',
      titleCondition: 'refurbished',
      group: 'used',
      exclusions: ['condition_not_asked'],
    });
    expect(result.headline).toMatchObject({ price: { amountMinor: 49_999 }, condition: 'new' });
  }

  it('typed text that names the word, denied or not', async () => {
    setUp();
    newHeadlines(await search(`${NAME} not used or refurbished`, [RENEWED, NEW, NEW_2]));
  });

  it('a name the planner wrote', async () => {
    setUp();
    const interpret = async () => ({
      intent: {
        kind: 'exact' as const,
        name: REFURB,
        brand: 'Sony',
        model: 'WH-1000XM5',
        mustHave: [],
        substitutes: [],
        conditions: ['new' as const],
        packQuantity: null,
        fulfilment: ['delivery' as const],
      },
      queries: [NAME, `${NAME} price`, `${NAME} buy`],
    });
    newHeadlines(
      await search('sony xm5', [RENEWED, NEW, NEW_2], { models: { interpret } }, [REFURB, NAME]),
    );
  });

  it('the title of a pasted page, which names the search', async () => {
    setUp();
    newHeadlines(await search(RENEWED, [NEW, NEW_2], {}, [REFURB]));
  });
});

describe('the options the signal is read from', () => {
  it.each([
    ['a class word under any name', { Edition: 'Black / Open Box' }, NAME, 'open_box'],
    ['a grade under a name that means condition', { Zustand: 'Sehr gut' }, NAME, 'used'],
    [
      'a grade under it beside a title that names the class',
      { Condition: 'Good' },
      TITLE,
      'refurbished',
    ],
    ['a value that says new', { Condition: 'Brand New' }, NAME, null],
    ['the same grade under another name', { Fit: 'Good' }, NAME, null],
  ])('%s', async (_, variant, title, titleCondition) => {
    w = new World();
    w.reads.set(RENEWED, [{ read: { title, sticker: 44_999, condition: 'unknown', variant } }]);
    w.reads.set(NEW, [page(NAME, 49_999, 'new')]);
    const { result, row } = await search(NAME, [RENEWED, NEW]);
    expect(row('shop-a.example.ca')).toMatchObject({
      titleCondition,
      group: titleCondition === null ? 'exact' : 'used',
      exclusions: titleCondition === null ? [] : ['condition_not_asked'],
    });
    expect(result.headline?.price.amountMinor).toBe(titleCondition === null ? 44_999 : 49_999);
  });
});

describe('the title the signal is read from', () => {
  const signal = async () =>
    (await search(NAME, [RENEWED])).row('shop-a.example.ca')?.titleCondition;

  /** The signals of two runs whose reads of one page give these titles; the first is stored. */
  async function twice(stored: string, fresh: string) {
    w = new World();
    w.reads.set(RENEWED, [page(stored, 44_999, 'unknown'), page(fresh, 44_999, 'unknown')]);
    const signals = [await signal(), await signal()];
    expect(w.db.orm.select().from(schema.listing).get()?.title).toBe(stored);
    return signals;
  }

  it('is the stored one too: a later read whose title lost the word cannot headline', async () => {
    w = new World();
    w.reads.set(RENEWED, [page(TITLE, 44_999, 'unknown'), page(NAME, 44_999, 'unknown')]);
    w.reads.set(NEW, [page(NAME, 49_999, 'new'), page(NAME, 49_999, 'new')]);
    for (const run of [1, 2]) {
      const { result, row } = await search(NAME, [RENEWED, NEW]);
      expect(row('shop-a.example.ca'), `run ${run}`).toMatchObject({
        titleCondition: 'refurbished',
        group: 'used',
        exclusions: ['condition_not_asked'],
      });
      expect(result.headline?.price.amountMinor, `run ${run}`).toBe(49_999);
    }
  });

  it('is the one this run read, over a stored one that has no word', async () => {
    expect(await twice(NAME, `${NAME} Refurbished`)).toEqual([null, 'refurbished']);
  });

  it('is of the two classes the first a title with both words would have', async () => {
    const [box, renewed] = [`${NAME} Open Box`, `${NAME} Refurbished`];
    expect(await twice(box, renewed)).toEqual(['open_box', 'refurbished']);
    w.dispose();
    expect(await twice(renewed, box)).toEqual(['refurbished', 'refurbished']);
  });

  it('is none when neither has a word', async () => {
    expect(await twice(NAME, `${NAME} Black`)).toEqual([null, null]);
  });

  it.each([null, '  ', RENEWED])('is the stored one when this run read none: %s', async (none) => {
    w = new World();
    w.reads.set(RENEWED, [
      page(`${NAME} Refurbished`, 44_999, 'unknown'),
      page(none, 44_999, 'unknown'),
    ]);
    expect(await signal()).toBe('refurbished');
    expect(await signal()).toBe('refurbished');
  });

  it('is the one read of a followed listing whose stored title is still its address', async () => {
    w = new World();
    const clock = new Clock();
    clock.ms = w.clock.ms - 86_400_000;
    const storeId = insertStore(w.db, { host: 'shop-a.example.ca' });
    const listingId = insertListing(w.db, clock, { storeId, url: RENEWED });
    w.db.orm
      .update(schema.listing)
      .set({ title: RENEWED, condition: 'unknown' })
      .where(eq(schema.listing.id, listingId))
      .run();
    const rules = { dropBasisPoints: null, targetPrice: { amountMinor: 1, currency: 'CAD' } };
    follow(w.db, insertWatch(w.db, clock, { rules }), listingId);
    w.reads.set(RENEWED, [page(`${NAME} (Renewed)`, 44_999, 'unknown')]);
    expect(await signal()).toBe('refurbished');
    expect(w.db.orm.select().from(schema.listing).get()?.title).toBe(RENEWED);
  });

  it.each([
    ['nothing', (_: string) => null],
    ['the address', (url: string) => url],
    ['the address with spaces around it', (url: string) => `  ${url} `],
  ])('is none when neither is a title, whatever the address says: read %s', async (_, title) => {
    w = new World();
    const bare = 'https://shop-a.example.ca/refurbished/42';
    w.reads.set(bare, [page(title(bare), 44_999, 'unknown')]);
    const { row } = await search(bare, []);
    expect(row('shop-a.example.ca')).toMatchObject({ titleCondition: null });
  });
});
