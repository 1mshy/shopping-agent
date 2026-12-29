// The condition a search's row carries (S§5.6 "The condition of a row", P2-C3), on the real search,
// sweep and database: what the row's own read stated; where it stated none, what any read of the
// listing stated last; where no read's statement is kept, the listing row's.
import { schema } from '@agentic-dasher/db';
import type { Condition } from '@agentic-dasher/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { storedReads } from '../../src/chat/stored.ts';
import type { StoredResult } from '../../src/search/types.ts';
import { checkListing } from '../../src/sweep/index.ts';
import {
  Clock,
  follow,
  insertListing,
  insertStore,
  insertWatch,
  noNetwork,
  observationsOf,
  readOf,
} from '../sweep/harness.ts';
import { CA, hits, World } from './harness.ts';

const NAME = 'Acme ZX100';
const PAGE = 'https://one.example.ca/products/zx100';
const PEER = 'https://two.example.ca/products/zx100';
const DAY = 86_400_000;

let w: World;
beforeEach(() => {
  w = new World();
});
afterEach(() => w.dispose());

const listings = () => w.db.orm.select().from(schema.listing).all();
const listing = () => {
  const l = listings().find((x) => x.urlCanonical === PAGE);
  if (l === undefined) throw new Error('the page has no listing');
  return l;
};
const lookedAt = () => {
  const reads = storedReads(w.db);
  const stored = reads.listings([listing().id]).get(listing().id);
  if (stored === undefined) throw new Error('no such listing');
  return reads.lastStated([stored.id]).get(stored.id)?.condition;
};

/** Asks for refurbished ones, as a planner's intent can. */
const refurbished = {
  models: {
    interpret: async () => ({
      intent: {
        ...{ kind: 'exact' as const, name: NAME, brand: 'Acme', model: 'ZX100', mustHave: [] },
        ...{ substitutes: [], conditions: ['refurbished' as const], packQuantity: null },
        fulfilment: ['delivery' as const, 'pickup' as const],
      },
      queries: [NAME, `${NAME} buy`, `${NAME} price`],
    }),
  },
};

/** A search a day later: the page at 150.00 reads `condition`, a peer 190.00 and new. */
async function search(condition: Condition, extra: Parameters<World['build']>[0] = {}) {
  w.clock.ms += DAY;
  w.webAnswers.set(NAME, { outcome: { hits: hits('searxng:duckduckgo', PAGE, PEER) } });
  w.reads.set(PAGE, [{ read: { title: NAME, condition, sticker: 15_000 } }]);
  w.reads.set(PEER, [{ read: { title: NAME, condition: 'new', sticker: 19_000 } }]);
  const started = w.build(extra).start({ input: NAME, origin: 'user' });
  if (!started.ok) throw new Error('not started');
  await w.finish(started.searchRunId);
  const stored = w.run(started.searchRunId)?.result as StoredResult;
  if (stored.kind !== 'ranked') throw new Error(`not ranked: ${stored.kind}`);
  const { groups, apart, headline } = stored.result;
  const id = listing().id;
  const row = [...groups.exact, ...groups.substitute, ...groups.used, ...apart].find(
    (r) => r.listingId === id,
  );
  const block = w
    .events(started.searchRunId)
    .flatMap((e) => (e.event === 'block' && e.block.type === 'candidate' ? [e.block] : []))
    .find((b) => b.listingId === id);
  return {
    row: row?.condition,
    group: row?.group,
    apart: row?.apart,
    /** What the board shows while the search runs. */
    block: block?.condition,
    headline: headline && [headline.listingId === id ? 'it' : 'the peer', headline.condition],
  };
}

/** The sweep reads the page a day later. */
async function sweep(condition: Condition) {
  w.clock.ms += DAY;
  const read = readOf({ title: NAME, condition, sticker: 15_000 });
  await checkListing(
    {
      ...{ db: w.db, fetcher: noNetwork, now: w.clock.now, market: () => CA },
      ...{ endpointReaders: [], logger: () => {} },
      readListing: async () => ({ kind: 'read', read, methods: [], candidates: read.candidates }),
    },
    listing().id,
    { force: true },
  );
}

/** A watch follows the page's listing, made for it when no read has made one. */
function watched() {
  const clock = new Clock();
  clock.ms = w.clock.ms;
  const known = listings().find((l) => l.urlCanonical === PAGE)?.id;
  const id =
    known ??
    insertListing(w.db, clock, {
      storeId: insertStore(w.db, { host: 'one.example.ca' }),
      url: PAGE,
      condition: 'unknown',
    });
  if (known !== undefined) {
    const due = { nextCheckAt: clock.iso(), lastReadAt: null, firstErrorAt: null, lastError: null };
    w.db.orm
      .insert(schema.listingCheck)
      .values({ listingId: id, ...due })
      .onConflictDoNothing()
      .run();
  }
  follow(w.db, insertWatch(w.db, clock), id);
}

/** One more read of the page, as its newest one but for what is given: written last, dated `ms`. */
function written(
  ms: number,
  statedCondition: Condition | null,
  extra: Partial<typeof schema.priceObservation.$inferInsert> = {},
) {
  const last = observationsOf(w.db, listing().id).at(-1);
  if (last === undefined) throw new Error('no read to copy');
  const { id: _, ...row } = last;
  // A read from before migration 0016 kept neither what it stated nor its title.
  const statedTitleId = statedCondition === null ? null : last.statedTitleId;
  const observedAt = new Date(ms).toISOString();
  w.db.orm
    .insert(schema.priceObservation)
    .values({ ...row, observedAt, statedCondition, statedTitleId, ...extra })
    .run();
}
const column = (condition: Condition) =>
  w.db.orm
    .update(schema.listing)
    .set({ condition })
    .where(eq(schema.listing.id, listing().id))
    .run();

describe('a row has the condition its own read stated', () => {
  it('a page that said new and says refurbished is no new offer any more', async () => {
    expect(await search('new')).toMatchObject({ row: 'new', headline: ['it', 'new'] });
    expect(await search('refurbished')).toEqual({
      ...{ row: 'refurbished', block: 'refurbished', group: 'used', apart: null },
      headline: ['the peer', 'new'],
    });
    expect(listing().condition).toBe('new');
  });

  it('a page that said refurbished and says new is the cheapest new offer', async () => {
    expect(await search('refurbished')).toMatchObject({ group: 'used' });
    expect(await search('new')).toEqual({
      ...{ row: 'new', block: 'new', group: 'exact', apart: null },
      headline: ['it', 'new'],
    });
    expect(listing().condition).toBe('refurbished');
  });

  it('also where refurbished is what was asked for, both ways', async () => {
    await search('new', refurbished);
    expect(await search('refurbished', refurbished)).toMatchObject({
      ...{ row: 'refurbished', group: 'used', apart: null },
      headline: ['it', 'refurbished'],
    });
    expect(await search('new', refurbished)).toMatchObject({
      ...{ row: 'new', apart: 'condition_not_asked', headline: null },
    });
  });

  it('before one that is dated later, as after a clock set back', async () => {
    await search('refurbished');
    written(w.clock.ms + 30 * DAY, 'refurbished');
    expect(await search('new')).toMatchObject({ row: 'new', headline: ['it', 'new'] });
  });
});

describe('a row whose read stated none has the condition a read stated last', () => {
  it('refurbished, then nothing, stays refurbished and does not headline', async () => {
    await search('refurbished');
    for (let i = 0; i < 2; i++) {
      expect(await search('unknown')).toEqual({
        ...{ row: 'refurbished', block: 'refurbished', group: 'used', apart: null },
        headline: ['the peer', 'new'],
      });
    }
  });

  it.each([
    ['new', 'refurbished', 'the peer'],
    ['refurbished', 'new', 'it'],
  ] as const)('%s, then %s, then nothing: the later one', async (first, last, headline) => {
    await search(first);
    await search(last);
    expect(await search('unknown')).toMatchObject({ row: last, headline: [headline, 'new'] });
    expect(listing().condition).toBe(first);
  });

  it("a watch's read counts as a search's does, whichever came last", async () => {
    await search('new');
    watched();
    await sweep('refurbished');
    expect(await search('unknown')).toMatchObject({ row: 'refurbished' });
    await search('new');
    expect(await search('unknown')).toMatchObject({ row: 'new' });
    await sweep('unknown');
    expect(await search('unknown')).toMatchObject({ row: 'new' });
  });

  it('last by the time of the read, then by the order they were written in', async () => {
    await search('refurbished');
    written(w.clock.ms - 30 * DAY, 'new');
    expect(await search('unknown')).toMatchObject({ row: 'refurbished' });
    const at = w.clock.ms + 1;
    written(at, 'open_box');
    written(at, 'for_parts');
    expect(await search('unknown')).toMatchObject({ row: 'for_parts' });
  });

  it('a read from before migration 0016, whose statement was not kept, is passed over', async () => {
    await search('new');
    await search('refurbished');
    written(w.clock.ms + 1, null);
    expect(await search('unknown')).toMatchObject({ row: 'refurbished' });
  });

  it('a read that found the page out of stock counts as any other', async () => {
    await search('new');
    written(w.clock.ms + 1, 'refurbished', { availability: 'out' });
    expect(await search('unknown')).toMatchObject({ row: 'refurbished' });
  });

  it('however many silent reads came after it', async () => {
    await search('new');
    await search('refurbished');
    for (let i = 1; i <= 250; i++) written(w.clock.ms + i, 'unknown');
    expect(await search('unknown')).toMatchObject({ row: 'refurbished' });
    expect(listing().condition).toBe('new');
  });

  // A page that turned to used goods states them (P2-C4): until then its read said nothing here, and
  // the three below headlined as new.
  const USED = {
    ...{ row: 'used', block: 'used', group: 'used', apart: null },
    headline: ['the peer', 'new'],
  };
  it('new, then used: used, and no headline of a search for new', async () => {
    await search('new');
    expect(await search('used')).toEqual(USED);
    expect(await search('unknown')).toEqual(USED);
    expect(listing().condition).toBe('new');
  });
  it('refurbished, new, then used: the same', async () => {
    for (const condition of ['refurbished', 'new'] as const) await search(condition);
    expect(await search('used')).toEqual(USED);
    expect(listing().condition).toBe('refurbished');
  });
  it('on a followed listing, new, then used: the same', async () => {
    watched();
    await search('new');
    expect(await search('used')).toEqual(USED);
    expect(listing().condition).toBe('unknown');
  });

  it('a stored "used" gives way to what a search reads later, and not to nothing', async () => {
    await search('used');
    expect(listing().condition).toBe('used');
    await search('unknown');
    expect(listing().condition).toBe('used');
    expect(await search('new')).toMatchObject({ row: 'new', headline: ['it', 'new'] });
    expect(listing().condition).toBe('new');
    // The first other one stated is kept, as ever.
    await search('used');
    expect(listing().condition).toBe('new');
  });

  // A known limit (S§5.6): a page that turned to goods it calls damaged states what no reader takes.
  it('new, then a silent read, stays new, whatever the page has turned to', async () => {
    await search('new');
    expect(await search('unknown')).toMatchObject({ row: 'new', headline: ['it', 'new'] });
  });

  // A known limit (S§5.6): nothing the reads kept says that the page is new again.
  it('new, refurbished, then a silent read of a page that is new again: refurbished', async () => {
    for (const condition of ['new', 'refurbished'] as const) await search(condition);
    expect(await search('unknown')).toMatchObject({ row: 'refurbished' });
  });
});

describe("a row has the listing row's condition only where no read's statement is kept", () => {
  it('reads from before migration 0016 alone', async () => {
    const clock = new Clock();
    const storeId = insertStore(w.db, { host: 'one.example.ca' });
    insertListing(w.db, clock, { storeId, url: PAGE, condition: 'new' });
    column('refurbished');
    expect(await search('unknown')).toMatchObject({ row: 'refurbished', group: 'used' });
    written(w.clock.ms, null);
    expect(await search('unknown')).toMatchObject({ row: 'refurbished' });
    // The first statement that is kept speaks before it.
    await search('new');
    expect(await search('unknown')).toMatchObject({ row: 'new' });
    expect(listing().condition).toBe('refurbished');
  });

  it("nothing stated by any read is unknown, whatever another listing's page said", async () => {
    for (let i = 0; i < 2; i++) {
      expect(await search('unknown')).toMatchObject({
        ...{ row: 'unknown', block: 'unknown', headline: ['it', 'unknown'] },
      });
    }
  });
});

describe('on a listing a watch follows, whose row a search does not touch', () => {
  it('that nothing has read yet', async () => {
    watched();
    const before = listing();
    expect(await search('refurbished')).toMatchObject({
      ...{ row: 'refurbished', block: 'refurbished', headline: ['the peer', 'new'] },
    });
    expect(await search('new')).toMatchObject({ row: 'new', headline: ['it', 'new'] });
    expect(listing()).toEqual(before);
    expect(before.condition).toBe('unknown');
  });

  it("whose watch's reads stated nothing", async () => {
    watched();
    await sweep('unknown');
    expect(await search('refurbished')).toMatchObject({ row: 'refurbished', group: 'used' });
    await sweep('unknown');
    expect(await search('unknown')).toMatchObject({ row: 'refurbished', group: 'used' });
    expect(listing().condition).toBe('unknown');
  });
});

it('a row and a look at its listing say one condition, after every search', async () => {
  const said: (Condition | undefined)[][] = [];
  const looked = async (condition: Condition) =>
    said.push([(await search(condition)).row, lookedAt()]);
  for (const c of ['unknown', 'new', 'unknown', 'refurbished', 'unknown'] as const) await looked(c);
  watched();
  await sweep('new');
  for (const c of ['unknown', 'refurbished', 'new', 'unknown', 'used', 'unknown'] as const) {
    await looked(c);
  }
  expect(said).toEqual(
    [
      ...(['unknown', 'new', 'new', 'refurbished', 'refurbished'] as const),
      ...(['new', 'refurbished', 'new', 'new', 'used', 'used'] as const),
    ].map((c) => [c, c]),
  );
});
