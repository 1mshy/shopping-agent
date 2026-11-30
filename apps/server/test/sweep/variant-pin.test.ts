// The default variant pinned at a listing's first priced read (S§5.2 "Variant coupling", the
// owner's ruling of 2026-11-29): the read that took the cheapest by default writes its observation
// and the pin in one transaction, every later read sends the pin as its selector, and a default
// taken on a listing that already has prices is a failed read, never a silent change of variant.
import { schema } from '@agentic-dasher/db';
import type { ListingReadResult, ReadRequest, ReadVariants } from '@agentic-dasher/sources';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkListing } from '../../src/sweep/index.ts';
import type { SweepLogRecord } from '../../src/sweep/log.ts';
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

const A1: ReadVariants['seen'][number] = {
  key: 'sku:A1',
  label: 'A1 mini',
  named: true,
  selector: { sku: 'A1' },
};
const COMBO: ReadVariants['seen'][number] = {
  key: 'sku:COMBO',
  label: 'A1 mini Combo',
  named: true,
  selector: { sku: 'COMBO' },
};

function readWith(variants: ReadVariants | undefined, sticker = 24_900): ListingReadResult {
  const read = readOf({ sticker, ...(variants === undefined ? {} : { variants }) });
  return { kind: 'read', read, methods: [], candidates: read.candidates };
}

const byDefault: ReadVariants = { byDefault: true, chosen: A1, seen: [A1, COMBO] };

let tmp: TempDb;
let clock: Clock;
let logs: SweepLogRecord[];
let asked: ReadRequest[];

beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
  logs = [];
  asked = [];
});

afterEach(() => tmp.dispose());

function setup(): number {
  const storeId = insertStore(tmp.db);
  const listingId = insertListing(tmp.db, clock, { storeId });
  follow(tmp.db, insertWatch(tmp.db, clock), listingId);
  return listingId;
}

function reader(...results: ListingReadResult[]) {
  return async (request: ReadRequest) => {
    asked.push(request);
    const next = results.shift();
    if (next === undefined) throw new Error('no scripted read left');
    return next;
  };
}

describe('the default variant is pinned at the first priced read', () => {
  it('writes the observation, the pin and the variants seen; the next read sends the pin', async () => {
    const id = setup();
    const deps = depsOf(
      tmp,
      clock,
      reader(readWith(byDefault), readWith({ byDefault: false, chosen: A1, seen: [A1, COMBO] })),
      logs,
    );
    const first = await checkListing(deps, id, { force: true });
    expect(first.outcome.kind).toBe('read');
    expect(asked[0]?.variant).toBeNull();
    const row = listingRow(tmp.db, id);
    expect(row?.variantPin).toEqual({
      by: 'default',
      key: 'sku:A1',
      selector: { sku: 'A1' },
      label: 'A1 mini',
      named: true,
    });
    expect(row?.variantsSeen).toEqual({
      observedAt: clock.iso(),
      chosen: 'sku:A1',
      seen: [
        { key: 'sku:A1', label: 'A1 mini', selector: { sku: 'A1' } },
        { key: 'sku:COMBO', label: 'A1 mini Combo', selector: { sku: 'COMBO' } },
      ],
    });
    expect(observationsOf(tmp.db, id)).toHaveLength(1);

    clock.advance(31 * MIN);
    const second = await checkListing(deps, id, { force: true });
    expect(second.outcome.kind).toBe('read');
    expect(asked[1]?.variant).toEqual({ sku: 'A1' });
    // The pin is written once: a later read does not move it.
    expect(listingRow(tmp.db, id)?.variantPin).toEqual(row?.variantPin);
  });

  it('a default taken on a listing that already has prices is a failed read, and nothing moves', async () => {
    const id = setup();
    const deps = depsOf(tmp, clock, reader(readWith(undefined, 39_900), readWith(byDefault)), logs);
    expect((await checkListing(deps, id, { force: true })).outcome.kind).toBe('read');
    clock.advance(31 * MIN);
    const second = await checkListing(deps, id, { force: true });
    expect(second.outcome).toMatchObject({ kind: 'failed', reason: 'variant_not_found' });
    expect(observationsOf(tmp.db, id).map((o) => o.sticker)).toEqual([39_900]);
    expect(listingRow(tmp.db, id)?.variantPin).toBeNull();
    expect(logs.find((l) => l.event === 'failed_read')).toMatchObject({
      reason: 'variant_not_found',
    });
  });

  it('that failed read still records the variants it saw, none of them tracked, so one can be chosen', async () => {
    const id = setup();
    const deps = depsOf(tmp, clock, reader(readWith(undefined, 39_900), readWith(byDefault)), logs);
    await checkListing(deps, id, { force: true });
    clock.advance(31 * MIN);
    await checkListing(deps, id, { force: true });
    expect(listingRow(tmp.db, id)?.variantsSeen).toEqual({
      observedAt: clock.iso(),
      chosen: null,
      seen: [
        { key: 'sku:A1', label: 'A1 mini', selector: { sku: 'A1' } },
        { key: 'sku:COMBO', label: 'A1 mini Combo', selector: { sku: 'COMBO' } },
      ],
    });
  });

  it('a default that names no variant to pin is a failed read', async () => {
    const id = setup();
    const deps = depsOf(
      tmp,
      clock,
      reader(readWith({ byDefault: true, chosen: null, seen: [] })),
      logs,
    );
    const result = await checkListing(deps, id, { force: true });
    expect(result.outcome).toMatchObject({ kind: 'failed', reason: 'variant_not_found' });
    expect(observationsOf(tmp.db, id)).toHaveLength(0);
  });

  it('sends a stored pin, else the stored options (rows from before 0008), else no selector', async () => {
    const id = setup();
    const l = schema.listing;
    const deps = depsOf(tmp, clock, reader(readWith(undefined), readWith(undefined)), logs);
    tmp.db.orm
      .update(l)
      .set({ variant: { variant: 'blue' } })
      .where(eq(l.id, id))
      .run();
    await checkListing(deps, id, { force: true });
    expect(asked[0]?.variant).toEqual({ options: { variant: 'blue' } });
    tmp.db.orm
      .update(l)
      .set({
        variantPin: { by: 'person', key: 'id:7', selector: { variantId: '7' }, label: 'Blue' },
      })
      .where(eq(l.id, id))
      .run();
    clock.advance(31 * MIN);
    await checkListing(deps, id, { force: true });
    expect(asked[1]?.variant).toEqual({ variantId: '7' });
  });

  it('a read selected by its URL records the variants it saw, and pins nothing', async () => {
    const id = setup();
    const deps = depsOf(
      tmp,
      clock,
      reader(readWith({ byDefault: false, chosen: COMBO, seen: [A1, COMBO] }, 39_900)),
      logs,
    );
    await checkListing(deps, id, { force: true });
    const row = listingRow(tmp.db, id);
    expect(row?.variantPin).toBeNull();
    expect(row?.variantsSeen).toMatchObject({ chosen: 'sku:COMBO' });
  });
});
