// Whether a watch can alert at all, as its view and the list say it (P2-V1-f4). Every way of the
// diagnosis to an active watch that can never alert is told, with its reason, and every healthy
// control is not. The real routes, intake, store and sweep on temporary SQLite files; the reads,
// the store search and the clock are scripted. Each case is read through one series, in which a
// healthy watch alerts: 100.00 three times, out of stock, then 10.00 three times.
import { schema } from '@agentic-dasher/db';
import type {
  ListingAlerts,
  MinorUnitCurrency,
  WatchAlerts,
  WatchDetail,
  WatchView,
} from '@agentic-dasher/shared';
import type { ListingRead } from '@agentic-dasher/sources';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { watchAlertsText } from '../../../web/src/views/watch-alerts.ts';
import {
  CODE_ONLY_VERSIONS,
  checkListing,
  evaluateObservation,
  type HeldReason,
} from '../../src/sweep/index.ts';
import { type Candidate, createWatchRoutes, createWatchService } from '../../src/watches/index.ts';
import { A, Chat, NO_CURRENCY, urlOf } from '../chat/harness.ts';
import {
  CA,
  Clock,
  depsOf,
  eventsOf,
  follow,
  insertListing,
  insertStore,
  insertWatch,
  listingRow,
  MIN,
  observationsOf,
  readOf,
  resultOf,
  TempDb,
} from '../sweep/harness.ts';

const HOUR = 60 * MIN;
const NAME = 'Acme ZX100';
const US = 'https://shop.example.com/products/acme-zx100';
type Cur = 'CAD' | 'USD';
const cad = (amountMinor: number) => ({ amountMinor, currency: 'CAD' as const });
const usd = (amountMinor: number) => ({ amountMinor, currency: 'USD' as const });
/** What the rules form sends when its drop is emptied. */
const NO_DROP = { restock: false, dropBasisPoints: null };

const CAN: ListingAlerts = { can: true };
const NOT_YET: ListingAlerts = { can: null, reason: 'no_price_yet' };
const CAD_TARGET: ListingAlerts = {
  ...{ can: false, reason: 'target_currency' },
  ...{ target: 'CAD', watch: 'USD' },
};
const readIn = (read: MinorUnitCurrency, watch: MinorUnitCurrency): ListingAlerts => ({
  ...{ can: false, reason: 'other_currency' },
  ...{ watch, read },
});

let tmp: TempDb;
let clock: Clock;
let found: Candidate[];
let service: ReturnType<typeof createWatchService>;
let app: ReturnType<typeof createWatchRoutes>;

beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
  found = [];
  service = createWatchService({
    ...{ db: tmp.db, now: clock.now, market: () => CA },
    discover: async () => found,
  });
  app = createWatchRoutes({
    ...{ db: tmp.db, watches: service, refresh: () => ({ runId: 1, joined: false }) },
  });
});
afterEach(() => tmp.dispose());

const candidate = (host: string): Candidate => ({
  ...{ url: `https://${host}/products/acme-zx100`, storeHost: host, marketPrefix: '', title: NAME },
  ...{ brand: null, mpn: null, gtin: null, sku: null, variant: {} },
});

async function call(method: string, path: string, body?: object) {
  const res = await app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, json: (await res.json()) as unknown };
}
async function done(method: string, path: string, body?: object) {
  const r = await call(method, path, body);
  expect(r.status, JSON.stringify(r.json)).toBeLessThan(300);
  return r.json;
}
const detail = async (watch: number) => (await done('GET', `/watches/${watch}`)) as WatchDetail;
async function make(input: string, rules: object = {}) {
  const made = (await done('POST', '/watches', { input, ...rules })) as { watch: WatchView };
  const watch = made.watch.id;
  const ids = (await detail(watch)).listings.map((l) => l.listingId);
  return { watch, id: ids[0] as number, ids };
}
const save = (watch: number, body: object) => done('PATCH', `/watches/${watch}`, body);

interface World {
  readonly tmp: Pick<TempDb, 'db'>;
  readonly clock: { ms: number };
}
const here = (): World => ({ tmp, clock });

/** One check of the listing, an hour later. */
async function read(w: World, id: number, seen: Partial<ListingRead>, hours = 1) {
  w.clock.ms += hours * HOUR;
  const r = readOf({ title: NAME, ...seen });
  const result = { kind: 'read' as const, read: r, methods: [], candidates: r.candidates };
  const deps = depsOf(w.tmp as TempDb, w.clock as Clock, async () => result);
  const checked = await checkListing(deps, id, { force: true });
  expect(checked?.outcome.kind).toBe('read');
}

/** The series in which a healthy watch alerts. */
async function series(w: World, id: number, currency: Cur) {
  for (const [sticker, availability] of [
    ...[1, 2, 3].map(() => [10_000, 'in'] as const),
    [10_000, 'out'] as const,
    ...[1, 2, 3].map(() => [1_000, 'in'] as const),
  ]) {
    await read(w, id, { sticker, availability, currency });
  }
}

/** The page is read as missing until it is confirmed gone. */
async function goes(id: number) {
  const missing = resultOf({ fail: 'not_found' });
  for (const minutes of [30, 12 * 60, 12 * 60]) {
    clock.advance(minutes * MIN);
    const deps = depsOf(tmp, clock, async () => missing);
    await checkListing(deps, id, { force: true });
  }
  expect(listingRow(tmp.db, id)?.goneAt).not.toBeNull();
}

/** What the page, the list and each followed listing say. */
async function says(watch: number, of?: WatchAlerts, ...listings: ListingAlerts[]) {
  const shown = await detail(watch);
  const { watches } = (await done('GET', '/watches')) as { watches: WatchView[] };
  const listed = watches.find((w) => w.id === watch);
  if (listed !== undefined) expect(listed.alerts).toEqual(shown.watch.alerts);
  if (of !== undefined) {
    expect(shown.watch.alerts).toEqual(of);
    const each = shown.listings.filter((l) => l.role === 'tracked').map((l) => l.alerts);
    expect(each).toEqual(listings);
  }
  return shown;
}
const sent = (w: World, watch: number) =>
  eventsOf(w.tmp.db as TempDb['db']).filter((e) => e.watchId === watch).length;

describe('healthy watches: they can, and they do', () => {
  it.each(['CAD', 'USD'] as const)('0a, 0b: a pasted link, default rules, in %s', async (cur) => {
    const { watch, id } = await make(US);
    await says(watch, NOT_YET, NOT_YET);
    await series(here(), id, cur);
    await says(watch, CAN, CAN);
    expect(sent(here(), watch)).toBeGreaterThan(0);
  });
  it('0c: a name', async () => {
    found = [candidate('shop.example.com')];
    const { watch, id } = await make(NAME);
    await series(here(), id, 'USD');
    await says(watch, CAN, CAN);
    expect(sent(here(), watch)).toBeGreaterThan(0);
  });
  it.each([
    ['A2: a CAD target alone, the shop bills CAD', NO_DROP, 'CAD'],
    ['A3: a CAD target and the drop, the shop bills USD', { dropBasisPoints: 500 }, 'USD'],
    [
      'B3: a CAD target and restock, the shop bills USD',
      { restock: true, dropBasisPoints: null },
      'USD',
    ],
  ] as const)('%s', async (_name, rules, currency) => {
    const { watch, id } = await make(US);
    await save(watch, { ...rules, targetPrice: cad(6_000) });
    await series(here(), id, currency);
    await says(watch, CAN, CAN);
    expect(sent(here(), watch)).toBeGreaterThan(0);
  });
  it('B4: the clashing target emptied with the drop brings the default back', async () => {
    const { watch, id } = await make(US);
    await save(watch, { ...NO_DROP, targetPrice: cad(6_000) });
    await read(here(), id, { currency: 'USD' });
    await says(watch, CAD_TARGET, CAD_TARGET);
    await save(watch, { ...NO_DROP, targetPrice: null });
    await says(watch, CAN, CAN);
  });
  it('D4: a reference far below the price: a price below that would alert', async () => {
    const { watch, id } = await make(US);
    await read(here(), id, { currency: 'USD' });
    await save(watch, { referencePrice: usd(100) });
    await says(watch, CAN, CAN);
  });
  it('restock alone, on a listing in stock', async () => {
    const { watch, id } = await make(US);
    await save(watch, { restock: true, dropBasisPoints: null });
    await read(here(), id, { currency: 'USD' });
    await says(watch, CAN, CAN);
  });
});

describe('A, B and D: the only rule is a target in another currency', () => {
  it('A1: typed before the first read, with the drop emptied', async () => {
    const { watch, id } = await make(US);
    await save(watch, { ...NO_DROP, targetPrice: cad(6_000) });
    // The first read may be in CAD.
    await says(watch, NOT_YET, NOT_YET);
    await series(here(), id, 'USD');
    await says(watch, CAD_TARGET, CAD_TARGET);
    expect(sent(here(), watch)).toBe(0);
  });
  it.each([
    ['B1: the drop is emptied after the first read', { dropBasisPoints: 500, restock: false }],
    ['B2: restock is unticked after it', { dropBasisPoints: null, restock: true }],
  ])('%s', async (_name, rules) => {
    const { watch, id } = await make(US);
    await save(watch, { ...rules, targetPrice: cad(6_000) });
    await read(here(), id, { currency: 'USD' });
    await says(watch, CAN, CAN);
    await save(watch, NO_DROP);
    await says(watch, CAD_TARGET, CAD_TARGET);
    await series(here(), id, 'USD');
    await says(watch, CAD_TARGET, CAD_TARGET);
    expect(sent(here(), watch)).toBe(0);
  });
  it.each([
    ['D1', US],
    ['D2', NAME],
  ])('%s: made by the API with a CAD target', async (_name, input) => {
    found = [candidate('shop.example.com')];
    const { watch, id } = await make(input, { targetPrice: cad(6_000) });
    await series(here(), id, 'USD');
    await says(watch, CAD_TARGET, CAD_TARGET);
    expect(sent(here(), watch)).toBe(0);
  });
  it('is certain for a listing with no price read, and says so when the shop turns to CAD', async () => {
    found = [candidate('shop.example.com'), candidate('other.example.com')];
    const { watch, ids } = await make(NAME, { targetPrice: cad(6_000) });
    await read(here(), ids[0] as number, { currency: 'USD' });
    await says(watch, CAD_TARGET, CAD_TARGET, CAD_TARGET);
    await read(here(), ids[0] as number, { currency: 'CAD' });
    await says(watch, CAD_TARGET, CAD_TARGET, CAD_TARGET);
  });
});

describe('C: a watch the chat or "Watch this" made of a listing read in CAD', () => {
  let chat: Chat;
  let w: World;
  beforeEach(() => {
    chat = new Chat();
    w = { tmp: { db: chat.db }, clock: chat.world.clock as unknown as { ms: number } };
  });
  afterEach(() => chat.dispose());
  const shown = (watch: number) => {
    const { watch: of, listings } = chat.watches.get(A, watch);
    return [of.alerts, ...listings.map((l) => l.alerts)];
  };
  async function byChat(target: 'ask' | 'none') {
    const id = await chat.found();
    await chat.call('create_watch', { listing_id: id, target_price: target });
    const answer = target === 'ask' ? cad(6_000) : undefined;
    await chat.apply(undefined, A, new AbortController().signal, answer);
    return { id, watch: chat.watchRows()[0]?.id as number };
  }
  it.each([
    ['C1: a CAD target, then the sweep reads USD', 'ask', null, 'USD', CAD_TARGET],
    ['C2: the same, it reads CAD', 'ask', null, 'CAD', CAN],
    ['C3: no target, one USD read, then CAD', 'none', 'USD', 'CAD', readIn('CAD', 'USD')],
    ['C4: no target, all CAD', 'none', null, 'CAD', CAN],
  ] as const)('%s', async (_name, target, first, then, expected) => {
    const { id, watch } = await byChat(target);
    if (first !== null) await read(w, id, { currency: first });
    await series(w, id, then);
    expect(shown(watch)).toEqual([expected, expected]);
    expect(sent(w, watch) > 0).toBe(expected.can);
  });
  it('C5: one USD read first; C6: deleted and made again, it can', async () => {
    const id = await chat.found();
    const make = async () => {
      const { watch } = chat.watches.create(A, { input: urlOf('shop') });
      await chat.watches.runLookup(watch.id);
      return watch.id;
    };
    const watch = await make();
    await read(w, id, { currency: 'USD' });
    await series(w, id, 'CAD');
    expect(shown(watch)).toEqual([readIn('CAD', 'USD'), readIn('CAD', 'USD')]);
    chat.watches.archive(A, watch);
    const again = await make();
    await series(w, id, 'CAD');
    expect(shown(again)).toEqual([CAN, CAN]);
  });
});

describe('E: the shop turns to another currency', () => {
  async function turned() {
    const { watch, id } = await make(US);
    await read(here(), id, { currency: 'USD' });
    await save(watch, { restock: true, dropBasisPoints: 500, targetPrice: usd(6_000) });
    await read(here(), id, { currency: 'USD' });
    await says(watch, CAN, CAN);
    await series(here(), id, 'CAD');
    return { watch, id };
  }
  it('E1: said while it is so, and no longer once a price is read in the watch’s own', async () => {
    const { watch, id } = await turned();
    await says(watch, readIn('CAD', 'USD'), readIn('CAD', 'USD'));
    expect(sent(here(), watch)).toBe(0);
    // A read with no price says nothing of the currency.
    await read(here(), id, NO_CURRENCY);
    await says(watch, readIn('CAD', 'USD'), readIn('CAD', 'USD'));
    await read(here(), id, { currency: 'USD' });
    await says(watch, CAN, CAN);
  });
  it.each([
    ['E2: made again at once, it takes the old currency again', 0, readIn('CAD', 'USD')],
    ['E3: made again 31 days later, it takes the new one', 31 * 24, CAN],
  ])('%s', async (_name, hours, expected) => {
    const { watch, id } = await turned();
    await done('DELETE', `/watches/${watch}`);
    clock.advance(hours * HOUR);
    const again = await make(US);
    await series(here(), id, 'CAD');
    await says(again.watch, expected, expected);
  });
});

describe('F: the watch’s currency is not that of what it follows', () => {
  async function two() {
    found = [candidate('shop.example.com'), candidate('shop.example.ca')];
    const { watch, ids } = await make(NAME);
    return { watch, us: ids[0] as number, ca: ids[1] as number };
  }
  it('F1: the Canadian listing cannot, the watch can; F2: with that one alone it cannot', async () => {
    const { watch, us, ca } = await two();
    await read(here(), us, { currency: 'USD' });
    await says(watch, CAN, CAN, NOT_YET);
    await read(here(), ca, { currency: 'CAD' });
    await says(watch, CAN, CAN, readIn('CAD', 'USD'));
    await done('POST', `/watches/${watch}/listings/${us}/exclude`, {});
    await says(watch, readIn('CAD', 'USD'), readIn('CAD', 'USD'));
    await series(here(), ca, 'CAD');
    expect(sent(here(), watch)).toBe(0);
    await done('POST', `/watches/${watch}/listings/${ca}/exclude`, {});
    await says(watch, { can: false, reason: 'nothing_followed' });
  });
  it('F1c: the Canadian shop read first', async () => {
    const { watch, us, ca } = await two();
    await read(here(), ca, { currency: 'CAD' });
    await read(here(), us, { currency: 'USD' });
    await series(here(), ca, 'CAD');
    await says(watch, CAN, readIn('USD', 'CAD'), CAN);
    expect(sent(here(), watch)).toBeGreaterThan(0);
  });
  it('F3: the page is gone and its replacement is read in CAD: each for its own reason', async () => {
    const { watch, id } = await make(US);
    await read(here(), id, { currency: 'USD' });
    await goes(id);
    await says(watch, { can: false, reason: 'gone' }, { can: false, reason: 'gone' });
    found = [candidate('other.example.ca')];
    await service.runLookup(watch);
    const next = (await detail(watch)).listings.find((l) => l.listingId !== id);
    await says(watch, NOT_YET, { can: false, reason: 'gone' }, NOT_YET);
    await series(here(), next?.listingId as number, 'CAD');
    const each: WatchAlerts = { can: false, reason: 'each_listing' };
    await says(watch, each, { can: false, reason: 'gone' }, readIn('CAD', 'USD'));
    expect(sent(here(), watch)).toBe(0);
  });
  it('F4: a switch to a variant read in USD', async () => {
    const { watch, id } = await make(US);
    await read(here(), id, { currency: 'CAD' });
    const seen = [
      { key: 'sku:A', label: 'Black', selector: { sku: 'A' } },
      { key: 'sku:B', label: 'White', selector: { sku: 'B' } },
    ];
    const l = schema.listing;
    tmp.db.orm
      .update(l)
      .set({ variantsSeen: { observedAt: clock.iso(), chosen: 'sku:A', seen } })
      .where(eq(l.id, id))
      .run();
    const to = (await done('POST', `/watches/${watch}/listings/${id}/variant`, {
      key: 'sku:B',
    })) as { listing: { listingId: number } };
    await series(here(), to.listing.listingId, 'USD');
    await says(watch, readIn('USD', 'CAD'), readIn('USD', 'CAD'));
    expect(sent(here(), watch)).toBe(0);
  });
});

describe('what the page tells the person to do', () => {
  it('a target typed again in the watch’s currency, or a drop: it can', async () => {
    const { watch, id } = await make(US);
    await save(watch, { ...NO_DROP, targetPrice: cad(6_000) });
    await read(here(), id, { currency: 'USD' });
    await says(watch, CAD_TARGET, CAD_TARGET);
    await save(watch, { ...NO_DROP, targetPrice: usd(6_000) });
    await says(watch, CAN, CAN);
  });
  it('a drop beside the target in another currency: it can', async () => {
    const { watch, id } = await make(US);
    await save(watch, { ...NO_DROP, targetPrice: cad(6_000) });
    await read(here(), id, { currency: 'USD' });
    await save(watch, { restock: false, dropBasisPoints: 500 });
    await says(watch, CAN, CAN);
  });
  it('"Stop following", then "Follow", on what is not confirmed or marked wrong: it can', async () => {
    const id = insertListing(tmp.db, clock, { storeId: insertStore(tmp.db) });
    const watch = insertWatch(tmp.db, clock);
    follow(tmp.db, watch, id, 'discovery');
    await read(here(), id, {});
    const unconfirmed: ListingAlerts = { can: false, reason: 'unconfirmed' };
    await says(watch, unconfirmed, unconfirmed);
    const act = (action: string) => done('POST', `/watches/${watch}/listings/${id}/${action}`, {});
    await act('exclude');
    await act('track');
    await says(watch, NOT_YET, NOT_YET);
    await read(here(), id, {});
    await says(watch, CAN, CAN);
    await act('wrong-match');
    await says(watch, { can: false, reason: 'nothing_followed' });
    const link = schema.watchListing;
    tmp.db.orm.update(link).set({ role: 'tracked' }).where(eq(link.listingId, id)).run();
    const wrong: ListingAlerts = { can: false, reason: 'marked_wrong' };
    await says(watch, wrong, wrong);
    await act('exclude');
    await act('track');
    await says(watch, CAN, CAN);
  });
});

describe('"archive this watch and add its link again": it ends the state, or it is not offered', () => {
  const OFFER = 'archive this watch and add its link again';
  const page = async (watch: number) => {
    const shown = await detail(watch);
    return watchAlertsText(shown.watch, shown.listings)?.text ?? '';
  };
  /** Done as said: the listing the new watch follows, and what is said once its shop is read. */
  async function again(watch: number, days: number) {
    await done('DELETE', `/watches/${watch}`);
    clock.advance(days * 24 * HOUR);
    const next = await make(US);
    await series(here(), next.id, 'CAD');
    return next;
  }
  /** The link was read in `first` for an earlier watch, 31 days before this one took USD. */
  async function readBefore(first: MinorUnitCurrency) {
    const old = await make(US);
    await read(here(), old.id, { currency: first });
    await done('DELETE', `/watches/${old.watch}`);
    clock.advance(31 * 24 * HOUR);
    const now = await make(US);
    await read(here(), now.id, { currency: 'USD' });
    return now;
  }

  it('the link’s own page, first priced in what it is read in now: at once', async () => {
    const { watch, id } = await readBefore('CAD');
    await read(here(), id, { currency: 'CAD' });
    await says(watch, readIn('CAD', 'USD'), readIn('CAD', 'USD'));
    expect(await page(watch)).toContain(`${OFFER}: the new watch takes`);
    const next = await again(watch, 0);
    await says(next.watch, CAN, CAN);
    expect(sent(here(), next.watch)).toBeGreaterThan(0);
  });
  it('the link’s own page, first priced in the watch’s currency: 31 days on', async () => {
    const { watch, id } = await make(US);
    await read(here(), id, { currency: 'USD' });
    await read(here(), id, { currency: 'CAD' });
    const said = await page(watch);
    expect(said).toContain(`${OFFER} more than 30 days after the last price in USD`);
    const next = await again(watch, 31);
    await says(next.watch, CAN, CAN);
    expect(sent(here(), next.watch)).toBeGreaterThan(0);
  });
  it.each([
    ['too soon, that one is compared', 0, readIn('CAD', 'GBP')],
    ['31 days on, it can', 31, CAN],
  ])('the link’s own page, first priced in a third currency: %s', async (_name, days, then) => {
    const { watch, id } = await readBefore('GBP');
    await read(here(), id, { currency: 'GBP' });
    await read(here(), id, { currency: 'CAD' });
    const said = await page(watch);
    expect(said).toContain(`${OFFER} more than 30 days after the last price in GBP`);
    expect(said).toContain('could compare only GBP');
    const next = await again(watch, days);
    await says(next.watch, then, then);
  });
  it('a version the person chose: the new watch would follow the link’s own, so not offered', async () => {
    const { watch, id } = await make(US);
    await read(here(), id, { currency: 'CAD' });
    const seen = [
      { key: 'sku:A', label: 'Black', selector: { sku: 'A' } },
      { key: 'sku:B', label: 'White', selector: { sku: 'B' } },
    ];
    const l = schema.listing;
    const variantsSeen = { observedAt: clock.iso(), chosen: 'sku:A', seen };
    tmp.db.orm.update(l).set({ variantsSeen }).where(eq(l.id, id)).run();
    const to = (await done('POST', `/watches/${watch}/listings/${id}/variant`, {
      key: 'sku:B',
    })) as { listing: { listingId: number } };
    const chosen = to.listing.listingId;
    await read(here(), chosen, { currency: 'USD' });
    await says(watch, readIn('USD', 'CAD'), readIn('USD', 'CAD'));
    const said = await page(watch);
    expect(said).not.toContain('archive');
    expect(said).toContain('only from another listing followed here with prices in CAD');
    const next = await again(watch, 31);
    expect(next.ids).toEqual([id]);
  });
  it('another shop’s page, on a watch made from a name: not offered', async () => {
    found = [candidate('shop.example.com'), candidate('shop.example.ca')];
    const { watch, ids } = await make(NAME);
    await read(here(), ids[0] as number, { currency: 'USD' });
    await read(here(), ids[1] as number, { currency: 'CAD' });
    await done('POST', `/watches/${watch}/listings/${ids[0]}/exclude`, {});
    await says(watch, readIn('CAD', 'USD'), readIn('CAD', 'USD'));
    expect(await page(watch)).not.toContain('archive');
  });
  it('the page that stands in for a gone one: not offered', async () => {
    const { watch, id } = await make(US);
    await read(here(), id, { currency: 'USD' });
    await goes(id);
    found = [candidate('other.example.ca')];
    await service.runLookup(watch);
    const next = (await detail(watch)).listings.find((l) => l.listingId !== id);
    await read(here(), next?.listingId as number, { currency: 'CAD' });
    await done('POST', `/watches/${watch}/listings/${id}/exclude`, {});
    await says(watch, readIn('CAD', 'USD'), readIn('CAD', 'USD'));
    expect(await page(watch)).not.toContain('archive');
  });
});

describe('the view’s five checks of a listing are the sweep’s own', () => {
  type Told = Exclude<ListingAlerts, { can: true }>['reason'];
  /** Every hold of the sweep, and what the view says of it; a new one is decided on here first. */
  const TOLD: Readonly<Record<HeldReason, readonly Told[]>> = {
    unconfirmed_listing: ['unconfirmed', 'marked_wrong'],
    listing_gone: ['gone'],
    store_blocked: ['store_blocked'],
    condition_not_asked: ['condition'],
    // These judge one read or the alert before it, and end by themselves: the view tells none.
    ...{ outlier_unconfirmed: [], outlier_not_judged: [], no_read_in_window: [] },
    ...{ awaiting_delivery: [], undelivered_recently: [], unanswered: [] },
    never_dearer_in_condition: [],
  };
  const tier = (trustTier: 'caution' | 'blocked') => () => {
    tmp.db.orm.update(schema.store).set({ trustTier }).run();
  };
  const act = async (watch: number, id: number, action: string) => {
    await done('POST', `/watches/${watch}/listings/${id}/${action}`, {});
  };
  const used = { statedCondition: 'used_good' as const };

  /**
   * A listing a lookup found, read at 100.00 three times and then out of stock. Something becomes so
   * of it, and two reads at 10.00 in stock are judged by the sweep's rules as they are. The goods
   * are in one condition throughout: a drop is told only of those (P2-C4-f1).
   */
  async function judgedAfter(
    becomes: (watch: number, id: number) => unknown,
    seen: Partial<typeof schema.priceObservation.$inferInsert> = {},
  ) {
    found = [candidate('shop.example.com')];
    const { watch, id } = await make(NAME);
    await save(watch, { restock: true, dropBasisPoints: 500 });
    for (const availability of ['in', 'in', 'in', 'out'] as const) {
      await read(here(), id, { availability, condition: seen.statedCondition ?? 'new' });
    }
    await becomes(watch, id);
    const { id: _id, ...last } = observationsOf(tmp.db, id).at(-1) as { id: number };
    const o = schema.priceObservation;
    const ctx = { db: tmp.db, now: clock.now, market: CA, versions: CODE_ONLY_VERSIONS };
    const rules = [1, 2].flatMap(() => {
      clock.advance(HOUR);
      const at = { observedAt: clock.iso(), availability: 'in' as const };
      const cheap = { ...last, ...at, sticker: 1_000, effective: 1_000, ...seen };
      const row = cheap as typeof o.$inferInsert;
      const observationId = tmp.db.orm.insert(o).values(row).returning().get().id;
      const target = { listingId: id, observationId, failedBeforeAt: null };
      return evaluateObservation({ ...ctx, log: () => undefined }, target);
    });
    expect(rules.map((r) => r.skipped)).toEqual([false, false]);
    return { watch, rules };
  }

  it.each<[string, (watch: number, id: number) => unknown, object?]>([
    ['nothing is so of it', () => undefined],
    ['its store is one to be careful with', tier('caution')],
    ['it is not new, and the person asked for its alerts', (w, id) => act(w, id, 'track'), used],
  ])('both rules alert of it, and the view says it can: %s', async (_name, becomes, seen) => {
    const { watch, rules } = await judgedAfter(becomes, seen);
    expect(rules.some((r) => r.price?.fired)).toBe(true);
    expect(rules.some((r) => r.restock?.fired)).toBe(true);
    await says(watch, CAN, CAN);
  });

  it.each<
    [HeldReason, ListingAlerts & { can: false }, (watch: number, id: number) => unknown, object?]
  >([
    [
      'unconfirmed_listing',
      { can: false, reason: 'marked_wrong' },
      async (watch, id) => {
        await act(watch, id, 'wrong-match');
        tmp.db.orm.update(schema.watchListing).set({ role: 'tracked' }).run();
      },
    ],
    [
      'unconfirmed_listing',
      { can: false, reason: 'unconfirmed' },
      () => tmp.db.orm.delete(schema.matchVerdict).run(),
    ],
    [
      'listing_gone',
      { can: false, reason: 'gone' },
      () => tmp.db.orm.update(schema.listing).set({ goneAt: clock.iso() }).run(),
    ],
    ['store_blocked', { can: false, reason: 'store_blocked' }, tier('blocked')],
    [
      'condition_not_asked',
      { can: false, reason: 'condition', says: 'used' },
      () => undefined,
      used,
    ],
  ])(
    'neither rule alerts of it (%s), and the view says why: %o',
    async (hold, told, becomes, seen) => {
      const { watch, rules } = await judgedAfter(becomes, seen);
      expect(rules.map((r) => r.price?.silence)).toEqual([hold, hold]);
      expect(rules.map((r) => r.restock?.fired)).toEqual([false, false]);
      expect(sent(here(), watch)).toBe(0);
      expect(TOLD[hold]).toContain(told.reason);
      await says(watch, told, told);
    },
  );
});

describe('the rest', () => {
  it('G1: restock ticked and never switched on; G2: off and on, it can', async () => {
    const id = insertListing(tmp.db, clock, { storeId: insertStore(tmp.db) });
    const rules = { targetPrice: null, dropBasisPoints: null, restock: true };
    const watch = insertWatch(tmp.db, clock, { rules, restock: false });
    follow(tmp.db, watch, id);
    const off: ListingAlerts = { can: false, reason: 'restock_not_on' };
    await says(watch, off, off);
    await series(here(), id, 'CAD');
    await save(watch, { restock: true, dropBasisPoints: null });
    await says(watch, off, off);
    expect(sent(here(), watch)).toBe(0);
    await save(watch, NO_DROP);
    await save(watch, { restock: true, dropBasisPoints: null });
    await says(watch, CAN, CAN);
  });
  it('H1: a shop whose reads never prove a currency', async () => {
    const { watch, id } = await make(US);
    await read(here(), id, NO_CURRENCY);
    await says(watch, NOT_YET, NOT_YET);
  });
  it('a price only a search read is not one the watch’s rules have read', async () => {
    const { watch, id } = await make(US);
    await read(here(), id, { currency: 'USD' });
    clock.advance(HOUR);
    const o = schema.priceObservation;
    const { id: _id, ...own } = tmp.db.orm.select().from(o).all()[0] as typeof o.$inferSelect;
    const searched = { ...own, observedAt: clock.iso(), currency: 'CAD' as const };
    tmp.db.orm
      .insert(o)
      .values({ ...searched, origin: 'search' })
      .run();
    await says(watch, CAN, CAN);
    tmp.db.orm.insert(o).values(searched).run();
    await says(watch, readIn('CAD', 'USD'), readIn('CAD', 'USD'));
  });
  it('paused and archived: said as such, whatever is so of the listing', async () => {
    const paused: WatchAlerts = { can: false, reason: 'paused' };
    const { watch, id } = await make(US);
    await read(here(), id, { currency: 'USD' });
    await save(watch, { paused: true });
    await says(watch, paused, CAN);
    await save(watch, { paused: false });
    await read(here(), id, { currency: 'CAD' });
    await save(watch, { paused: true });
    await says(watch, paused, readIn('CAD', 'USD'));
    // The shop is back in USD, and nothing of it ends by itself.
    clock.advance(9 * 24 * HOUR);
    await says(watch, paused, readIn('CAD', 'USD'));
    expect((await detail(watch)).listings[0]?.nextCheckAt).toBeNull();
    await save(watch, { paused: false });
    await says(watch, readIn('CAD', 'USD'), readIn('CAD', 'USD'));
    await goes(id);
    await save(watch, { paused: true });
    await says(watch, paused, { can: false, reason: 'gone' });
    await done('DELETE', `/watches/${watch}`);
    await says(watch, { can: false, reason: 'archived' }, { can: false, reason: 'gone' });
  });
  it('paused with rules that cannot: the rules, and once they are mended that it is paused', async () => {
    const { watch, id } = await make(US);
    await save(watch, { ...NO_DROP, targetPrice: cad(6_000) });
    await read(here(), id, { currency: 'USD' });
    await save(watch, { paused: true });
    await says(watch, CAD_TARGET, CAD_TARGET);
    await save(watch, { ...NO_DROP, targetPrice: usd(6_000) });
    await says(watch, { can: false, reason: 'paused' }, CAN);
    await save(watch, { paused: false });
    await says(watch, CAN, CAN);
  });
  it('a listing held because it is not new, and a blocked store', async () => {
    found = [candidate('shop.example.com')];
    const { watch, id } = await make(NAME);
    await read(here(), id, { currency: 'USD', condition: 'used_good' });
    const held: ListingAlerts = { can: false, reason: 'condition', says: 'used' };
    await says(watch, held, held);
    tmp.db.orm.update(schema.store).set({ trustTier: 'blocked' }).run();
    const blocked: ListingAlerts = { can: false, reason: 'store_blocked' };
    await says(watch, blocked, blocked);
  });
  it('a name nothing was found for', async () => {
    const { watch } = await make(NAME);
    await says(watch, { can: false, reason: 'nothing_followed' });
  });
});
