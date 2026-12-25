// A search that is first to read a listing pins the variant it took by default, with the options its
// read gave (P2-C5), as the sweep's own pin has them (sweep/check.ts): a watch made later reads its
// condition from them (S§5.5, S§5.8). The real search, lookup and sweep on one database; only what
// a page reads is scripted.
import { schema } from '@agentic-dasher/db';
import type { VariantPin, WatchDetail } from '@agentic-dasher/shared';
import type { ListingRead } from '@agentic-dasher/sources';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildMessage, loadAlertRecords } from '../../src/notify/message.ts';
import { eventFromRow } from '../../src/notify/store.ts';
import { checkListing } from '../../src/sweep/index.ts';
import { type Candidate, createWatchRoutes, createWatchService } from '../../src/watches/index.ts';
import {
  CA,
  Clock,
  depsOf,
  eventsOf,
  insertListing,
  insertStore,
  observationsOf,
  readOf,
} from '../sweep/harness.ts';
import { hits, World } from './harness.ts';

const NAME = 'Acme ZX100';
const PAGE = 'https://shop.example.ca/products/acme-zx100';
const OTHER = 'https://other.example.ca/products/acme-zx100';
const DAY = 86_400_000;

/** A read that took the cheaper of two variants by default, the store naming it so. */
function took(label: string, options: Record<string, string> = { Condition: label }) {
  const chosen = { key: 'id:12', label, named: true, selector: { variantId: '12' } };
  const other = { key: 'id:11', label: 'New', named: true, selector: { variantId: '11' } };
  return {
    ...{ title: NAME, condition: 'unknown', sticker: 15_000, variant: options },
    variants: { byDefault: true, chosen, seen: [other, chosen] },
  } satisfies Partial<ListingRead>;
}
/** The same variant read again under its pin: nothing is taken by default. */
function again(label: string, options?: Record<string, string>) {
  const read = took(label, options);
  return { ...read, variants: { ...read.variants, byDefault: false } };
}

let w: World;
beforeEach(() => {
  w = new World();
});
afterEach(() => w.dispose());

const listing = (url = PAGE) => {
  const row = w.db.orm.select().from(schema.listing).where(eq(schema.listing.urlCanonical, url));
  const found = row.get();
  if (found === undefined) throw new Error('no listing');
  return found;
};

async function search(read: Partial<ListingRead>) {
  w.webAnswers.set(NAME, { outcome: { hits: hits('searxng:duckduckgo', PAGE) } });
  w.reads.set(PAGE, [{ read }]);
  const started = w.build().start({ input: NAME, origin: 'user' });
  if (!started.ok) throw new Error(started.code);
  await w.finish(started.searchRunId);
  w.clock.ms += DAY;
}

const candidate = (url: string, title: string): Candidate => ({
  ...{ url, storeHost: new URL(url).hostname, marketPrefix: '', title },
  ...{ brand: null, mpn: null, gtin: null, sku: null, variant: {} },
});

/** A watch by this name or link, its lookup finding the page, with a target the price is under. */
async function watch(input: string, rules: object = {}) {
  let found = [candidate(PAGE, NAME)];
  const service = createWatchService({
    ...{ db: w.db, now: w.clock.now, market: () => CA },
    discover: async () => found,
  });
  const app = createWatchRoutes({
    ...{ db: w.db, watches: service, refresh: () => ({ runId: 1, joined: false }) },
  });
  const post = (path: string, body: object) =>
    app.request(path, {
      ...{ method: 'POST', headers: { 'content-type': 'application/json' } },
      body: JSON.stringify(body),
    });
  const targetPrice = { amountMinor: 16_000, currency: 'CAD' };
  const made = await post('/watches', { input, targetPrice, ...rules });
  expect(made.status).toBe(201);
  const { id } = ((await made.json()) as WatchDetail).watch;
  return {
    /** What the watch shows of the page. */
    view: async (url = PAGE) => {
      const detail = (await (await app.request(`/watches/${id}`)).json()) as WatchDetail;
      return detail.listings.find((l) => l.listingId === listing(url).id);
    },
    /** "Alert me for this one too". */
    press: async () => {
      expect((await post(`/watches/${id}/listings/${listing().id}/track`, {})).status).toBe(200);
    },
    /** The page is confirmed gone, and the lookup finds this one in its place. */
    replaced: async (by: Candidate) => {
      const l = schema.listing;
      const goneAt = new Date(w.clock.ms).toISOString();
      w.db.orm.update(l).set({ goneAt }).where(eq(l.id, listing().id)).run();
      found = [by];
      const due = { lookupState: 'queued' as const, lookupDueAt: goneAt };
      w.db.orm.update(schema.watch).set(due).where(eq(schema.watch.id, id)).run();
      await service.runLookup(id);
    },
  };
}

/** One check of the sweep, which reads this. */
async function check(read: Partial<ListingRead>, url = PAGE) {
  const r = readOf(read);
  const result = { kind: 'read' as const, read: r, methods: [], candidates: r.candidates };
  const clock = new Clock();
  clock.ms = w.clock.ms;
  const deps = depsOf(w.tmp, clock, async () => result);
  const checked = await checkListing(deps, listing(url).id, { force: true });
  w.clock.ms += DAY;
  if (checked?.outcome.kind !== 'read') throw new Error('not read');
  return checked.outcome.evaluations[0]?.price;
}

/** The titles of the messages sent. */
const sent = () =>
  eventsOf(w.db).map((row) => {
    const event = eventFromRow(row);
    if (event.kind !== 'price_drop' && event.kind !== 'restock') throw new Error(event.kind);
    return buildMessage(event, loadAlertRecords(w.db, event), [], w.clock.ms).title;
  });

/** The pin a first read leaves, by a search and by the sweep, each on a database of its own. */
async function pins(read: Partial<ListingRead>): Promise<(VariantPin | null | undefined)[]> {
  await search(read);
  const bySearch = listing().variantPin;
  w.dispose();
  w = new World();
  await watch(PAGE);
  await check(read);
  return [bySearch, listing().variantPin];
}

describe('the pin a search makes is the one the sweep makes', () => {
  it.each([
    ['one option', took('Good'), { Condition: 'Good' }],
    [
      'two options',
      took('Black / Good', { Color: 'Black', Condition: 'Good' }),
      { Color: 'Black', Condition: 'Good' },
    ],
    [
      'three options',
      took('Black / M / Good', { Color: 'Black', Size: 'M', Condition: 'Good' }),
      { Color: 'Black', Size: 'M', Condition: 'Good' },
    ],
    // The listing is pinned all the same, by its key and label.
    ['none', took('Good', {}), undefined],
    ['one that does not fit', took('Good', { Condition: 'x'.repeat(201) }), undefined],
  ])('%s', async (_case, read, options) => {
    const [bySearch, bySweep] = await pins(read);
    expect(bySearch).toMatchObject({ by: 'default', key: 'id:12', named: true });
    expect(bySearch?.options).toEqual(options);
    expect(bySearch).toEqual(bySweep);
  });

  it('and the listing itself keeps no options', async () => {
    await search(took('Good'));
    expect(listing().variant).toEqual({});
  });
});

describe('a watch on a listing that a search pinned first', () => {
  it('by name, on goods whose option says not new: no alert, and the card says why', async () => {
    await search(took('Good'));
    const { view } = await watch(NAME);
    expect(await check(again('Good'))).toMatchObject({
      ...{ fired: false, silence: 'condition_not_asked' },
    });
    expect(sent()).toEqual([]);
    expect((await view())?.alerts).toEqual({ can: false, reason: 'condition', says: 'used' });
  });

  it.each([
    ['new', took('New')],
    ['no condition option', took('Black', { Color: 'Black' })],
    ['a value that only looks like one', took('Good Night', { Design: 'Good Night' })],
  ])('by name, %s: the alert comes', async (_case, read) => {
    await search(read);
    const { view } = await watch(NAME);
    expect((await check(again(read.variants.chosen.label, read.variant)))?.fired).toBe(true);
    expect(sent()).toEqual([`Price alert: ${NAME}`]);
    expect((await view())?.alerts).toEqual({ can: true });
  });

  it.each([
    ['a name that asks for used', `${NAME} used`],
    ['a link', PAGE],
  ])('by %s: the alert comes, and says that they are used', async (_case, input) => {
    await search(took('Good'));
    await watch(input);
    expect((await check(again('Good')))?.fired).toBe(true);
    expect(sent()).toEqual([`Price alert (used): ${NAME}`]);
  });
});

describe('a later search leaves the pin as it is', () => {
  it.each([
    ['says another condition', again('New')],
    ['gives no option', again('Good', {})],
  ])('one that %s', async (_case, second) => {
    await search(took('Good'));
    const before = listing().variantPin;
    expect(before?.options).toEqual({ Condition: 'Good' });
    await search(second);
    expect(listing().variantPin).toEqual(before);
  });

  it('nor gives options to a pin made without them, whose alerts go on', async () => {
    await search(took('Good'));
    const { options: _, ...old } = listing().variantPin as VariantPin;
    const l = schema.listing;
    w.db.orm.update(l).set({ variantPin: old }).where(eq(l.id, listing().id)).run();
    await search(again('Good'));
    expect(listing().variantPin).toEqual(old);
    await watch(NAME);
    expect((await check(again('Good')))?.fired).toBe(true);
    expect(sent()).toEqual([`Price alert: ${NAME}`]);
  });

  it('nor is a variant pinned already, on a listing not read yet, taken over', async () => {
    const storeId = insertStore(w.db, { host: 'shop.example.ca' });
    const id = insertListing(w.db, new Clock(), { storeId, url: PAGE });
    const { chosen } = took('Good').variants;
    const pin: VariantPin = { by: 'default', ...chosen, key: 'id:77', label: 'Blue' };
    w.db.orm.update(schema.listing).set({ variantPin: pin }).where(eq(schema.listing.id, id)).run();
    await search(took('Good'));
    expect(listing().variantPin).toEqual(pin);
    expect(observationsOf(w.db, id)).toEqual([]);
  });
});

// The lookup judges a listing by its pin's options too (S§5.4). An option's name counts there as
// evidence, whatever its value says.
describe('what a pin’s options do to following', () => {
  it('a name that asks for a combo, on a page whose option has the word: followed', async () => {
    await search(took('Yes', { Combo: 'Yes' }));
    const { view } = await watch(`${NAME} combo`);
    expect((await view())?.role).toBe('tracked');
    await check(again('Yes', { Combo: 'Yes' }));
    expect(sent()).toEqual([`Price alert: ${NAME}`]);
  });

  it('KNOWN FAULT, not wanted: "Pro: No" is followed and alerts for a name that asks for the Pro', async () => {
    await search(took('No', { Pro: 'No' }));
    const { view } = await watch(`${NAME} Pro`);
    expect((await view())?.role).toBe('tracked');
    await check(again('No', { Pro: 'No' }));
    expect(sent()).toEqual([`Price alert: ${NAME}`]);
  });

  it('without the options in the pin the same page is only suggested', async () => {
    await search(took('No', {}));
    const { view } = await watch(`${NAME} Pro`);
    expect((await view())?.role).toBe('candidate');
  });

  it('an option that speaks of a bundle, for a name that does not: suggested, not followed', async () => {
    await search(took('Console Only', { Bundle: 'Console Only' }));
    const { view } = await watch(NAME);
    expect((await view())?.role).toBe('candidate');
  });
});

describe('the dead page of a link watch speaks for its replacement by its pin’s options', () => {
  const USED = `${NAME} Refurbished`;
  async function replacementAfter(value: string) {
    const own = { ...took(value), sticker: 20_000 };
    await search(own);
    const { view, replaced } = await watch(PAGE);
    await check({ ...again(value), sticker: 20_000 });
    await replaced(candidate(OTHER, USED));
    expect((await view(OTHER))?.role).toBe('tracked');
    await check({ title: USED, condition: 'unknown', sticker: 15_000 }, OTHER);
    return sent();
  }

  it('it was used: a refurbished replacement alerts', async () => {
    expect(await replacementAfter('Good')).toEqual([`Price alert: ${USED}`]);
  });

  it('it was new: a refurbished replacement is held', async () => {
    expect(await replacementAfter('New')).toEqual([]);
  });

  it('KNOWN FAULT, not wanted: it was new and said "Original packaging", and it alerts', async () => {
    expect(await replacementAfter('Original packaging')).toEqual([`Price alert: ${USED}`]);
  });
});

describe('a return to stock', () => {
  const RESTOCK = { targetPrice: { amountMinor: 1, currency: 'CAD' }, restock: true };
  const out = { availability: 'out' as const };

  it('passed over while the option says not new is never told, the next one is', async () => {
    await search(took('Good'));
    const { press } = await watch(NAME, RESTOCK);
    await check({ ...again('Good'), ...out });
    await check(again('Good'));
    expect(sent()).toEqual([]);
    await press();
    await check(again('Good'));
    expect(sent()).toEqual([]);
    await check({ ...again('Good'), ...out });
    await check(again('Good'));
    expect(sent()).toEqual([`Back in stock (used): ${NAME}`]);
  });

  it('of goods whose option says new is told', async () => {
    await search(took('New'));
    await watch(NAME, RESTOCK);
    await check({ ...again('New'), ...out });
    await check(again('New'));
    expect(sent()).toEqual([`Back in stock: ${NAME}`]);
  });
});
