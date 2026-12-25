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
import { CA, Clock, depsOf, eventsOf, readOf } from '../sweep/harness.ts';
import { hits, World } from './harness.ts';

const NAME = 'Acme ZX100';
const PAGE = 'https://shop.example.ca/products/acme-zx100';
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

const listing = () => {
  const row = w.db.orm.select().from(schema.listing).where(eq(schema.listing.urlCanonical, PAGE));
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

/** A watch by this name or link, its lookup finding the page, with a target the price is under. */
async function watch(input: string) {
  const found: Candidate = {
    ...{ url: PAGE, storeHost: 'shop.example.ca', marketPrefix: '', title: NAME },
    ...{ brand: null, mpn: null, gtin: null, sku: null, variant: {} },
  };
  const service = createWatchService({
    ...{ db: w.db, now: w.clock.now, market: () => CA },
    discover: async () => [found],
  });
  const app = createWatchRoutes({
    ...{ db: w.db, watches: service, refresh: () => ({ runId: 1, joined: false }) },
  });
  const targetPrice = { amountMinor: 16_000, currency: 'CAD' };
  const made = await app.request('/watches', {
    ...{ method: 'POST', headers: { 'content-type': 'application/json' } },
    body: JSON.stringify({ input, targetPrice }),
  });
  expect(made.status).toBe(201);
  const { id } = ((await made.json()) as WatchDetail).watch;
  return async () => {
    const detail = (await (await app.request(`/watches/${id}`)).json()) as WatchDetail;
    return detail.listings[0];
  };
}

/** One check of the sweep, which reads this. */
async function check(read: Partial<ListingRead>) {
  const r = readOf(read);
  const result = { kind: 'read' as const, read: r, methods: [], candidates: r.candidates };
  const clock = new Clock();
  clock.ms = w.clock.ms;
  const deps = depsOf(w.tmp, clock, async () => result);
  const checked = await checkListing(deps, listing().id, { force: true });
  w.clock.ms += DAY;
  if (checked?.outcome.kind !== 'read') throw new Error('not read');
  return checked.outcome.evaluations[0]?.price;
}

/** The titles of the messages sent. */
const sent = () =>
  eventsOf(w.db).map((row) => {
    const event = eventFromRow(row);
    if (event.kind !== 'price_drop') throw new Error(event.kind);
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
    const view = await watch(NAME);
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
    const view = await watch(NAME);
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
});
