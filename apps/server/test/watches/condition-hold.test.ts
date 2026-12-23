// A watch by name means new goods, unless its name says otherwise (P2-C2; S§5.8 "Alert rules"): a
// listing the lookup found that says it is not new is followed, read and shown, and sends no alert
// until the person asks for its alerts too. The ordinary routes, lookup and sweep on a real SQLite
// file; only the store search and the reads are scripted.
import { schema } from '@agentic-dasher/db';
import type { WatchDetail, WatchListingView } from '@agentic-dasher/shared';
import { type ReaderContext, readListing, shopifyReader } from '@agentic-dasher/sources';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { atTargetText } from '../../../web/src/listing-view.ts';
import { buildMessage, loadAlertRecords } from '../../src/notify/message.ts';
import { eventFromRow } from '../../src/notify/store.ts';
import { checkListing } from '../../src/sweep/index.ts';
import { type Candidate, createWatchRoutes, createWatchService } from '../../src/watches/index.ts';
import { CA, Clock, depsOf, eventsOf, MIN, readOf, TempDb } from '../sweep/harness.ts';

const NAME = 'Acme ZX100';
const PAGE = 'https://shop.example.ca/products/acme-zx100';
const cad = (amountMinor: number) => ({ amountMinor, currency: 'CAD' as const });
const TARGET = { targetPrice: cad(12_000) };
const RESTOCK = { targetPrice: cad(1), restock: true };
const HELD = { fired: false, silence: 'condition_not_asked' };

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

function candidate(title: string, host = 'shop.example.ca'): Candidate {
  return {
    ...{ url: `https://${host}/products/acme-zx100`, storeHost: host, marketPrefix: '', title },
    ...{ brand: null, mpn: null, gtin: null, sku: null, variant: {} },
  };
}

async function post<T>(path: string, body: object = {}): Promise<T> {
  const headers = { 'content-type': 'application/json' };
  const res = await app.request(path, { method: 'POST', headers, body: JSON.stringify(body) });
  expect(res.status).toBeLessThan(300);
  return (await res.json()) as T;
}

const detail = async (watch: number) =>
  (await (await app.request(`/watches/${watch}`)).json()) as WatchDetail;

/** A new watch and the one listing on it. */
async function watching(input: string, rules: object, ...titles: string[]) {
  if (titles.length > 0) found = titles.map((title) => candidate(title));
  const { watch } = await post<WatchDetail>('/watches', { input, ...rules });
  const [listing] = (await detail(watch.id)).listings;
  if (listing === undefined) throw new Error('no listing');
  const id = listing.listingId;
  return {
    watch: watch.id,
    id,
    listing,
    view: async () =>
      (await detail(watch.id)).listings.find((l) => l.listingId === id) as WatchListingView,
    track: () => post(`/watches/${watch.id}/listings/${id}/track`),
  };
}

/** One check an hour later, which reads this: what the first watch's rules made of it. */
async function read(id: number, seen: Parameters<typeof readOf>[0]) {
  clock.advance(60 * MIN);
  const r = readOf({ title: NAME, ...seen });
  const result = { kind: 'read' as const, read: r, methods: [], candidates: r.candidates };
  const deps = depsOf(tmp, clock, async () => result);
  const checked = await checkListing(deps, id, { force: true });
  if (checked?.outcome.kind !== 'read') throw new Error('not read');
  return checked.outcome.evaluations[0];
}

const kinds = () => eventsOf(tmp.db).map((e) => e.kind);
/** The newest event's title, as its message is sent. */
function sentTitle() {
  const event = eventFromRow(eventsOf(tmp.db).at(-1) as Parameters<typeof eventFromRow>[0]);
  if (event.kind !== 'price_drop' && event.kind !== 'restock') throw new Error(event.kind);
  return buildMessage(event, loadAlertRecords(tmp.db, event), [], clock.ms).title;
}

async function relookup(watch: number) {
  tmp.db.orm
    .update(schema.watch)
    .set({ lookupState: 'queued', lookupDueAt: clock.iso() })
    .where(eq(schema.watch.id, watch))
    .run();
  await service.runLookup(watch);
}

describe('found by name and not new: followed and read, and no alert', () => {
  it.each([
    ['(a) the title says so, the page states nothing', `${NAME} Refurbished`, 'unknown'],
    ['(b) the title says so, the page states new', `${NAME} Refurbished`, 'new'],
    ['(c) only the page states it', NAME, 'refurbished'],
  ] as const)('%s', async (_case, title, condition) => {
    const w = await watching(NAME, TARGET, title);
    expect(w.listing).toMatchObject({ role: 'tracked', addedBy: 'discovery' });
    expect((await read(w.id, { title, condition }))?.price).toMatchObject(HELD);
    expect(kinds()).toEqual([]);
    const view = await w.view();
    expect(view).toMatchObject({ role: 'tracked', freshness: 'current' });
    expect(view.price?.effective).toEqual(cad(10_000));
    expect(view.alerts).toEqual({ can: false, reason: 'condition', says: 'refurbished' });
  });

  it('the title of the read says so, the stored one does not', async () => {
    const w = await watching(NAME, TARGET, NAME);
    const title = `${NAME} (Open Box)`;
    expect((await read(w.id, { title, condition: 'unknown' }))?.price).toMatchObject(HELD);
    // A later read that gives no title takes nothing back.
    expect((await read(w.id, { title: null, condition: 'unknown' }))?.price).toMatchObject(HELD);
    expect((await w.view()).alerts).toMatchObject({ reason: 'condition', says: 'open_box' });
  });

  it('the cheapest version of a plain page is the refurbished one', async () => {
    const variant = (id: number, condition: string, price: number) => ({
      ...{ id, title: condition, public_title: condition, option1: condition, price },
      ...{ options: [condition], compare_at_price: null, available: true, sku: `s${id}` },
      barcode: null,
    });
    const product = JSON.stringify({
      ...{ id: 1, title: NAME, handle: 'acme-zx100' },
      options: [{ name: 'Condition', position: 1, values: ['New', 'Refurbished'] }],
      variants: [variant(11, 'New', 49_999), variant(12, 'Refurbished', 29_999)],
    });
    const context = {
      now: clock.now,
      get: async ({ url }: { url: string }) => {
        const hit = url === `${PAGE}.js`;
        const text = hit ? product : '<html></html>';
        return {
          outcome: { kind: hit ? 'ok' : 'not_found', rung: 'api' },
          response: {
            ...{ status: hit ? 200 : 404, finalUrl: url, headers: {}, text },
            ...{ setCookies: ['cart_currency=CAD; path=/'], contentType: 'application/json' },
            body: new TextEncoder().encode(text),
          },
        };
      },
    } as unknown as ReaderContext;
    const w = await watching(NAME, { targetPrice: cad(35_000) }, NAME);
    const deps = depsOf(tmp, clock, (q) => readListing(q, [shopifyReader], context));
    await checkListing(deps, w.id, { force: true });
    const view = await w.view();
    expect(view.price?.effective).toEqual(cad(29_999));
    expect(view.condition).toBe('unknown');
    expect(view.alerts).toEqual({ can: false, reason: 'condition', says: 'refurbished' });
    expect(kinds()).toEqual([]);
  });

  it('a return to stock is not sent either', async () => {
    const w = await watching(NAME, RESTOCK, NAME);
    await read(w.id, { condition: 'refurbished', availability: 'out' });
    await read(w.id, { condition: 'refurbished' });
    expect(kinds()).toEqual([]);
  });

  it('nor names it, or waits for it, when another listing comes back', async () => {
    found = [candidate(NAME), candidate(NAME, 'other.example.ca')];
    const { watch, id: used, view } = await watching(NAME, RESTOCK);
    const other = (await detail(watch)).listings.find((l) => l.listingId !== used);
    const fresh = other?.listingId as number;
    await read(used, { condition: 'used_good', availability: 'out', sticker: 5_000 });
    await read(fresh, { condition: 'new', availability: 'out' });
    await read(used, { condition: 'used_good', sticker: 5_000 });
    expect(kinds()).toEqual([]);
    await read(fresh, { condition: 'new' });
    expect(eventsOf(tmp.db)).toMatchObject([{ kind: 'restock', listingId: fresh }]);
    expect((await view()).alerts).toMatchObject({ says: 'used' });
  });

  it('the page of a gone link watch is found again refurbished', async () => {
    const w = await watching(PAGE, TARGET);
    await read(w.id, { condition: 'new', sticker: 20_000 });
    const l = schema.listing;
    tmp.db.orm.update(l).set({ goneAt: clock.iso() }).where(eq(l.id, w.id)).run();
    found = [candidate(`${NAME} Refurbished`, 'other.example.ca')];
    await relookup(w.watch);
    const next = (await detail(w.watch)).listings.find((x) => x.listingId !== w.id);
    expect(next).toMatchObject({ role: 'tracked', addedBy: 'discovery' });
    const id = next?.listingId as number;
    await read(id, { title: `${NAME} Refurbished`, condition: 'refurbished' });
    expect(kinds()).toEqual([]);
    expect((await w.view()).alerts).toEqual({ can: false, reason: 'gone' });
  });
});

describe('what the page says over time', () => {
  it('refurbished, and then nothing: the newest it stated stands', async () => {
    const w = await watching(NAME, TARGET, NAME);
    await read(w.id, { condition: 'refurbished' });
    expect((await read(w.id, { condition: 'unknown' }))?.price).toMatchObject(HELD);
    expect(await w.view()).toMatchObject({ condition: 'refurbished', conditionUnknown: false });
  });

  it('new, and then refurbished: the card says what it says now', async () => {
    const w = await watching(NAME, { targetPrice: cad(9_000) }, NAME);
    await read(w.id, { condition: 'new' });
    expect(await w.view()).toMatchObject({ condition: 'new', alerts: { can: true } });
    expect((await read(w.id, { condition: 'refurbished', sticker: 8_000 }))?.price).toMatchObject(
      HELD,
    );
    expect((await w.view()).condition).toBe('refurbished');
  });

  it('refurbished, and then new: alerts come', async () => {
    const w = await watching(NAME, TARGET, NAME);
    await read(w.id, { condition: 'refurbished' });
    expect((await read(w.id, { condition: 'new' }))?.price?.fired).toBe(true);
    expect((await w.view()).alerts).toEqual({ can: true });
  });

  it('new, while its title still says refurbished: none', async () => {
    const title = `${NAME} Refurbished`;
    const w = await watching(NAME, TARGET, title);
    await read(w.id, { title, condition: 'refurbished' });
    expect((await read(w.id, { title, condition: 'new' }))?.price).toMatchObject(HELD);
    expect(await w.view()).toMatchObject({ condition: 'new', alerts: { says: 'refurbished' } });
  });

  it('refurbished as the column alone holds it, from before a read’s words were kept', async () => {
    const w = await watching(NAME, TARGET, NAME);
    await read(w.id, { condition: 'unknown' });
    expect(kinds()).toEqual(['price_drop']);
    const l = schema.listing;
    tmp.db.orm.update(l).set({ condition: 'refurbished' }).where(eq(l.id, w.id)).run();
    expect((await read(w.id, { condition: 'unknown', sticker: 5_000 }))?.price).toMatchObject(HELD);
  });
});

describe('who wants it', () => {
  it.each([`Refurbished ${NAME}`, `${NAME} open box`, `used ${NAME}`])(
    'the name says so: %s',
    async (name) => {
      const title = `${NAME} Refurbished`;
      const w = await watching(name, TARGET, title);
      await read(w.id, { title, condition: 'refurbished' });
      expect(kinds()).toEqual(['price_drop']);
      expect((await w.view()).alerts).toEqual({ can: true });
    },
  );

  it('a name that refuses it does not', async () => {
    const title = `${NAME} Refurbished`;
    const w = await watching(`${NAME} not refurbished`, TARGET, title);
    expect((await read(w.id, { title, condition: 'refurbished' }))?.price).toMatchObject(HELD);
  });

  it('a pasted address is the person’s choice', async () => {
    const title = `${NAME} Refurbished`;
    const w = await watching(PAGE, TARGET);
    expect(w.listing.addedBy).toBe('user');
    await read(w.id, { title, condition: 'refurbished' });
    expect(kinds()).toEqual(['price_drop']);
    expect((await w.view()).alerts).toEqual({ can: true });
  });

  it('so is a replacement where the person’s own page was not new', async () => {
    const title = `${NAME} Refurbished`;
    const w = await watching(PAGE, { targetPrice: cad(12_000) });
    await read(w.id, { title, condition: 'refurbished', sticker: 20_000 });
    const l = schema.listing;
    tmp.db.orm.update(l).set({ goneAt: clock.iso() }).where(eq(l.id, w.id)).run();
    found = [candidate(title, 'other.example.ca')];
    await relookup(w.watch);
    const next = (await detail(w.watch)).listings.find((x) => x.listingId !== w.id);
    await read(next?.listingId as number, { title, condition: 'refurbished' });
    expect(eventsOf(tmp.db)).toMatchObject([{ kind: 'price_drop', listingId: next?.listingId }]);
  });
});

describe('"Alert me for this one too"', () => {
  it('the next read alerts, and a later lookup takes nothing back', async () => {
    const title = `${NAME} Refurbished`;
    const w = await watching(NAME, { targetPrice: cad(12_000), dropBasisPoints: 500 }, title);
    await read(w.id, { title, condition: 'refurbished' });
    await w.track();
    expect((await w.view()).alerts).toEqual({ can: true });
    expect(kinds()).toEqual([]);
    await relookup(w.watch);
    await read(w.id, { title, condition: 'refurbished' });
    expect(kinds()).toEqual(['price_drop']);
  });

  it('is for that listing alone', async () => {
    const title = `${NAME} Refurbished`;
    found = [candidate(title), candidate(title, 'other.example.ca')];
    const w = await watching(NAME, TARGET);
    await w.track();
    const other = (await detail(w.watch)).listings.find((l) => l.listingId !== w.id);
    expect(other?.alerts).toMatchObject({ reason: 'condition' });
  });

  it('a return to stock from before it is not told late; the next one is told, once', async () => {
    const w = await watching(NAME, RESTOCK, NAME);
    const seen = { condition: 'refurbished' } as const;
    await read(w.id, { ...seen, availability: 'out' });
    await read(w.id, seen);
    await w.track();
    await read(w.id, seen);
    await read(w.id, seen);
    expect(kinds()).toEqual([]);
    await read(w.id, { ...seen, availability: 'out' });
    await read(w.id, seen);
    await read(w.id, seen);
    expect(kinds()).toEqual(['restock']);
  });

  it('nor when the next read is another listing’s', async () => {
    found = [candidate(NAME), candidate(NAME, 'other.example.ca')];
    const w = await watching(NAME, RESTOCK);
    const other = (await detail(w.watch)).listings.find((l) => l.listingId !== w.id);
    await read(w.id, { condition: 'refurbished', availability: 'out' });
    await read(w.id, { condition: 'refurbished' });
    await w.track();
    await read(other?.listingId as number, { condition: 'new' });
    expect(kinds()).toEqual([]);
  });

  it('out of stock when it is pressed: the return is told', async () => {
    const w = await watching(NAME, RESTOCK, NAME);
    await read(w.id, { condition: 'refurbished', availability: 'out' });
    await w.track();
    await read(w.id, { condition: 'refurbished' });
    expect(kinds()).toEqual(['restock']);
  });

  it('nor is it told late where the page comes to say new', async () => {
    const w = await watching(NAME, RESTOCK, NAME);
    await read(w.id, { condition: 'refurbished', availability: 'out' });
    await read(w.id, { condition: 'refurbished' });
    await read(w.id, { condition: 'new' });
    expect(kinds()).toEqual([]);
    await read(w.id, { condition: 'new', availability: 'out' });
    await read(w.id, { condition: 'new' });
    expect(kinds()).toEqual(['restock']);
  });

  /** Prices read before and after the press, all of a refurbished one, with the 5% drop rule. */
  async function around(before: readonly number[], after: readonly number[]) {
    const w = await watching(NAME, { dropBasisPoints: 500 }, NAME);
    for (const sticker of before) await read(w.id, { condition: 'refurbished', sticker });
    expect(kinds()).toEqual([]);
    await w.track();
    for (const sticker of after) await read(w.id, { condition: 'refurbished', sticker });
    return kinds();
  }

  it('a drop that was over before it is not told', async () => {
    const over = [20_000, 20_000, 20_000, 15_000, 15_000, 20_000];
    expect(await around(over, [20_000, 20_000])).toEqual([]);
  });

  it('a price that is still below the usual one is, as of its next read', async () => {
    const still = [20_000, 20_000, 20_000, 20_000, 15_000, 15_000];
    expect(await around(still, [15_000])).toEqual(['price_drop']);
    const event = eventsOf(tmp.db)[0];
    const o = schema.priceObservation;
    const at = tmp.db.orm
      .select({ at: o.observedAt })
      .from(o)
      .where(eq(o.id, event?.observationId as number))
      .get();
    expect(at).toEqual({ at: clock.iso() });
  });
});

describe('what is said of it', () => {
  it('an alert names the condition the title does not, whoever chose the listing', async () => {
    const chosen = await watching(PAGE, TARGET);
    await read(chosen.id, { condition: 'used_good' });
    expect(sentTitle()).toBe(`Price alert (used): ${NAME}`);
  });

  it('a title that says it is left to say it, and new or not stated is not named', async () => {
    const title = `${NAME} Refurbished`;
    const chosen = await watching(PAGE, TARGET);
    await read(chosen.id, { title, condition: 'refurbished' });
    expect(sentTitle()).toBe(`Price alert: ${title}`);
    const other = await watching('https://other.example.ca/products/zx100', TARGET);
    await read(other.id, { condition: 'new' });
    expect(sentTitle()).toBe(`Price alert: ${NAME}`);
    const third = await watching('https://third.example.ca/products/zx100', TARGET);
    await read(third.id, { condition: 'unknown' });
    expect(sentTitle()).toBe(`Price alert: ${NAME}`);
  });

  it('a target already met by it alone is not said to be met', async () => {
    const w = await watching(NAME, { targetPrice: cad(1) }, NAME);
    await read(w.id, { condition: 'refurbished' });
    const met = async () => {
      const { watch, listings } = await detail(w.watch);
      return atTargetText(watch, listings, cad(12_000));
    };
    expect(await met()).toBeNull();
    await w.track();
    expect(await met()).toContain('is already at or under this target');
  });

  it('the view says why no alert can come of a followed listing, in the rules’ order', async () => {
    const w = await watching(NAME, TARGET, `${NAME} Refurbished`);
    const s = schema.store;
    tmp.db.orm.update(s).set({ trustTier: 'blocked' }).run();
    expect((await w.view()).alerts).toEqual({ can: false, reason: 'store_blocked' });
    tmp.db.orm.update(schema.listing).set({ goneAt: clock.iso() }).run();
    expect((await w.view()).alerts).toEqual({ can: false, reason: 'gone' });
    const v = schema.matchVerdict;
    tmp.db.orm.delete(v).where(eq(v.relation, 'exact')).run();
    expect((await w.view()).alerts).toEqual({ can: false, reason: 'unconfirmed' });
    await post(`/watches/${w.watch}/listings/${w.id}/exclude`);
    expect((await w.view()).alerts).toBeNull();
    await post(`/watches/${w.watch}/listings/${w.id}/wrong-match`);
    const link = schema.watchListing;
    tmp.db.orm.update(link).set({ role: 'tracked' }).where(eq(link.listingId, w.id)).run();
    expect((await w.view()).alerts).toEqual({ can: false, reason: 'marked_wrong' });
  });
});
