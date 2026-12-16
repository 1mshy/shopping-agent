// When a watch began tracking a listing (migration 0014 `watch_listing.tracked_since`, unit P2-F4):
// written by the watches service, on the service's own clock, when a row is inserted as tracked and
// when its role changes to tracked from another; a write that keeps it tracked, or moves it away,
// leaves it. Only the store search is scripted.
import { schema } from '@agentic-dasher/db';
import type { WatchView } from '@agentic-dasher/shared';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Candidate, createWatchRoutes, createWatchService } from '../../src/watches/index.ts';
import { CA, Clock, MIN, PROFILE, TempDb } from '../sweep/harness.ts';

const result: Candidate = {
  url: 'https://shop.example.ca/products/acme-zx100',
  storeHost: 'shop.example.ca',
  marketPrefix: '',
  title: 'ZX100',
  brand: 'Acme',
  mpn: 'ZX100',
  sku: 'retailer-230',
  gtin: null,
  variant: {},
};

let tmp: TempDb;
let clock: Clock;
let candidate: Candidate;
let service: ReturnType<typeof createWatchService>;
let app: ReturnType<typeof createWatchRoutes>;

beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
  candidate = result;
  service = createWatchService({
    db: tmp.db,
    now: clock.now,
    market: () => CA,
    discover: async () => [candidate],
  });
  app = createWatchRoutes({
    db: tmp.db,
    watches: service,
    refresh: () => ({ runId: 1, joined: false }),
  });
});
afterEach(() => tmp.dispose());

async function create(input: string) {
  const response = await app.request('/watches', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ input, targetPrice: { amountMinor: 12_000, currency: 'CAD' } }),
  });
  expect(response.status).toBe(201);
  const { watch } = (await response.json()) as { watch: WatchView };
  return watch.id;
}

function links(watchId: number) {
  return tmp.db.orm
    .select()
    .from(schema.watchListing)
    .where(eq(schema.watchListing.watchId, watchId))
    .all();
}

function only(watchId: number) {
  const [link, ...rest] = links(watchId);
  expect(rest).toEqual([]);
  if (link === undefined) throw new Error('expected one link');
  return link;
}

function linkOf(watchId: number, listingId: number) {
  return tmp.db.orm
    .select()
    .from(schema.watchListing)
    .where(
      and(eq(schema.watchListing.watchId, watchId), eq(schema.watchListing.listingId, listingId)),
    )
    .get();
}

async function relookup(watchId: number) {
  tmp.db.orm
    .update(schema.watch)
    .set({ lookupState: 'queued', lookupDueAt: clock.iso() })
    .where(eq(schema.watch.id, watchId))
    .run();
  await service.runLookup(watchId);
}

describe('watch_listing.tracked_since', () => {
  it('B: a pasted link that creates its listing is tracked from the instant the listing was created', async () => {
    const watchId = await create('https://shop.example.ca/products/pasted');
    await service.runLookup(watchId);
    const link = only(watchId);
    const listing = tmp.db.orm
      .select()
      .from(schema.listing)
      .where(eq(schema.listing.id, link.listingId))
      .get();
    expect(link.role).toBe('tracked');
    expect(link.trackedSince).toBe(clock.iso());
    expect(link.trackedSince).toBe(listing?.firstSeenAt);
  });

  it('A: a pasted link to a listing a search wrote two days before is tracked from now', async () => {
    const searched = await create('https://shop.example.ca/products/seen');
    await service.runLookup(searched);
    const listingId = only(searched).listingId;
    service.archive(PROFILE, searched);
    clock.advance(48 * 60 * MIN);
    const watchId = await create('https://shop.example.ca/products/seen');
    await service.runLookup(watchId);
    expect(linkOf(watchId, listingId)?.trackedSince).toBe(clock.iso());
  });

  it('D: discovery moves it only when the role changes to tracked', async () => {
    const t0 = clock.iso();
    const watchId = await create('Acme ZX100');
    expect(only(watchId)).toMatchObject({ role: 'tracked', trackedSince: t0 });
    // Found again, still tracked: unchanged.
    clock.advance(60 * MIN);
    await relookup(watchId);
    expect(only(watchId)).toMatchObject({ role: 'tracked', trackedSince: t0 });
    // Away from tracked: the old value stays.
    clock.advance(60 * MIN);
    candidate = { ...result, brand: 'WidgetCo', mpn: 'QX200' };
    await relookup(watchId);
    expect(only(watchId)).toMatchObject({ role: 'candidate', trackedSince: t0 });
    // Back to tracked: the instant of the change.
    clock.advance(60 * MIN);
    candidate = result;
    await relookup(watchId);
    expect(only(watchId)).toMatchObject({ role: 'tracked', trackedSince: clock.iso() });
  });

  it('D: a discovery link inserted as a candidate has no time until it becomes tracked', async () => {
    candidate = { ...result, brand: 'WidgetCo', mpn: 'QX200' };
    const watchId = await create('Acme ZX100');
    expect(only(watchId)).toMatchObject({ role: 'candidate', trackedSince: null });
    clock.advance(60 * MIN);
    await relookup(watchId);
    expect(only(watchId)).toMatchObject({ role: 'candidate', trackedSince: null });
    clock.advance(60 * MIN);
    candidate = result;
    await relookup(watchId);
    expect(only(watchId)).toMatchObject({ role: 'tracked', trackedSince: clock.iso() });
  });

  it('D: the person’s track moves it only from another role', async () => {
    const t0 = clock.iso();
    const watchId = await create('Acme ZX100');
    const { listingId } = only(watchId);
    clock.advance(60 * MIN);
    service.setListingRole(PROFILE, watchId, listingId, 'track');
    expect(only(watchId)).toMatchObject({ role: 'tracked', trackedSince: t0 });
    clock.advance(60 * MIN);
    service.setListingRole(PROFILE, watchId, listingId, 'exclude');
    expect(only(watchId)).toMatchObject({ role: 'excluded', trackedSince: t0 });
    clock.advance(60 * MIN);
    const t3 = clock.iso();
    service.setListingRole(PROFILE, watchId, listingId, 'track');
    expect(only(watchId)).toMatchObject({ role: 'tracked', trackedSince: t3 });
    clock.advance(60 * MIN);
    service.setListingRole(PROFILE, watchId, listingId, 'track');
    expect(only(watchId)).toMatchObject({ role: 'tracked', trackedSince: t3 });
    clock.advance(60 * MIN);
    service.setListingRole(PROFILE, watchId, listingId, 'wrong_match');
    expect(only(watchId)).toMatchObject({ role: 'excluded', trackedSince: t3 });
  });
});
