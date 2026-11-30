// A variant taken by default (S§5.2) on a listing that discovery found for a name watch (review of
// PR 52, finding 2). The owner's ruling covers a plain URL the user pasted. On a discovery listing
// the default variant's price is confirmed only by the matcher on that variant's own name or
// options; a default the store does not name (only a SKU tells it apart) never becomes a
// confirmed price for a name watch, and the search result that linked the listing no longer
// speaks for it once a variant is pinned.
import { schema } from '@agentic-dasher/db';
import type { ReadVariants } from '@agentic-dasher/sources';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CODE_ONLY_VERSIONS, identityOf } from '../../src/sweep/identity.ts';
import { checkListing } from '../../src/sweep/index.ts';
import { type Candidate, createWatchRoutes, createWatchService } from '../../src/watches/index.ts';
import {
  CA,
  Clock,
  depsOf,
  eventsOf,
  MIN,
  observationsOf,
  PROFILE,
  readOf,
  TempDb,
} from '../sweep/harness.ts';

const PAGE = 'https://shop.example.ca/products/samsung-t7';
const result: Candidate = {
  url: PAGE,
  storeHost: 'shop.example.ca',
  marketPrefix: '',
  title: 'Samsung T7 Portable SSD',
  brand: null,
  mpn: null,
  sku: null,
  gtin: null,
  variant: {},
};

const unnamed = (sku: string) => ({
  key: `sku:${sku}`,
  label: sku,
  named: false,
  selector: { sku },
});
const SKUS = ['MU-PC500T', 'MU-PC1T0T', 'MU-PC2T0T'];

let tmp: TempDb;
let clock: Clock;
let service: ReturnType<typeof createWatchService>;
let app: ReturnType<typeof createWatchRoutes>;

beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
  service = createWatchService({
    db: tmp.db,
    now: clock.now,
    market: () => CA,
    discover: async () => [result],
  });
  app = createWatchRoutes({
    db: tmp.db,
    watches: service,
    refresh: () => ({ runId: 1, joined: false }),
  });
});
afterEach(() => tmp.dispose());

async function create(input: string): Promise<number> {
  const response = await app.request('/watches', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ input, targetPrice: { amountMinor: 12_000, currency: 'CAD' } }),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { watch: { id: number } }).watch.id;
}

function listingId(): number {
  const row = tmp.db.orm
    .select()
    .from(schema.listing)
    .where(eq(schema.listing.urlCanonical, PAGE))
    .get();
  if (row === undefined) throw new Error('no listing');
  return row.id;
}

function linkOf(watchId: number, id: number) {
  return tmp.db.orm
    .select()
    .from(schema.watchListing)
    .where(and(eq(schema.watchListing.watchId, watchId), eq(schema.watchListing.listingId, id)))
    .get();
}

function identity(watchId: number, id: number) {
  const watch = tmp.db.orm.select().from(schema.watch).where(eq(schema.watch.id, watchId)).get();
  const listing = tmp.db.orm.select().from(schema.listing).where(eq(schema.listing.id, id)).get();
  const link = linkOf(watchId, id);
  const store = tmp.db.orm.select().from(schema.store).get();
  if (!watch || !listing || !link || !store) throw new Error('rows missing');
  return identityOf(tmp.db, { watch, link, listing, store, versions: CODE_ONLY_VERSIONS });
}

async function sweep(
  id: number,
  variants: ReadVariants,
  extra: Parameters<typeof readOf>[0] = {},
): Promise<void> {
  const read = readOf({ title: 'Samsung T7 Portable SSD', sticker: 9_999, variants, ...extra });
  await checkListing(
    depsOf(tmp, clock, async () => ({
      kind: 'read',
      read,
      methods: [],
      candidates: read.candidates,
    })),
    id,
    { force: true },
  );
}

describe('a default variant on a name watch', () => {
  it('a default the store does not name is no confirmed price for a name watch, even after rediscovery', async () => {
    const watchId = await create('Samsung T7 Portable SSD 2TB');
    expect(service.get(PROFILE, watchId).listings[0]?.role).toBe('tracked');
    const id = listingId();
    const seen = SKUS.map(unnamed);
    await sweep(id, { byDefault: true, chosen: seen[0] ?? null, seen });
    // The 500GB price (99.99) is below the 2TB watch's target (120.00): it must not alert.
    expect(eventsOf(tmp.db)).toEqual([]);
    // Rediscovery finds the same page; its search title says nothing of the variant pinned.
    tmp.db.orm
      .update(schema.watch)
      .set({ lookupState: 'queued', lookupDueAt: clock.iso() })
      .where(eq(schema.watch.id, watchId))
      .run();
    await service.runLookup(watchId);
    // Still tracked, so still read: an undecided default stays readable, and stays unconfirmed.
    expect(linkOf(watchId, id)).toMatchObject({ role: 'tracked', addedBy: 'discovery' });
    clock.advance(31 * MIN);
    await sweep(id, { byDefault: false, chosen: seen[0] ?? null, seen });
    expect(observationsOf(tmp.db, id)).toHaveLength(2);
    expect(identity(watchId, id)).toMatchObject({ confirmed: false, markedWrong: false });
    expect(eventsOf(tmp.db)).toEqual([]);
  });

  it('a name watch that finds a listing another watch pinned is judged on the pinned variant', async () => {
    // Watch A, a pasted link: its first read takes the 500GB, which the store names, by default.
    const a = await create(PAGE);
    const id = listingId();
    const half = { key: 'id:1', label: '500GB', named: true, selector: { variantId: '1' } };
    const twoTb = { key: 'id:3', label: '2TB', named: true, selector: { variantId: '3' } };
    await sweep(
      id,
      { byDefault: true, chosen: half, seen: [half, twoTb] },
      { variant: { Capacity: '500GB' } },
    );
    expect(eventsOf(tmp.db)).toMatchObject([{ watchId: a, listingId: id }]);
    // Watch B, a name, discovers the same page: the 500GB it tracks is B's product.
    const b = await create('Samsung T7 Portable SSD 500GB');
    expect(linkOf(b, id)).toMatchObject({ role: 'tracked', addedBy: 'discovery' });
    expect(identity(b, id)).toMatchObject({ confirmed: true });
    // Watch C, the 2TB, discovers it too: the pinned 500GB is another variant, a candidate.
    const c = await create('Samsung T7 Portable SSD 2TB');
    expect(linkOf(c, id)).toMatchObject({ role: 'candidate' });
    clock.advance(31 * MIN);
    await sweep(
      id,
      { byDefault: false, chosen: half, seen: [half, twoTb] },
      { variant: { Capacity: '500GB' } },
    );
    expect(eventsOf(tmp.db).map((e) => e.watchId)).toEqual([a, b]);
  });

  it("a default named by its options is confirmed only when the matcher confirms that variant's own name", async () => {
    const watchId = await create('Samsung T7 Portable SSD 2TB');
    const id = listingId();
    const twoTb = { key: 'id:3', label: '2TB', named: true, selector: { variantId: '3' } };
    const half = { key: 'id:1', label: '500GB', named: true, selector: { variantId: '1' } };
    await sweep(
      id,
      { byDefault: true, chosen: twoTb, seen: [half, twoTb] },
      { variant: { Capacity: '2TB' } },
    );
    expect(eventsOf(tmp.db)).toMatchObject([{ watchId, listingId: id }]);
  });

  it("the same unnamed default on a link the user pasted is the user's own plain product", async () => {
    const watchId = await create(PAGE);
    const id = listingId();
    const seen = SKUS.map(unnamed);
    await sweep(id, { byDefault: true, chosen: seen[0] ?? null, seen });
    expect(eventsOf(tmp.db)).toMatchObject([{ watchId, listingId: id }]);
  });
});
