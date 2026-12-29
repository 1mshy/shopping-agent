// The reference a drop is measured from (S§5.8), on the rows: found by the independent review of
// 2026-11-25. (a) A read being evaluated, and the read that confirms it, must not be part of
// their own reference, or a new watch can never alert and the reference follows every drop down
// before it is confirmed. (b) Only in-stock reads count: an out-of-stock page often carries a
// placeholder or list price.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkListing } from '../../src/sweep/index.ts';
import { createWatchService } from '../../src/watches/index.ts';
import {
  CA,
  Clock,
  depsOf,
  eventsOf,
  follow,
  insertListing,
  insertStore,
  insertWatch,
  listingRow,
  MIN,
  observationsOf,
  PROFILE,
  readOf,
  Script,
  type Scripted,
  TempDb,
  watchRow,
} from './harness.ts';

let tmp: TempDb;
let clock: Clock;
let script: Script;
beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
  script = new Script();
});
afterEach(() => tmp.dispose());

function watched() {
  const listingId = insertListing(tmp.db, clock, { storeId: insertStore(tmp.db) });
  const watchId = insertWatch(tmp.db, clock);
  follow(tmp.db, watchId, listingId);
  return { listingId, watchId, url: listingRow(tmp.db, listingId)?.urlCanonical as string };
}

async function reads(listingId: number, url: string, ...steps: Scripted[]) {
  for (const step of steps) {
    clock.advance(30 * MIN);
    script.push(url, step);
    await checkListing(depsOf(tmp, clock, script.read), listingId, { force: true });
  }
}

const H: Scripted = { price: 10_000 };
const L: Scripted = { price: 9_000 };

describe('the reference does not include the reads being judged', () => {
  it('a new watch alerts on a drop after one baseline read: H, L, L fires once, on the confirming read', async () => {
    const { listingId, watchId, url } = watched();
    await reads(listingId, url, H, L, L);
    const events = eventsOf(tmp.db);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'price_drop',
      watchId,
      observationId: observationsOf(tmp.db, listingId)[2]?.id,
    });
  });

  it.each([
    ['platform_json', 'api'],
    ['json_ld', 'api'],
    ['microdata', 'http'],
  ] as const)(
    'a steady JSON-LD HTTP price never drops against earlier %s/%s prices',
    async (method, rung) => {
      const { listingId, watchId, url } = watched();
      const read = readOf({ method, rung, sticker: 14_000 });
      const deps = depsOf(tmp, clock, async () => ({
        kind: 'read',
        read,
        candidates: read.candidates,
        methods: [],
      }));
      for (let n = 0; n < 3; n++) {
        clock.advance(30 * MIN);
        await checkListing(deps, listingId, { force: true });
      }
      const http: Scripted = { price: 11_000, path: 'json_ld' };
      await reads(listingId, url, http, http);
      expect(watchRow(tmp.db, watchId)?.referencePrice).toBe(14_000);
      expect(eventsOf(tmp.db)).toEqual([]);
      await reads(listingId, url, http, { ...http, price: 10_000 }, { ...http, price: 10_000 });
      expect(eventsOf(tmp.db)).toMatchObject([
        { listingId, observationId: observationsOf(tmp.db, listingId).at(-1)?.id },
      ]);
    },
  );

  it('a halving of the price on a new watch alerts too', async () => {
    const { listingId, url } = watched();
    await reads(listingId, url, H, { price: 5_000 }, { price: 5_000 });
    expect(eventsOf(tmp.db)).toHaveLength(1);
  });

  it('the reference stays at the old price while a drop is read and confirmed', async () => {
    const { listingId, watchId, url } = watched();
    await reads(listingId, url, H, H, H, L);
    expect(watchRow(tmp.db, watchId)?.referencePrice).toBe(10_000);
    await reads(listingId, url, L);
    expect(watchRow(tmp.db, watchId)?.referencePrice).toBe(10_000);
    expect(eventsOf(tmp.db)).toHaveLength(1);
  });

  it('a single low read that recovers fires nothing', async () => {
    const { listingId, url } = watched();
    await reads(listingId, url, H, H, L, H, H);
    expect(eventsOf(tmp.db)).toHaveLength(0);
  });

  it('a steady price never fires', async () => {
    const { listingId, url } = watched();
    await reads(listingId, url, H, H, H, H, H, H);
    expect(eventsOf(tmp.db)).toHaveLength(0);
  });
});

// S§5.8: a drop's baseline is this listing's own recent prices; an unknown condition keeps a
// listing out of the cross-store reference and new-item alerts only (owner, 2026-11-29). Four of
// the seven listings priced in the 48-hour live check had condition `unknown`.
describe('a listing whose condition is unknown', () => {
  function unknownReads(listingId: number) {
    return async (...prices: number[]) => {
      for (const sticker of prices) {
        const read = readOf({ condition: 'unknown', sticker });
        const deps = depsOf(tmp, clock, async () => ({
          kind: 'read',
          read,
          candidates: read.candidates,
          methods: [],
        }));
        clock.advance(30 * MIN);
        await checkListing(deps, listingId, { force: true });
      }
    };
  }

  it('alerts on a confirmed drop against its own history, and sets no reference', async () => {
    const listingId = insertListing(tmp.db, clock, {
      storeId: insertStore(tmp.db),
      condition: 'unknown',
    });
    const watchId = insertWatch(tmp.db, clock);
    follow(tmp.db, watchId, listingId);
    await unknownReads(listingId)(10_000, 10_000, 10_000, 9_000);
    expect(eventsOf(tmp.db)).toHaveLength(0);
    await unknownReads(listingId)(9_000);
    expect(listingRow(tmp.db, listingId)?.condition).toBe('unknown');
    expect(watchRow(tmp.db, watchId)?.referencePrice).toBeNull();
    expect(eventsOf(tmp.db)).toMatchObject([
      {
        kind: 'price_drop',
        watchId,
        listingId,
        observationId: observationsOf(tmp.db, listingId).at(-1)?.id,
      },
    ]);
  });

  it('a steady price never fires', async () => {
    const listingId = insertListing(tmp.db, clock, {
      storeId: insertStore(tmp.db),
      condition: 'unknown',
    });
    follow(tmp.db, insertWatch(tmp.db, clock), listingId);
    await unknownReads(listingId)(10_000, 10_000, 10_000, 10_000, 10_000);
    expect(eventsOf(tmp.db)).toHaveLength(0);
  });
});

// A price read while the page says "used" never counts (P2-C4, owner 2026-12-28), whatever the
// listing's own column holds: that keeps what was stated before it, or takes what comes after it.
describe('a page that states used goods', () => {
  type Said = NonNullable<Parameters<typeof readOf>[0]>['condition'];
  function saying(condition: 'new' | 'unknown' = 'unknown') {
    const listingId = insertListing(tmp.db, clock, { storeId: insertStore(tmp.db), condition });
    const watchId = insertWatch(tmp.db, clock);
    follow(tmp.db, watchId, listingId);
    const read = async (said: Said, ...prices: number[]) => {
      for (const sticker of prices) {
        const read = readOf({ condition: said, sticker });
        const deps = depsOf(tmp, clock, async () => ({
          ...{ kind: 'read' as const, read, candidates: read.candidates, methods: [] },
        }));
        clock.advance(30 * MIN);
        await checkListing(deps, listingId, { force: true });
      }
      return watchRow(tmp.db, watchId)?.referencePrice;
    };
    return { listingId, read };
  }

  it('gives no reference', async () => {
    const { listingId, read } = saying();
    expect(await read('used', 10_000, 10_000, 10_000)).toBeNull();
    expect(listingRow(tmp.db, listingId)?.condition).toBe('used');
  });

  it('new, then used: the reference stays that of the new ones', async () => {
    const { listingId, read } = saying();
    expect(await read('new', 20_000, 20_000)).toBe(20_000);
    expect(await read('used', 5_000, 5_000, 5_000, 5_000)).toBe(20_000);
    expect(listingRow(tmp.db, listingId)?.condition).toBe('new');
    expect(await read('new', 20_000)).toBe(20_000);
  });

  it('used, then new: only what was read as new counts', async () => {
    const { listingId, read } = saying();
    await read('used', 5_000, 5_000, 5_000, 5_000);
    expect(await read('new', 20_000, 20_000)).toBe(20_000);
    expect(listingRow(tmp.db, listingId)?.condition).toBe('new');
  });

  it('nor does a read after it that states nothing, until one states another condition', async () => {
    const { read } = saying();
    await read('new', 20_000, 20_000);
    await read('used', 5_000);
    expect(await read('unknown', 5_000, 5_000, 5_000, 5_000)).toBe(20_000);
  });

  it('also where it was stated before the days that the reference looks at', async () => {
    const { read } = saying();
    await read('new', 20_000);
    await read('used', 5_000);
    clock.advance(60 * 24 * 60 * MIN);
    // Every read in the window states nothing: the goods are used still.
    const before = await read('unknown', 5_000, 5_000);
    expect(before).not.toBe(5_000);
    expect(await read('new', 20_000, 20_000)).toBe(20_000);
  });

  it('reads that state nothing count as they did where no page has said "used"', async () => {
    // The listing is new by what a search read; no read of the sweep has stated a condition yet.
    const { read } = saying('new');
    expect(await read('unknown', 20_000, 20_000, 20_000)).toBe(20_000);
    expect(await read('new', 10_000, 10_000)).toBe(20_000);
  });

  it('a grade counts as it did', async () => {
    const { read } = saying();
    expect(await read('used_good', 5_000, 5_000, 5_000)).toBe(5_000);
  });
});

describe('only in-stock reads count towards the reference', () => {
  it('out-of-stock reads at a placeholder price do not turn a steady price into a drop', async () => {
    const { listingId, watchId, url } = watched();
    const placeholder: Scripted = { price: 20_000, availability: 'out' };
    await reads(listingId, url, H, H, H, ...Array.from({ length: 6 }, () => placeholder), H, H);
    expect(eventsOf(tmp.db)).toHaveLength(0);
    expect(watchRow(tmp.db, watchId)?.referencePrice).toBe(10_000);
  });

  it('low out-of-stock placeholders do not hide a real drop', async () => {
    const { listingId, url } = watched();
    const placeholder: Scripted = { price: 100, availability: 'out' };
    await reads(listingId, url, H, H, H, ...Array.from({ length: 6 }, () => placeholder), L, L);
    expect(eventsOf(tmp.db).map((e) => e.kind)).toEqual(['price_drop']);
  });
});

describe('the comparison across stores and the baseline for each listing', () => {
  function stores() {
    const low = watched();
    const highId = insertListing(tmp.db, clock, { storeId: insertStore(tmp.db) });
    follow(tmp.db, low.watchId, highId);
    const highUrl = listingRow(tmp.db, highId)?.urlCanonical as string;
    return {
      watchId: low.watchId,
      highId,
      low: (...prices: number[]) =>
        reads(low.listingId, low.url, ...prices.map((price) => ({ price }))),
      high: (...prices: number[]) => reads(highId, highUrl, ...prices.map((price) => ({ price }))),
    };
  }

  it('shows the cross-store median without alerting for the consistently cheaper store', async () => {
    const s = stores();
    await s.high(14_000, 14_000);
    await s.low(10_000, 10_000);
    expect(watchRow(tmp.db, s.watchId)).toMatchObject({
      referencePrice: 12_000,
      referenceKind: 'median_verified',
    });
    expect(eventsOf(tmp.db)).toHaveLength(0);
  });

  it('alerts on a confirmed drop even when the listing is still above the cross-store median', async () => {
    const s = stores();
    await s.low(10_000);
    await s.high(14_000, 14_000, 14_000, 13_000);
    expect(eventsOf(tmp.db)).toHaveLength(0);
    await s.high(13_000);
    expect(watchRow(tmp.db, s.watchId)?.referencePrice).toBe(12_000);
    expect(eventsOf(tmp.db)).toMatchObject([
      {
        kind: 'price_drop',
        listingId: s.highId,
        observationId: observationsOf(tmp.db, s.highId).at(-1)?.id,
      },
    ]);
  });

  it('evaluates the explicit reference a person confirmed through the watch service', async () => {
    const s = stores();
    await s.low(10_000);
    await s.high(14_000);
    const watches = createWatchService({ db: tmp.db, now: clock.now, market: () => CA });
    watches.update(PROFILE, s.watchId, {
      referencePrice: { amountMinor: 16_000, currency: 'CAD' },
    });
    await s.high(14_000);
    expect(eventsOf(tmp.db)).toMatchObject([{ kind: 'price_drop', listingId: s.highId }]);
    expect(watchRow(tmp.db, s.watchId)).toMatchObject({
      referencePrice: 16_000,
      referenceKind: 'user_confirmed',
    });
  });
});
