// A watch's lookup reads strictly (S§5.4 "Two readings", P2-M1): a rejection only the lenient
// reading would lift is opened for a search's judge, never for a watch. At both places where the
// lookup asks the matcher: on the search result, and on the variant a listing is pinned to, where
// an `unknown` would even be tracked.
import { decideMatch } from '@agentic-dasher/core';
import { schema } from '@agentic-dasher/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkListing } from '../../src/sweep/index.ts';
import { createWatchService } from '../../src/watches/index.ts';
import { CA, Clock, depsOf, PROFILE, readOf, TempDb } from '../sweep/harness.ts';

const PAGE = 'https://shop.example.ca/products/acme-nv90';
const NAME = 'Acme NV90 SSD';
const TITLE = 'Acme NV90 M.2 SSD';
const NONE = { brand: null, mpn: null, gtin: null, variant: {} };

let tmp: TempDb;
let clock: Clock;
let service: ReturnType<typeof createWatchService>;
beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
  service = createWatchService({
    db: tmp.db,
    now: clock.now,
    market: () => CA,
    discover: async () => [
      {
        ...{ url: PAGE, storeHost: 'shop.example.ca', marketPrefix: '' },
        ...{ title: TITLE, sku: null, ...NONE },
      },
    ],
  });
});
afterEach(() => tmp.dispose());

/** A watch on `input`, its lookup run. */
async function watchOn(input: string): Promise<number> {
  const { watch } = service.create(PROFILE, {
    input,
    targetPrice: { amountMinor: 12_000, currency: 'CAD' },
  });
  await service.runLookup(watch.id);
  return watch.id;
}

/** A pasted link's first read takes a variant the store names by default: the listing is pinned. */
async function pinListing(): Promise<void> {
  const listing = service.get(PROFILE, await watchOn(PAGE)).listings[0];
  if (listing === undefined) throw new Error('no listing');
  const black = { key: 'id:1', label: 'Black', named: true, selector: { variantId: '1' } };
  const white = { key: 'id:2', label: 'White', named: true, selector: { variantId: '2' } };
  const read = readOf({
    title: TITLE,
    variant: { Colour: 'Black' },
    variants: { byDefault: true, chosen: black, seen: [black, white] },
  });
  const deps = depsOf(tmp, clock, async () => ({
    kind: 'read',
    read,
    methods: [],
    candidates: read.candidates,
  }));
  await checkListing(deps, listing.listingId, { force: true });
}

describe('the lookup of a name watch', () => {
  it('has here a title that a search would open', () => {
    const asked = { name: NAME, model: null, mustHave: [], packQuantity: null, ...NONE };
    const input = { asked, listing: { title: TITLE, url: PAGE, ...NONE } };
    expect(decideMatch(input).relation).toBe('other_model');
    expect(decideMatch(input, { openRejections: true }).rule).toBe('lenient_only');
  });

  it.each([
    ['a search result', async () => {}],
    ['a listing pinned to a default variant', pinListing],
  ] as const)('keeps the rejection on %s', async (_, before) => {
    await before();
    const watchId = await watchOn(NAME);
    const link = tmp.db.orm
      .select()
      .from(schema.watchListing)
      .where(eq(schema.watchListing.watchId, watchId))
      .get();
    expect(link).toMatchObject({ role: 'candidate', addedBy: 'discovery' });
    expect(tmp.db.orm.select().from(schema.matchVerdict).all()).toMatchObject([
      { relation: 'other_model', decidedBy: 'rules' },
    ]);
  });
});
