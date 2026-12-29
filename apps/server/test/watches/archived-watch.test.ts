// An archived watch on a listing whose address the shop gave to another product (S§5.8 "Another
// product at the listing's address", unit P2-S29): the search of a later watch makes the listing begin
// anew as that product, and the first product's own answer ends it. Through the watch service, the real
// sweep and the real Shopify reader over a scripted shop. No network.
import { schema } from '@agentic-dasher/db';
import type { Fetcher, FetcherResult } from '@agentic-dasher/fetch';
import type { ListingOtherProduct } from '@agentic-dasher/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkListing } from '../../src/sweep/index.ts';
import { titlesOf } from '../../src/sweep/rows.ts';
import { listingState } from '../../src/sweep/state.ts';
import { createWatchService } from '../../src/watches/index.ts';
import {
  CA,
  Clock,
  checkRow,
  depsOf,
  eventsOf,
  insertStore,
  listingRow,
  MIN,
  observationsOf,
  Script,
  TempDb,
} from '../sweep/harness.ts';

const HOUR = 60 * MIN;
const HOST = 'https://shop.example.ca';
const ADDRESS = `${HOST}/products/zx100`;
const OLD = 'Acme ZX100 Espresso Machine';
const NEW = 'Acme ZX100 Home Espresso Coffee Machine';
const NEWER = 'ZX100 Espresso Machine by Acme';
const STRANGER = 'Acme ZX200 Espresso Machine';

interface Product {
  readonly id: number;
  readonly title: string;
  readonly price: number;
}
const FIRST: Product = { id: 900, title: OLD, price: 40_000 };
const REMADE: Product = { id: 700, title: NEW, price: 40_000 };
const OTHER: Product = { id: 500, title: STRANGER, price: 20_000 };
const at = (product: Product, price: number): Product => ({ ...product, price });
const skuOf = (product: Product) => `S-${product.id}`;

let tmp: TempDb;
let clock: Clock;
/** What the shop has at the address, and what a search finds there. */
let shop: Product;
let options: Record<string, string>;
/** Whether the search names the product's SKU. */
let namesSku: boolean;
let service: ReturnType<typeof createWatchService>;
/** Done once while the shop's next answer is under way. */
let meanwhile: (() => Promise<unknown>) | null;

const fetcher: Fetcher = {
  get: async (request): Promise<FetcherResult> => {
    const found = request.rung === 'api' && new URL(request.url).pathname.endsWith('.js');
    const { id, title, price } = shop;
    const sku = skuOf(shop);
    const act = meanwhile;
    meanwhile = null;
    await act?.();
    const variant = { id: id + 1, title: 'Default Title', option1: 'Default Title', price };
    const text = found
      ? JSON.stringify({
          ...{ id, title, handle: 'zx100', options: [{ name: 'Title' }] },
          variants: [{ ...variant, sku, available: true }],
        })
      : '';
    const contentType = found ? 'application/json' : 'text/html; charset=utf-8';
    return {
      outcome: { kind: found ? 'ok' : 'not_found', rung: request.rung },
      response: {
        ...{ status: found ? 200 : 404, finalUrl: request.url },
        headers: { 'content-type': contentType },
        setCookies: ['cart_currency=CAD; path=/'],
        ...{ contentType, body: new TextEncoder().encode(text), text },
      },
      robots: null,
      closedUntil: null,
    };
  },
};

function start() {
  tmp = new TempDb();
  clock = new Clock();
  shop = FIRST;
  options = {};
  namesSku = true;
  meanwhile = null;
  insertStore(tmp.db, { host: 'shop.example.ca' });
  service = createWatchService({
    db: tmp.db,
    now: clock.now,
    market: () => CA,
    log: () => {},
    discover: async () => [
      {
        ...{ url: ADDRESS, storeHost: 'shop.example.ca', marketPrefix: '', title: shop.title },
        ...{ gtin: null, mpn: null, sku: namesSku ? skuOf(shop) : null, brand: null },
        variant: options,
      },
    ],
  });
}
beforeEach(start);
afterEach(() => tmp.dispose());
/** Once more on a new database. */
function again() {
  tmp.dispose();
  start();
}

async function search(watchId: number) {
  const now = clock.iso();
  tmp.db.orm
    .update(schema.watch)
    .set({ lookupState: 'queued', lookupDueAt: now, lookupQueuedAt: now, lookupAttempts: 0 })
    .where(eq(schema.watch.id, watchId))
    .run();
  await service.runLookup(watchId);
}

/** A new watch by this name, its search made at once as the app does. */
async function watchFor(input: string): Promise<number> {
  clock.advance(HOUR);
  const { created, watch } = service.create(1, { input, dropBasisPoints: 500 });
  expect(created).toBe(true);
  await service.runLookup(watch.id);
  return watch.id;
}

const row = () => listingRow(tmp.db, 1) as NonNullable<ReturnType<typeof listingRow>>;
const kept = () => row().otherProduct as ListingOtherProduct | null;
const set = (values: Partial<typeof schema.listing.$inferInsert>) =>
  tmp.db.orm.update(schema.listing).set(values).run();

/** So many reads, twelve hours apart, of what the shop then has. */
async function reads(product: Product, times = 1): Promise<string[]> {
  shop = product;
  const kinds: string[] = [];
  for (let i = 0; i < times; i++) {
    clock.advance(12 * HOUR);
    const {
      readListing: _,
      endpointReaders: __,
      ...real
    } = depsOf(tmp, clock, new Script().read, []);
    kinds.push((await checkListing({ ...real, fetcher }, 1, { force: true })).outcome.kind);
  }
  return kinds;
}
const prices = () => observationsOf(tmp.db, 1).map((o) => o.sticker);
const drops = (watchId: number) =>
  eventsOf(tmp.db).filter((e) => e.kind === 'price_drop' && e.watchId === watchId).length;
const roleOf = (watchId: number) =>
  tmp.db.orm
    .select()
    .from(schema.watchListing)
    .where(eq(schema.watchListing.watchId, watchId))
    .get()?.role;

/** A watch by the old name with four reads of the first product, then `product` there, refused. */
async function refused(product: Product = REMADE): Promise<number> {
  const watchId = await watchFor(OLD);
  expect(await reads(FIRST, 4)).toEqual(['read', 'read', 'read', 'read']);
  expect(await reads(product)).toEqual(['failed']);
  expect(checkRow(tmp.db, 1)?.lastError).toBe('other_id_here');
  return watchId;
}
/** The same, that watch archived, and a new one by `name`. */
async function replaced(product: Product = REMADE, name = product.title) {
  const old = await refused(product);
  service.archive(1, old);
  return { old, next: await watchFor(name) };
}

describe('a new watch beside an archived one', () => {
  it("learns the shop's new title, reads the listing and is told of its falls", async () => {
    const { next } = await replaced();
    expect(row()).toMatchObject({ title: NEW, sku: 'S-700', platformProductId: '900' });
    expect(roleOf(next)).toBe('tracked');
    expect(await reads(REMADE, 4)).toEqual(['read', 'read', 'read', 'read']);
    expect(row()).toMatchObject({ platformProductId: '700', externalId: '701' });
    expect(drops(next)).toBe(0);
    await reads(at(REMADE, 30_000), 2);
    expect(drops(next)).toBe(1);
  });

  it("is told nothing of the difference to the other product's price", async () => {
    const { next } = await replaced(OTHER);
    expect(await reads(OTHER, 6)).toEqual(Array(6).fill('read'));
    expect(prices().slice(-2)).toEqual([20_000, 20_000]);
    expect(drops(next)).toBe(0);
    await reads(at(OTHER, 15_000), 2);
    expect(drops(next)).toBe(1);
  });

  it('counts no read from before: no price, no title', async () => {
    await replaced();
    expect(listingState(tmp.db, 1)?.state.lastPrice).toBeNull();
    expect(titlesOf(tmp.db, { id: 1 })).toEqual([]);
    // They stay in the history.
    expect(prices()).toEqual([40_000, 40_000, 40_000, 40_000]);
  });

  it('does not take the refused product for the one the search found', async () => {
    const old = await refused(OTHER);
    service.archive(1, old);
    shop = REMADE;
    await watchFor(NEW);
    expect(row()).toMatchObject({ title: NEW, sku: 'S-700' });
    expect(await reads(OTHER)).toEqual(['failed']);
    expect(await reads(REMADE)).toEqual(['read']);
    expect(prices()).toHaveLength(5);
  });

  it('drops the read that was under way when the search found it', async () => {
    const old = await refused();
    meanwhile = async () => {
      service.archive(1, old);
      shop = REMADE;
      await watchFor(NEW);
    };
    expect(await reads(at(FIRST, 10_000))).toEqual(['aborted']);
    expect(row().title).toBe(NEW);
    expect(prices()).toHaveLength(4);
    expect(await reads(REMADE)).toEqual(['read']);
  });

  it('knows nothing else of the product until it is read', async () => {
    const old = await refused();
    const identifiers = { brand: 'Acme', mpn: 'ZX100', gtin: null };
    const one = { key: 'id:901', label: 'One', selector: { variantId: '901' } };
    const variantsSeen = { observedAt: clock.iso(), chosen: one.key, seen: [one] };
    set({ condition: 'refurbished', identifiers, variantsSeen });
    service.archive(1, old);
    namesSku = false;
    await watchFor(NEW);
    const nothing = { externalId: null, identifiers: null, variantsSeen: null, sku: null };
    expect(row()).toMatchObject({ title: NEW, condition: 'unknown', ...nothing });
    // All of it is what the listing goes back to.
    const before = { condition: 'refurbished', identifiers, variantsSeen, sku: 'S-900' };
    expect(kept()?.anew?.before).toMatchObject(before);
  });

  it('keeps the options that are asked of the shop, where the result names none', async () => {
    const old = await refused();
    set({ variant: { Color: 'Red' } });
    service.archive(1, old);
    const next = await watchFor(NEW);
    expect(row()).toMatchObject({ title: NEW, variant: { Color: 'Red' } });
    // Nor by a later search of the watch that made it begin anew.
    shop = { ...REMADE, title: NEWER };
    await search(next);
    expect(row()).toMatchObject({ title: NEWER, variant: { Color: 'Red' } });
  });

  it('counts no read from before also where the clock was set back', async () => {
    const old = await refused();
    service.archive(1, old);
    clock.advance(-60 * HOUR);
    await watchFor(NEW);
    expect(row().title).toBe(NEW);
    expect(titlesOf(tmp.db, { id: 1 })).toEqual([]);
    expect(listingState(tmp.db, 1)?.state.lastPrice).toBeNull();
  });

  it('learns the title of the product made once more, as a watch alone does', async () => {
    const { next } = await replaced();
    await reads(REMADE, 2);
    const newer = { id: 300, title: NEWER, price: 40_000 };
    expect(await reads(newer)).toEqual(['failed']);
    const began = kept()?.anew;
    await search(next);
    expect(row()).toMatchObject({ title: NEWER, sku: 'S-300' });
    // The same watch goes on: what it read of the product before still counts.
    expect(kept()?.anew).toEqual(began);
    expect(titlesOf(tmp.db, { id: 1 })).toEqual([NEW]);
    expect(await reads(newer)).toEqual(['read']);
    expect(row().platformProductId).toBe('300');
  });
});

describe('the first product answers again', () => {
  it('and the listing is what it was, with its history', async () => {
    const { next } = await replaced();
    const began = kept()?.anew?.at;
    await reads(REMADE, 2);
    const last = clock.iso();
    expect(await reads(at(FIRST, 30_000))).toEqual(['read']);
    expect(row()).toMatchObject({ title: OLD, platformProductId: '900', externalId: '901' });
    expect(kept()).toEqual({ apart: { from: began, to: last } });
    expect(titlesOf(tmp.db, { id: 1 })).toEqual([OLD]);
    // A fall from the first product's own prices is told.
    await reads(at(FIRST, 30_000));
    expect(drops(next)).toBe(1);
    // And the other product is refused as before.
    expect(await reads(REMADE)).toEqual(['failed']);
  });

  it('at once, before any read of the other', async () => {
    const { next } = await replaced();
    await reads(at(FIRST, 30_000), 2);
    expect(row()).toMatchObject({ title: OLD, platformProductId: '900' });
    expect(kept()).toBeNull();
    expect(drops(next)).toBe(1);
  });

  it('also in an answer that states no title: its fall is told, as without the other', async () => {
    const { next } = await replaced();
    await reads(REMADE, 2);
    const untitled = { ...at(FIRST, 30_000), title: '' };
    expect(await reads(untitled, 2)).toEqual(['read', 'read']);
    expect(row()).toMatchObject({ title: OLD, platformProductId: '900' });
    expect(drops(next)).toBe(1);
  });

  it('and the card does not say that a word of the person ended: there was none', async () => {
    const { next } = await replaced();
    await reads(REMADE, 2);
    await reads(FIRST);
    const [view] = service.get(1, next).listings;
    expect(view?.product).toEqual({ now: '900', refused: null, taken: null, ended: null });
  });

  it('also under a new number, where the listing had the title from a search', async () => {
    const old = await refused();
    await search(old);
    expect(row().title).toBe(NEW);
    expect(await reads(OTHER)).toEqual(['failed']);
    service.archive(1, old);
    await watchFor(STRANGER);
    expect(row().title).toBe(STRANGER);
    expect(await reads(REMADE)).toEqual(['read']);
    expect(row()).toMatchObject({ title: NEW, platformProductId: '700' });
    expect(kept()).toBeNull();
  });

  it('also where a search found a third product meanwhile, which is not taken in', async () => {
    const { next } = await replaced();
    shop = OTHER;
    await search(next);
    expect(roleOf(next)).toBe('tracked');
    expect(row().title).toBe(NEW);
    expect(await reads(OTHER)).toEqual(['failed']);
    await reads(at(FIRST, 30_000), 2);
    expect(drops(next)).toBe(1);
  });

  it('but a search that finds it for a watch on the other takes the listing out, as on any', async () => {
    const { next } = await replaced(OTHER);
    expect(roleOf(next)).toBe('tracked');
    shop = FIRST;
    await search(next);
    expect(roleOf(next)).toBe('candidate');
    expect(row().title).toBe(STRANGER);
  });

  it('also where the listing began anew twice: the way back is to the first', async () => {
    const { next } = await replaced();
    await reads(REMADE, 2);
    expect(await reads(OTHER)).toEqual(['failed']);
    service.archive(1, next);
    await watchFor(STRANGER);
    expect(row().title).toBe(STRANGER);
    expect(kept()?.anew?.before).toMatchObject({ id: '900', title: OLD });
    // For the later watch it begins now: no read of the second product counts.
    expect(titlesOf(tmp.db, { id: 1 })).toEqual([]);
    expect(await reads(OTHER)).toEqual(['read']);
    expect(await reads(FIRST)).toEqual(['read']);
    expect(row()).toMatchObject({ title: OLD, platformProductId: '900' });
  });

  it("and an earlier time that a person's word left out stays left out", async () => {
    const old = await refused();
    const press = (from: string, to: string) => service.setProductNumber(1, old, 1, { from, to });
    expect(press('900', '700').changed).toBe(true);
    expect(await reads(at(REMADE, 10_000), 2)).toEqual(['read', 'read']);
    expect(press('700', '900').changed).toBe(true);
    const from = kept()?.apart?.from;
    expect(from).toBeDefined();
    expect(await reads(REMADE)).toEqual(['failed']);
    service.archive(1, old);
    await watchFor(NEW);
    expect(kept()?.apart?.from).toBe(from);
    expect(await reads(REMADE)).toEqual(['read']);
    const to = clock.iso();
    expect(await reads(FIRST)).toEqual(['read']);
    expect(kept()).toEqual({ apart: { from, to } });
  });

  it("also where a person took a third product's number meanwhile, and took it back", async () => {
    const { next } = await replaced();
    await reads(REMADE, 2);
    const anew = kept()?.anew;
    expect(await reads(OTHER)).toEqual(['failed']);
    const press = (from: string, to: string) => service.setProductNumber(1, next, 1, { from, to });
    expect(press('700', '500').changed).toBe(true);
    expect(kept()?.anew).toEqual(anew);
    expect(await reads(OTHER)).toEqual(['read']);
    expect(press('500', '700').changed).toBe(true);
    expect(row()).toMatchObject({ title: NEW, platformProductId: '700' });
    expect(kept()?.anew).toEqual(anew);
    expect(await reads(FIRST)).toEqual(['read']);
    expect(row()).toMatchObject({ title: OLD, platformProductId: '900' });
  });
});

describe('the listing stays as it is', () => {
  /** What a search must leave alone: the listing's row but for the time it was seen. */
  const held = () => ({ ...row(), lastSeenAt: null });

  it('beside a watch that is not archived: active, paused, or no longer following it', async () => {
    const acts: Record<string, (watchId: number) => void> = {
      active: () => {},
      paused: (id) => service.update(1, id, { paused: true }),
      excluded: (id) => service.setListingRole(1, id, 1, 'exclude'),
    };
    for (const [what, act] of Object.entries(acts)) {
      const old = await refused();
      act(old);
      const before = held();
      await watchFor(NEW);
      expect(held(), what).toEqual(before);
      again();
    }
  });

  it('where one of two others is not archived', async () => {
    const old = await refused();
    const second = await watchFor('Acme ZX100 Espresso');
    service.archive(1, old);
    expect(roleOf(second)).toBeDefined();
    const before = held();
    await watchFor(NEW);
    expect(held()).toEqual(before);
  });

  it('where its last read was not refused', async () => {
    const old = await watchFor(OLD);
    await reads(FIRST, 4);
    service.archive(1, old);
    shop = REMADE;
    const before = held();
    await watchFor(NEW);
    expect(held()).toEqual(before);
  });

  it('where the search finds a title it has had, also before it began anew', async () => {
    const old = await refused();
    service.archive(1, old);
    shop = FIRST;
    const before = held();
    const second = await watchFor(OLD);
    expect(held()).toEqual(before);
    service.archive(1, second);
    shop = REMADE;
    const third = await watchFor(NEW);
    expect(await reads(OTHER)).toEqual(['failed']);
    service.archive(1, third);
    shop = FIRST;
    const begun = held();
    await watchFor(OLD);
    expect(held()).toEqual(begun);
  });

  it('where the result is not exactly what the watch asks for', async () => {
    const old = await refused(OTHER);
    service.archive(1, old);
    const before = held();
    await watchFor(NEW);
    expect(held()).toEqual(before);
  });

  it('where the result names options that are not its own', async () => {
    const old = await refused();
    service.archive(1, old);
    options = { Color: 'Blue' };
    const before = held();
    await watchFor(NEW);
    expect(held()).toEqual(before);
  });

  it('where it is pinned to a variant', async () => {
    const old = await refused();
    const pin = { by: 'default', key: 'id:901', selector: { variantId: '901' }, label: 'One' };
    set({ variantPin: { ...pin, by: 'default' as const } });
    const before = held();
    await search(old);
    expect(held()).toEqual(before);
    service.archive(1, old);
    await watchFor(NEW);
    expect(held()).toEqual(before);
  });

  it('where a person marked it wrong for that name', async () => {
    // By this name both titles are exact.
    const old = await watchFor(NEW);
    expect(await reads(FIRST, 2)).toEqual(['read', 'read']);
    expect(await reads(REMADE)).toEqual(['failed']);
    service.setListingRole(1, old, 1, 'wrong_match');
    service.archive(1, old);
    const before = held();
    await watchFor(NEW);
    expect(held()).toEqual(before);
  });

  it("where a person's word for another number holds", async () => {
    const old = await refused();
    expect(service.setProductNumber(1, old, 1, { from: '900', to: '700' }).changed).toBe(true);
    expect(await reads(REMADE)).toEqual(['read']);
    expect(await reads(OTHER)).toEqual(['failed']);
    service.archive(1, old);
    const before = held();
    await watchFor(STRANGER);
    expect(held()).toEqual(before);
  });
});
