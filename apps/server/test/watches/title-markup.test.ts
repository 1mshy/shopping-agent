// A store that writes inline markup into a product's title gives it to the store search and to the
// reader alike. Both must store it without: a person's "wrong match" is kept under the listing's
// title (S§5.4), so a rediscovery that wrote another one would lose it and the listing would alert
// again. The store's answers go through the real search and the real reader, on a real database.

import { schema } from '@agentic-dasher/db';
import { searchShopify, shopifyReader } from '@agentic-dasher/sources';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  expectRead,
  fakeContext,
  MARKET_CA,
  request,
} from '../../../../packages/sources/test/platform/fake.ts';
import { checkListing } from '../../src/sweep/index.ts';
import { type Candidate, createWatchService } from '../../src/watches/index.ts';
import { CA, Clock, depsOf, eventsOf, listingRow, PROFILE, TempDb } from '../sweep/harness.ts';

const NAME = 'Acme ZX100';
const ORIGIN = 'https://shop.example.ca';
const URL_ = `${ORIGIN}/products/acme-zx100`;

let tmp: TempDb;
let clock: Clock;
beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
});
afterEach(() => tmp.dispose());

/** What the store's own search answers for the name, as the directory hands it on. */
async function storeSearch(rawTitle: string): Promise<Candidate[]> {
  const input = { origin: ORIGIN, marketPrefix: '', query: NAME, market: MARKET_CA };
  const products = [{ title: rawTitle, url: '/products/acme-zx100', vendor: 'Acme' }];
  const endpoint = `${ORIGIN}/search/suggest.json?${new URLSearchParams({
    q: NAME,
    'resources[type]': 'product',
    'resources[limit]': '10',
  })}`;
  const body = JSON.stringify({ resources: { results: { products } } });
  const found = await searchShopify(input, fakeContext({ [endpoint]: { body } }).context);
  if (found.kind !== 'results') throw new Error(found.kind);
  expect(found.candidates).toHaveLength(1);
  return found.candidates;
}

/** The listing's page, read by the Shopify reader at a price in cents. */
async function read(rawTitle: string, price: number) {
  const variants = [{ id: 1, title: 'Default Title', price, available: true }];
  const { context } = fakeContext({
    [`${URL_}.js`]: {
      body: JSON.stringify({ title: rawTitle, variants }),
      setCookies: ['cart_currency=CAD; path=/'],
    },
  });
  return expectRead(await shopifyReader.read(request(URL_), context));
}

it.each([
  ['Acme <b>ZX100</b>', 'Acme ZX100'],
  // The reader collapses white space and the search does not; the verdict's key ignores it.
  ['Acme <br> ZX100', 'Acme  ZX100'],
])('a listing marked wrong stays wrong when the store writes its title %s', async (raw, found) => {
  // First found with no title (a page another listing was redirected to), by its identifiers.
  let discover = async (): Promise<Candidate[]> => [
    {
      url: URL_,
      storeHost: 'shop.example.ca',
      marketPrefix: '',
      title: '',
      brand: 'Acme',
      mpn: 'ZX100',
      gtin: null,
      sku: null,
      variant: {},
    },
  ];
  const service = createWatchService({
    db: tmp.db,
    now: clock.now,
    market: () => CA,
    discover: () => discover(),
  });
  const watchName = async (): Promise<number> => {
    const { watch } = service.create(PROFILE, {
      input: NAME,
      targetPrice: { amountMinor: 12_000, currency: 'CAD' },
    });
    await service.runLookup(watch.id);
    return watch.id;
  };
  const listingOf = (watchId: number) => service.get(PROFILE, watchId).listings[0];
  const sweep = async (listingId: number, price: number) => {
    const answer = await read(raw, price);
    clock.advance(3_600_000);
    await checkListing(
      depsOf(tmp, clock, async () => ({
        kind: 'read',
        read: answer,
        methods: [],
        candidates: answer.candidates,
      })),
      listingId,
      { force: true },
    );
  };

  const first = await watchName();
  const listingId = listingOf(first)?.listingId as number;
  expect(listingOf(first)?.role).toBe('tracked');
  await sweep(listingId, 15_000);
  expect(listingRow(tmp.db, listingId)?.title).toBe('Acme ZX100');
  service.setListingRole(PROFILE, first, listingId, 'wrong_match');

  // The store's own search finds it again, under the title the store writes.
  discover = () => storeSearch(raw);
  tmp.db.orm
    .update(schema.watch)
    .set({ lookupState: 'queued', lookupDueAt: clock.iso() })
    .where(eq(schema.watch.id, first))
    .run();
  await service.runLookup(first);
  expect(listingRow(tmp.db, listingId)?.title).toBe(found);

  service.archive(PROFILE, first);
  const second = await watchName();
  expect(listingOf(second)).toMatchObject({ listingId, role: 'candidate' });
  await sweep(listingId, 10_000);
  expect(eventsOf(tmp.db)).toEqual([]);
});
