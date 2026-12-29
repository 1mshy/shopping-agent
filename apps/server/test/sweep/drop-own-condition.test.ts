// A drop is told only of goods that were dearer in the condition they have now (S§5.8 "Alert rules",
// P2-C4-f1), on the rows: the reads go through the sweep and the alerts come out of the outbox's
// table. The question itself is the corpus area `drop-own-condition`.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkListing } from '../../src/sweep/index.ts';
import * as rows from '../../src/sweep/rows.ts';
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
  MIN,
  observationsOf,
  PROFILE,
  readOf,
  TempDb,
} from './harness.ts';

vi.mock('../../src/sweep/rows.ts', async (original) => {
  const real = await original<typeof rows>();
  return { ...real, newestStatedCondition: vi.fn(real.newestStatedCondition) };
});

type Read = NonNullable<Parameters<typeof readOf>[0]>;
const DAY = 24 * 60 * MIN;

let tmp: TempDb;
let clock: Clock;
beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
});
afterEach(() => tmp.dispose());

/** A watch on one listing its person chose, so that no condition holds its alerts. */
function watched(rules: Record<string, unknown> = {}) {
  const listingId = insertListing(tmp.db, clock, {
    storeId: insertStore(tmp.db),
    condition: 'unknown',
  });
  const watchId = insertWatch(tmp.db, clock, { rules });
  follow(tmp.db, watchId, listingId);
  return { listingId, watchId, ...reader(listingId) };
}

function reader(listingId: number) {
  let silence: string | null | undefined;
  /** Reads the page `n` times, 30 minutes apart, and gives how many alerts were recorded in all. */
  const read = async (condition: Read['condition'], price: number, n = 1, more: Read = {}) => {
    for (let i = 0; i < n; i++) {
      const made = readOf({ condition, sticker: price, ...more });
      const deps = depsOf(tmp, clock, async () => ({
        ...{ kind: 'read' as const, read: made, candidates: made.candidates, methods: [] },
      }));
      clock.advance(30 * MIN);
      const checked = await checkListing(deps, listingId, { force: true });
      const outcome = checked?.outcome;
      silence = outcome?.kind === 'read' ? outcome.evaluations[0]?.price?.silence : undefined;
    }
    return eventsOf(tmp.db).length;
  };
  return { read, silence: () => silence };
}

describe('a drop of goods that never cost more in the condition they have now', () => {
  it.each(['used', 'refurbished', 'used_good'] as const)(
    'is not told: %s at 300, then new at 200',
    async (before) => {
      const { read, silence } = watched();
      await read(before, 30_000, 4);
      expect(await read('new', 20_000, 2)).toBe(0);
      expect(silence()).toBe('never_dearer_in_condition');
    },
  );

  it('is not told where the dearer read of the new item was sold out', async () => {
    const { read } = watched();
    await read('new', 30_000, 1, { availability: 'out' });
    await read('used', 30_000, 3);
    expect(await read('new', 20_000, 3)).toBe(0);
  });

  it('is not told where "used" was stated before the 30 days, and silence kept it', async () => {
    const { read } = watched();
    await read('used', 30_000);
    clock.advance(40 * DAY);
    await read('unknown', 30_000, 3);
    expect(await read('new', 20_000, 3)).toBe(0);
  });

  it('is not told where another listing of the watch, looked at first, never stated any', async () => {
    const quiet = watched();
    const listingId = insertListing(tmp.db, clock, {
      storeId: insertStore(tmp.db),
      condition: 'unknown',
    });
    follow(tmp.db, quiet.watchId, listingId);
    const { read, silence } = reader(listingId);
    await read('used', 30_000);
    clock.advance(40 * DAY);
    await quiet.read('unknown', 30_000);
    await read('unknown', 30_000, 3);
    expect(await read('new', 20_000, 2)).toBe(0);
    expect(silence()).toBe('never_dearer_in_condition');
  });

  it('is not told of used goods either, where only the new ones were dearer', async () => {
    const { read } = watched();
    await read('new', 30_000, 4);
    expect(await read('used', 20_000, 3)).toBe(0);
  });
});

describe('a fall of the goods themselves is told as before', () => {
  it('beside a stray "used", at the old price or at the new one', async () => {
    const old = watched();
    await old.read('new', 20_000, 3);
    await old.read('used', 20_000);
    expect(await old.read('new', 15_000, 2)).toBe(1);
    const low = watched();
    await low.read('new', 20_000, 3);
    await low.read('used', 15_000);
    expect(await low.read('new', 15_000)).toBe(2);
  });

  it('of used goods whose page then states nothing, or another grade', async () => {
    const silent = watched();
    await silent.read('used', 30_000, 2);
    expect(await silent.read('unknown', 20_000, 3)).toBe(1);
    const graded = watched();
    await graded.read('used_good', 30_000, 3);
    expect(await graded.read('used', 20_000, 2)).toBe(2);
  });

  it('of a page that first states a condition as the price falls, or never does', async () => {
    const late = watched();
    await late.read('unknown', 30_000, 3);
    expect(await late.read('new', 20_000, 2)).toBe(1);
    const never = watched();
    await never.read('unknown', 30_000, 3);
    expect(await never.read('unknown', 20_000, 2)).toBe(2);
  });

  it('where the dearer read of these goods was made by another method', async () => {
    const { read } = watched();
    await read('new', 30_000, 1, { method: 'json_ld', rung: 'http' });
    await read('used', 30_000, 3);
    expect(await read('new', 20_000, 2)).toBe(1);
  });
});

describe('what the question does not touch', () => {
  it('a target price is told of goods that never cost more', async () => {
    const { listingId, read } = watched({ targetPrice: { amountMinor: 25_000, currency: 'CAD' } });
    await read('used', 30_000, 4);
    expect(await read('new', 20_000)).toBe(1);
    expect(eventsOf(tmp.db)[0]?.observationId).toBe(observationsOf(tmp.db, listingId)[4]?.id);
  });

  it('nor does a target price wait where the same read confirms a drop that is not told', async () => {
    const { read } = watched({
      ...{ targetPrice: { amountMinor: 20_000, currency: 'CAD' }, dropBasisPoints: 500 },
    });
    await read('used', 30_000, 4);
    expect(await read('used', 20_500)).toBe(0);
    expect(await read('new', 20_000)).toBe(1);
  });

  it('a drop from the price a person confirmed needs no dearer read', async () => {
    const { watchId, read } = watched();
    await read('used', 25_000, 2);
    const service = createWatchService({ db: tmp.db, now: clock.now, market: () => CA });
    service.update(PROFILE, watchId, {
      referencePrice: { amountMinor: 30_000, currency: 'CAD' },
    });
    const told = await read('used', 25_000);
    expect(told).toBe(1);
    expect(await read('new', 20_000, 2)).toBe(2);
  });
});

it('asks once what was stated before the window, for the reference and for the drop', async () => {
  const { listingId, read } = watched();
  await read('new', 30_000);
  clock.advance(40 * DAY);
  await read('unknown', 30_000, 3);
  const oldest = observationsOf(tmp.db, listingId)[1]?.id;
  const asked = vi.mocked(rows.newestStatedCondition);
  await read('unknown', 20_000);
  asked.mockClear();
  expect(await read('unknown', 20_000)).toBe(1);
  expect(asked.mock.calls.filter(([, , upTo]) => upTo?.id === oldest)).toHaveLength(1);
});
