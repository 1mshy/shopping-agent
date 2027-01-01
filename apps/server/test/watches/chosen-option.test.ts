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
let title: string;
let service: ReturnType<typeof createWatchService>;
beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
  found = {};
  title = TITLE;
  service = createWatchService({
    db: tmp.db,
    now: clock.now,
    market: () => CA,
    discover: async () => [
      {
        ...{ url: PAGE, storeHost: 'shop.example.ca', marketPrefix: '', title },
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
  const read = readOf({ title, sticker: 54_900, variant });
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

describe('a found listing of the asked product still alerts, however its shop writes the option', () => {
  const POWER_BANK = 'Anker Prime Power Bank 20K 220W';
  const WATCH = 'Apple Watch Series 10 46mm';
  const WATCH_PAGE = 'Apple Watch Series 10 (42mm / 46mm)';
  it.each([
    ['Overture PETG 1kg', 'Overture PETG Filament 1.75mm 1kg', { Color: 'Rock White' }],
    ['Overture PETG 1kg', 'Overture PETG Filament 1.75mm 1kg', { Color: 'Galaxy Black' }],
    ['Overture PETG 1kg', 'Overture PETG Filament 1.75mm 1kg', { Color: 'Neon Green' }],
    ['Prusament PETG 1kg', 'Prusament PETG 1kg', { Color: 'Prusa Galaxy Black' }],
    [POWER_BANK, 'Anker Prime Power Bank (20K, 220W)', { Kapazität: '20.000 mAh' }],
    ['HP 305XL Black Ink Cartridge', 'HP 305XL Black Ink Cartridge', { Size: 'XL' }],
    ['Breville BES500', 'Breville Bambino Plus Espresso BES500', { Model: 'BES500BSS' }],
    ['DeWalt DCD796', 'DeWalt DCD796 20V MAX Hammer Drill', { Model: 'DCD796B' }],
    ['Sony WH-1000XM5', 'Sony WH-1000XM5 Wireless Headphones', { Color: 'Black' }],
    [WATCH, WATCH_PAGE, { 'Case & Band Size': '46mm M/L' }],
    [
      'Samsung Galaxy S25 Ultra',
      'Samsung Galaxy S25 Ultra 256GB',
      { Color: 'Titanium Black', Storage: '256GB' },
    ],
  ])('%s, "%s", %o', async (input, page, variant) => {
    title = page;
    const { listingId, role } = await watchOn(input);
    expect(role).toBe('tracked');
    await sweep(listingId, variant as Record<string, string>);
    expect(eventsOf(tmp.db)).toMatchObject([{ listingId, kind: 'price_drop' }]);
  });

  it('but not a 46mm watch whose page has the 42mm chosen', async () => {
    title = WATCH_PAGE;
    const { listingId, role } = await watchOn(WATCH);
    expect(role).toBe('tracked');
    await sweep(listingId, { 'Case & Band Size': '42mm S/M' });
    expect(eventsOf(tmp.db)).toHaveLength(0);
  });

  it('but not a PLA+ whose option says PLA: a shop with both writes the same (known loss)', async () => {
    title = 'eSUN PLA+ Filament 1.75mm 1kg';
    const { listingId } = await watchOn('eSUN PLA+ 1kg');
    await sweep(listingId, { Material: 'PLA' });
    expect(eventsOf(tmp.db)).toHaveLength(0);
  });
});

describe('a listing a person gave or chose does not fall silent', () => {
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
