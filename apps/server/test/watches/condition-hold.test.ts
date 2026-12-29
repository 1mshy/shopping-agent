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
import { pageUrlOf } from '../../src/sweep/gone.ts';
import { CODE_ONLY_VERSIONS, checkListing, evaluateObservation } from '../../src/sweep/index.ts';
import { type Candidate, createWatchRoutes, createWatchService } from '../../src/watches/index.ts';
import {
  CA,
  Clock,
  depsOf,
  eventsOf,
  listingRow,
  MIN,
  observationsOf,
  PROFILE,
  readOf,
  TempDb,
} from '../sweep/harness.ts';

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

/** Its page is confirmed gone and blocked for the watch, as the sweep leaves it. */
function gone(watch: number, id: number) {
  const { listing: l, watchBlockedUrl } = schema;
  tmp.db.orm.update(l).set({ goneAt: clock.iso() }).where(eq(l.id, id)).run();
  const urlCanonical = pageUrlOf(listingRow(tmp.db, id)?.urlCanonical as string);
  const block = { profileId: PROFILE, watchId: watch, listingId: id, urlCanonical };
  const why = { reason: 'not_found' as const, blockedAt: clock.iso() };
  tmp.db.orm
    .insert(watchBlockedUrl)
    .values({ ...block, ...why })
    .run();
}
const act = (w: { watch: number; id: number }, action: string, body: object = {}) =>
  post(`/watches/${w.watch}/listings/${w.id}/${action}`, body);
/** What is read while the watch is paused, for another watch on the same page: it judges none of it. */
async function unjudged(watch: number, reads: () => Promise<unknown>) {
  await post('/watches', { input: PAGE });
  const w = schema.watch;
  const pause = (pausedAt: string | null) =>
    tmp.db.orm.update(w).set({ pausedAt }).where(eq(w.id, watch)).run();
  pause(clock.iso());
  await reads();
  pause(null);
}
/** The listing's newest observation. */
const newest = (id: number) => observationsOf(tmp.db, id).at(-1)?.id as number;
/** Judges a read now that was stored earlier, as a check that died before that is resumed. */
const resume = (listingId: number, observationId: number) =>
  evaluateObservation(
    { db: tmp.db, now: clock.now, market: CA, versions: CODE_ONLY_VERSIONS, log: () => {} },
    { listingId, observationId, failedBeforeAt: null },
  )[0];
/** A link watch whose page read this and is gone, and the listing its lookup then found. */
async function replaced(rules: object, own: Parameters<typeof readOf>[0], title: string) {
  const w = await watching(PAGE, rules);
  await read(w.id, { sticker: 20_000, ...own });
  gone(w.watch, w.id);
  found = [candidate(title, 'other.example.ca')];
  await relookup(w.watch);
  const next = (await detail(w.watch)).listings.find((x) => x.listingId !== w.id);
  expect(next).toMatchObject({ role: 'tracked', addedBy: 'discovery' });
  return { ...w, next: next?.listingId as number };
}

describe('found by name and not new: followed and read, and no alert', () => {
  it.each([
    ['(a) the title says so, the page states nothing', `${NAME} Refurbished`, 'unknown'],
    ['(b) the title says so, the page states new', `${NAME} Refurbished`, 'new'],
    ['(c) only the page states it', NAME, 'refurbished'],
    ['(d) the title says so, the page states used', `${NAME} Refurbished`, 'used'],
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

describe('a grade is held as a word is', () => {
  it.each([
    ['for_parts', 'for_parts'],
    ['used', 'used'],
    ['used_like_new', 'used'],
    ['used_fair', 'used'],
    ['open_box', 'open_box'],
  ] as const)('a page that says %s', async (condition, says) => {
    const w = await watching(NAME, TARGET, NAME);
    expect((await read(w.id, { condition }))?.price).toMatchObject(HELD);
    expect((await w.view()).alerts).toEqual({ can: false, reason: 'condition', says });
  });
});

// A page that states used goods is read as "used" (P2-C4, owner 2026-12-28).
describe('a page that states used, and no grade', () => {
  const SEEN = { condition: 'used' } as const;
  const DROP = { ...SEEN, sticker: 5_000 };

  it('is held in a watch by name, for a return to stock too, and the card says why', async () => {
    const w = await watching(NAME, { ...RESTOCK, targetPrice: cad(12_000) }, NAME);
    await read(w.id, { ...SEEN, availability: 'out' });
    expect((await read(w.id, SEEN))?.price).toMatchObject(HELD);
    expect(kinds()).toEqual([]);
    expect(await w.view()).toMatchObject({
      ...{ condition: 'used', conditionUnknown: false },
      alerts: { can: false, reason: 'condition', says: 'used' },
    });
  });

  it('so it is from the read on that says so, where the page had said new', async () => {
    const w = await watching(NAME, { ...RESTOCK, targetPrice: cad(9_000) }, NAME);
    await read(w.id, { condition: 'new' });
    expect((await w.view()).alerts).toEqual({ can: true });
    await read(w.id, { condition: 'new', availability: 'out' });
    const back = await read(w.id, DROP);
    expect(back?.price).toMatchObject(HELD);
    expect(back?.restock).toMatchObject({ fired: false });
    expect(kinds()).toEqual([]);
    expect(await w.view()).toMatchObject({
      condition: 'used',
      alerts: { can: false, reason: 'condition', says: 'used' },
    });
  });

  it.each([
    ['a pasted address', PAGE],
    ['a name that asks for used', `used ${NAME}`],
  ])('%s gets the alert, which says so', async (_, input) => {
    const w = await watching(input, TARGET, ...(input === PAGE ? [] : [NAME]));
    await read(w.id, SEEN);
    expect(kinds()).toEqual(['price_drop']);
    expect(sentTitle()).toBe(`Price alert (used): ${NAME}`);
    expect(await w.view()).toMatchObject({ condition: 'used', alerts: { can: true } });
  });

  it('so does "Alert me for this one too"', async () => {
    const w = await watching(NAME, TARGET, NAME);
    await read(w.id, SEEN);
    await w.track();
    await read(w.id, SEEN);
    expect(kinds()).toEqual(['price_drop']);
    expect(sentTitle()).toBe(`Price alert (used): ${NAME}`);
  });

  it('gives way to what a later read states, and a read that states nothing leaves it', async () => {
    const w = await watching(NAME, TARGET, NAME);
    await read(w.id, SEEN);
    expect((await read(w.id, { condition: 'unknown' }))?.price).toMatchObject(HELD);
    expect(listingRow(tmp.db, w.id)?.condition).toBe('used');
    expect((await read(w.id, { condition: 'new' }))?.price?.fired).toBe(true);
    expect(listingRow(tmp.db, w.id)?.condition).toBe('new');
    expect(await w.view()).toMatchObject({ condition: 'new', alerts: { can: true } });
  });

  it('and to a grade', async () => {
    const w = await watching(NAME, TARGET, NAME);
    await read(w.id, SEEN);
    await read(w.id, { condition: 'used_good' });
    expect(listingRow(tmp.db, w.id)?.condition).toBe('used_good');
    expect((await w.view()).condition).toBe('used_good');
  });

  it.each([
    ['Open Box', 'open_box'],
    ['Refurbished', 'refurbished'],
    ['for parts', 'for_parts'],
  ] as const)('a title that says %s is what the app says', async (words, says) => {
    const title = `${NAME} ${words}`;
    const w = await watching(NAME, TARGET, title);
    expect((await read(w.id, { ...SEEN, title }))?.price).toMatchObject(HELD);
    expect(await w.view()).toMatchObject({ condition: says, alerts: { says } });
    // The read keeps the page's own word.
    expect(observationsOf(tmp.db, w.id).at(-1)?.statedCondition).toBe('used');
    // The title says it, so the message need not: and it does not say "used".
    const chosen = await watching(PAGE, TARGET);
    await read(chosen.id, { ...DROP, title });
    expect(sentTitle()).toBe(`Price alert: ${title}`);
  });

  it('nor does the message say "used" where the title is cut before its "open box"', async () => {
    const w = await watching(PAGE, TARGET);
    await read(w.id, { ...SEEN, title: `${NAME} ${'x'.repeat(100)} Open Box` });
    expect(sentTitle()).toMatch(/^Price alert \(open box\): Acme ZX100 x+…$/);
  });

  it('the options of the variant say it as a title does', async () => {
    const w = await watching(NAME, TARGET, NAME);
    const variant = { Condition: 'Open Box' };
    const seen = { key: 'sku:O', label: 'Open Box', selector: { sku: 'O' }, options: variant };
    await read(w.id, {
      ...{ ...SEEN, variant },
      variants: {
        seen: [{ ...seen, named: true }],
        chosen: { ...seen, named: true },
        byDefault: true,
      },
    });
    expect(await w.view()).toMatchObject({ condition: 'open_box', alerts: { says: 'open_box' } });
  });

  it('a title takes no grade from a page: open box beside "used, good" stays used', async () => {
    const title = `${NAME} Open Box`;
    const w = await watching(NAME, TARGET, title);
    await read(w.id, { title, condition: 'used_good' });
    expect(await w.view()).toMatchObject({ condition: 'used_good', alerts: { says: 'used' } });
  });
});

describe('which listing speaks for a link watch', () => {
  const USED = `${NAME} Refurbished`;
  const SEEN = { title: USED, condition: 'refurbished' } as const;

  it('the person’s own page that was not new, still after they stop following it', async () => {
    const w = await replaced(TARGET, SEEN, USED);
    await act(w, 'exclude');
    const view = (await detail(w.watch)).listings.find((l) => l.listingId === w.next);
    // Not held for its condition: only no price of it has been read yet.
    expect(view?.alerts).toEqual({ can: null, reason: 'no_price_yet' });
    await read(w.next, SEEN);
    expect(eventsOf(tmp.db)).toMatchObject([{ kind: 'price_drop', listingId: w.next }]);
  });

  /** Their page read refurbished, the new variant chosen on the card, its page gone, one found. */
  async function leftForNew() {
    const variant = (sku: string, label: string) => ({
      key: `sku:${sku}`,
      label,
      selector: { sku },
      options: { Condition: label },
      named: true,
    });
    const seen = [variant('N', 'New'), variant('R', 'Refurbished')];
    const of = (n: 0 | 1, byDefault = false) =>
      ({
        ...{ condition: 'unknown', variant: { Condition: seen[n]?.label }, sticker: 20_000 },
        variants: { seen, chosen: seen[n], byDefault },
      }) as Parameters<typeof readOf>[0];
    const w = await watching(PAGE, TARGET);
    await read(w.id, of(1, true));
    await act(w, 'variant', { key: 'sku:N' });
    const mine = (await detail(w.watch)).listings.find((l) => l.role === 'tracked');
    await read(mine?.listingId as number, of(0));
    gone(w.watch, mine?.listingId as number);
    found = [candidate(USED, 'other.example.ca')];
    await relookup(w.watch);
    const next = (await detail(w.watch)).listings.find((l) => l.storeHost === 'other.example.ca');
    expect(next).toMatchObject({ role: 'tracked', addedBy: 'discovery' });
    return { ...w, chosen: mine?.listingId as number, next: next?.listingId as number };
  }

  it('and not a variant of it that they left for the new one', async () => {
    const w = await leftForNew();
    expect((await read(w.next, SEEN))?.price).toMatchObject(HELD);
  });

  it.each(['exclude', 'wrong-match'])(
    'nor once they follow neither, the new one the last they did: %s',
    async (action) => {
      const w = await leftForNew();
      await act({ ...w, id: w.chosen }, action);
      expect((await read(w.next, SEEN))?.price).toMatchObject(HELD);
      const view = (await detail(w.watch)).listings.find((l) => l.listingId === w.next);
      expect(view?.alerts).toMatchObject({ can: false, reason: 'condition' });
    },
  );

  it('but the refurbished one does where they went back to it before they left that too', async () => {
    const w = await leftForNew();
    await act({ ...w, id: w.chosen }, 'exclude');
    clock.advance(MIN);
    await act(w, 'track');
    await act(w, 'exclude');
    await read(w.next, SEEN);
    expect(eventsOf(tmp.db)).toMatchObject([{ kind: 'price_drop', listingId: w.next }]);
  });

  it('nor another shop’s listing that they asked alerts of', async () => {
    const w = await replaced(TARGET, {}, USED);
    found = [...found, candidate(USED, 'third.example.ca')];
    await relookup(w.watch);
    const third = (await detail(w.watch)).listings.find((l) => l.storeHost === 'third.example.ca');
    await act({ ...w, id: w.next }, 'track');
    expect((await read(third?.listingId as number, SEEN))?.price).toMatchObject(HELD);
  });

  it('nor one the lookup found at the same address', async () => {
    const w = await replaced(TARGET, {}, USED);
    const l = schema.listing;
    const own = tmp.db.orm.select().from(l).where(eq(l.id, w.id)).get();
    const at = { storeId: own?.storeId as number, urlCanonical: `${PAGE}#variant=sku:R` };
    tmp.db.orm.update(l).set(at).where(eq(l.id, w.next)).run();
    expect((await read(w.next, SEEN))?.price).toMatchObject(HELD);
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

  it.each([
    'not refurbished',
    'not used or refurbished',
    'no refurbished or used',
    'without refurbished',
    'except refurbished',
    'excluding refurbished',
    'excluding used or refurbished',
    'no refurb, no open box',
  ])('a name that refuses it does not: %s', async (words) => {
    const title = `${NAME} Refurbished`;
    const w = await watching(`${NAME} ${words}`, TARGET, title);
    expect((await read(w.id, { title, condition: 'refurbished' }))?.price).toMatchObject(HELD);
    expect((await w.view()).alerts).toEqual({
      can: false,
      reason: 'condition',
      says: 'refurbished',
    });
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

describe('a return to stock the hold kept back is not told late, whatever changes after it', () => {
  const SEEN = { condition: 'refurbished' } as const;
  const DAYS = 24 * 60 * MIN;
  /** Sold out and back while held, which sends nothing. */
  async function returned(seen: Parameters<typeof readOf>[0], ...titles: string[]) {
    const w = await watching(NAME, RESTOCK, ...titles);
    await read(w.id, { ...seen, availability: 'out' });
    await read(w.id, seen);
    expect(kinds()).toEqual([]);
    return w;
  }
  /** The next return is told: nothing here silences the listing for good. */
  async function nextIsTold(id: number, seen: Parameters<typeof readOf>[0]) {
    expect(kinds()).toEqual([]);
    await read(id, { ...seen, availability: 'out' });
    await read(id, seen);
    expect(kinds()).toEqual(['restock']);
  }

  it('the button, and weeks later a lookup that stores another title', async () => {
    const w = await returned(SEEN, NAME);
    await w.track();
    await read(w.id, SEEN);
    clock.advance(14 * DAYS);
    found = [candidate(`${NAME} Coffee Maker`)];
    await relookup(w.watch);
    await read(w.id, SEEN);
    await nextIsTold(w.id, SEEN);
  });

  it('the button, and right after it a lookup that stores another title', async () => {
    const w = await returned(SEEN, `${NAME} Refurbished`);
    await w.track();
    found = [candidate(`${NAME} (Refurbished)`)];
    await relookup(w.watch);
    await read(w.id, SEEN);
    await nextIsTold(w.id, SEEN);
  });

  it('another variant chosen on the card, and this one again', async () => {
    const variant = (sku: string, label: string) => ({
      key: `sku:${sku}`,
      label,
      selector: { sku },
      options: { Condition: label },
      named: true,
    });
    const seen = [variant('N', 'New'), variant('R', 'Refurbished')];
    const of = (n: 0 | 1, byDefault = false) =>
      ({
        ...{ condition: 'unknown', variant: { Condition: seen[n]?.label } },
        variants: { seen, chosen: seen[n], byDefault },
      }) as Parameters<typeof readOf>[0];
    const w = await watching(NAME, RESTOCK, NAME);
    await read(w.id, { ...of(1, true), availability: 'out' });
    await read(w.id, of(1));
    expect((await w.view()).alerts).toMatchObject({ says: 'refurbished' });
    await act(w, 'variant', { key: 'sku:N' });
    const other = (await detail(w.watch)).listings.find((l) => l.listingId !== w.id);
    const now = { ...w, id: other?.listingId as number };
    await read(now.id, of(0));
    clock.advance(14 * DAYS);
    await act(now, 'variant', { key: 'sku:R' });
    expect((await w.view()).alerts).toEqual({ can: true });
    await read(w.id, of(1));
    await nextIsTold(w.id, of(1));
  });

  it('no word of the person: a lookup stores a title without the word', async () => {
    const seen = { condition: 'unknown', title: null } as const;
    const w = await returned(seen, `${NAME} Refurbished`);
    clock.advance(7 * DAYS);
    found = [candidate(NAME)];
    await relookup(w.watch);
    expect((await w.view()).alerts).toEqual({ can: true });
    await read(w.id, seen);
    await nextIsTold(w.id, seen);
  });

  it('nor here: a link watch’s own page is back and now says refurbished itself', async () => {
    const w = await replaced(RESTOCK, {}, NAME);
    await read(w.next, { ...SEEN, availability: 'out' });
    await read(w.next, SEEN);
    clock.advance(7 * DAYS);
    await act(w, 'unblock');
    await read(w.id, { ...SEEN, sticker: 20_000 });
    await read(w.next, SEEN);
    expect(kinds()).toEqual([]);
  });

  it('read while the page said new, in another currency, and held at the first read to compare', async () => {
    const w = await watching(NAME, RESTOCK, NAME);
    await read(w.id, { condition: 'new' });
    await read(w.id, { condition: 'new', availability: 'out' });
    await read(w.id, { condition: 'new', currency: 'USD' });
    expect((await read(w.id, { condition: 'used_good' }))?.restock).toMatchObject({ fired: false });
    clock.advance(7 * DAYS);
    await read(w.id, { condition: 'new' });
    await nextIsTold(w.id, { condition: 'new' });
  });

  it('nor after an older read is judged again', async () => {
    const w = await returned(SEEN, NAME);
    const first = observationsOf(tmp.db, w.id)[0]?.id as number;
    expect(resume(w.id, first)?.restock?.fired).toBe(false);
    await w.track();
    await read(w.id, SEEN);
    await nextIsTold(w.id, SEEN);
  });

  it('a held listing found back at another listing’s read, before its own was judged', async () => {
    found = [candidate(NAME), candidate(NAME, 'other.example.ca')];
    const w = await watching(NAME, RESTOCK);
    const other = (await detail(w.watch)).listings.find((l) => l.listingId !== w.id);
    await read(w.id, { ...SEEN, availability: 'out' });
    await unjudged(w.watch, () => read(w.id, SEEN));
    await read(other?.listingId as number, {});
    await w.track();
    await read(w.id, SEEN);
    await nextIsTold(w.id, SEEN);
  });
});

describe('a return the hold did not keep back is still owed', () => {
  const SEEN = { condition: 'refurbished' } as const;
  /** Followed by the person, sold out, and back in a currency that cannot be compared. */
  async function owed() {
    const w = await watching(NAME, RESTOCK, NAME);
    await w.track();
    await read(w.id, SEEN);
    await read(w.id, { ...SEEN, availability: 'out' });
    await read(w.id, { ...SEEN, currency: 'USD' });
    expect(kinds()).toEqual([]);
    return w;
  }

  it('the button’s call again takes nothing', async () => {
    const w = await owed();
    await w.track();
    await read(w.id, SEEN);
    expect(kinds()).toEqual(['restock']);
  });

  it('nor does to stop following and to follow again', async () => {
    const w = await owed();
    await act(w, 'exclude');
    clock.advance(MIN);
    await w.track();
    await read(w.id, SEEN);
    expect(kinds()).toEqual(['restock']);
  });

  it('nor another watch’s hold on the same listing', async () => {
    const w = await owed();
    const held = await watching(`${NAME} not used`, RESTOCK);
    await read(w.id, { ...SEEN, currency: 'USD' });
    expect((await held.view()).alerts).toMatchObject({ reason: 'condition' });
    await read(w.id, SEEN);
    expect(eventsOf(tmp.db)).toMatchObject([{ kind: 'restock', watchId: w.watch }]);
  });

  it('nor a held listing of the same watch, read in between', async () => {
    found = [candidate(NAME), candidate(NAME, 'other.example.ca')];
    const w = await watching(NAME, RESTOCK);
    const other = (await detail(w.watch)).listings.find((l) => l.listingId !== w.id);
    await read(w.id, { condition: 'new' });
    await read(w.id, { condition: 'new', availability: 'out' });
    await read(w.id, { condition: 'new', currency: 'USD' });
    expect((await read(other?.listingId as number, SEEN))?.price).toMatchObject(HELD);
    await read(w.id, { condition: 'new' });
    expect(eventsOf(tmp.db)).toMatchObject([{ kind: 'restock', listingId: w.id }]);
  });

  it('nor an older read, held then, that is judged after the return', async () => {
    const w = await watching(NAME, RESTOCK, NAME);
    await read(w.id, { condition: 'new' });
    await read(w.id, { ...SEEN, availability: 'out' });
    const then = newest(w.id);
    await unjudged(w.watch, () => read(w.id, { condition: 'new' }));
    expect(resume(w.id, then)?.restock?.fired).toBe(false);
    await read(w.id, { condition: 'new' });
    expect(kinds()).toEqual(['restock']);
  });

  it('nor a title stored after it, which says used', async () => {
    const w = await watching(NAME, RESTOCK, NAME);
    const seen = { condition: 'unknown', title: null } as const;
    await read(w.id, seen);
    await read(w.id, { ...seen, availability: 'out' });
    await read(w.id, { ...seen, currency: 'USD' });
    found = [candidate(`${NAME} Used`)];
    await relookup(w.watch);
    await w.track();
    await read(w.id, seen);
    expect(kinds()).toEqual(['restock']);
  });
});

describe('the hold is judged as of the read', () => {
  it.each([
    ['price', TARGET],
    ['restock', RESTOCK],
  ] as const)('%s: held then, and new since', async (rule, rules) => {
    const w = await watching(NAME, rules, NAME);
    await read(w.id, { condition: 'refurbished', availability: 'out' });
    let then = 0;
    await unjudged(w.watch, async () => {
      await read(w.id, { condition: 'refurbished' });
      then = newest(w.id);
      await read(w.id, { condition: 'new', availability: 'out' });
    });
    expect(resume(w.id, then)?.[rule]?.fired).toBe(false);
    expect(kinds()).toEqual([]);
  });

  it.each([
    ['price', 'page', { condition: 'refurbished' }],
    ['restock', 'page', { condition: 'refurbished' }],
    ['price', 'title', { title: `${NAME} Refurbished` }],
    ['restock', 'title', { title: `${NAME} Refurbished` }],
  ] as const)('%s: new then, and its %s says refurbished since', async (rule, _by, later) => {
    const rules = rule === 'price' ? TARGET : RESTOCK;
    const w = await watching(NAME, rules, NAME);
    await read(w.id, { condition: 'new', availability: 'out' });
    let then = 0;
    await unjudged(w.watch, async () => {
      await read(w.id, { condition: 'new' });
      then = newest(w.id);
      await read(w.id, { condition: 'new', ...later });
    });
    expect(resume(w.id, then)?.[rule]?.fired).toBe(true);
    expect(sentTitle()).not.toContain('refurbished');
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

  it('it is what the listing said at the read the alert is of, by the title as it is shown', async () => {
    const chosen = await watching(PAGE, TARGET);
    await read(chosen.id, { condition: 'used_good' });
    await read(chosen.id, { condition: 'new' });
    expect(kinds()).toEqual(['price_drop']);
    expect(sentTitle()).toBe(`Price alert (used): ${NAME}`);
    // Another word than the condition's own does not say it.
    const both = await watching('https://both.example.ca/products/zx100', TARGET);
    const title = `${NAME} Open Box`;
    await read(both.id, { title, condition: 'for_parts' });
    expect(sentTitle()).toBe(`Price alert (for parts or repair): ${title}`);
    // Nor does one past the end of the title as the message shows it.
    const long = await watching('https://long.example.ca/products/zx100', TARGET);
    await read(long.id, { title: `${NAME} ${'x'.repeat(100)} Refurbished`, condition: 'unknown' });
    expect(sentTitle()).toMatch(/^Price alert \(refurbished\): Acme ZX100 x+…$/);
  });

  it('a gone listing’s return is not told at another listing’s read', async () => {
    found = [candidate(NAME), candidate(NAME, 'other.example.ca')];
    const w = await watching(NAME, RESTOCK);
    const other = (await detail(w.watch)).listings.find((l) => l.listingId !== w.id);
    await read(w.id, { availability: 'out' });
    await unjudged(w.watch, () => read(w.id, {}));
    gone(w.watch, w.id);
    await read(other?.listingId as number, {});
    expect(kinds()).toEqual([]);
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
