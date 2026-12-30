// The chosen option speaks before the title (S§5.4, P2-V6), as a watch sees it: a page whose title
// names the P1S and the P1S Combo, and whose price is for the option chosen. A listing the lookup
// found may no longer alert with the other version's price; a listing a person set up always may.
import { schema } from '@agentic-dasher/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkListing } from '../../src/sweep/index.ts';
import { createWatchService } from '../../src/watches/index.ts';
import { CA, Clock, depsOf, eventsOf, PROFILE, readOf, TempDb } from '../sweep/harness.ts';

const PAGE = 'https://shop.example.ca/products/p1s';
const TITLE = 'Bambu Lab P1S 3D Printer and P1S Combo';
const COMBO = 'Bambu Lab P1S Combo';

let tmp: TempDb;
let clock: Clock;
let found: Record<string, string>;
let service: ReturnType<typeof createWatchService>;
beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
  found = {};
  service = createWatchService({
    db: tmp.db,
    now: clock.now,
    market: () => CA,
    discover: async () => [
      {
        ...{ url: PAGE, storeHost: 'shop.example.ca', marketPrefix: '', title: TITLE },
        ...{ brand: null, mpn: null, sku: null, gtin: null, variant: found },
      },
    ],
  });
});
afterEach(() => tmp.dispose());

async function watchOn(input: string) {
  const { watch } = service.create(PROFILE, {
    input,
    targetPrice: { amountMinor: 60_000, currency: 'CAD' },
  });
  await service.runLookup(watch.id);
  const listing = service.get(PROFILE, watch.id).listings[0];
  if (listing === undefined) throw new Error('no listing');
  return { watchId: watch.id, listingId: listing.listingId, role: listing.role };
}

async function sweep(listingId: number, variant: Record<string, string>): Promise<void> {
  const read = readOf({ title: TITLE, sticker: 54_900, variant });
  const deps = depsOf(tmp, clock, async () => ({
    kind: 'read',
    read,
    methods: [],
    candidates: read.candidates,
  }));
  await checkListing(deps, listingId, { force: true });
}

describe('a watch on the P1S Combo, and a page that sells both', () => {
  it.each([
    ['P1S', 'candidate', { relation: 'variant', decidedBy: 'rules' }],
    ['P1S Combo', 'tracked', { relation: 'exact', decidedBy: 'rules' }],
  ] as const)(
    'the lookup takes a result with the option %s as %s',
    async (version, role, verdict) => {
      found = { Version: version };
      expect((await watchOn(COMBO)).role).toBe(role);
      expect(tmp.db.orm.select().from(schema.matchVerdict).all()).toMatchObject([verdict]);
    },
  );

  it.each([
    ['P1S', 0],
    ['P1S Combo', 1],
  ] as const)(
    'a found listing read with the option %s alerts %i times',
    async (version, alerts) => {
      // The search result said no option, so the listing was tracked on its title alone.
      const { listingId, role } = await watchOn(COMBO);
      expect(role).toBe('tracked');
      await sweep(listingId, { Version: version });
      expect(eventsOf(tmp.db)).toHaveLength(alerts);
    },
  );
});

describe('a watch a person set up does not fall silent', () => {
  it('on a pasted link, whichever option the page has chosen', async () => {
    const { watchId, listingId } = await watchOn(PAGE);
    await sweep(listingId, { Version: 'P1S' });
    expect(eventsOf(tmp.db)).toMatchObject([{ watchId, listingId, kind: 'price_drop' }]);
  });

  it('on a listing the person chose to track, though the matcher now refuses it', async () => {
    found = { Version: 'P1S' };
    const { watchId, listingId, role } = await watchOn(COMBO);
    expect(role).toBe('candidate');
    service.setListingRole(PROFILE, watchId, listingId, 'track');
    await sweep(listingId, found);
    expect(eventsOf(tmp.db)).toMatchObject([{ watchId, listingId, kind: 'price_drop' }]);
  });
});
