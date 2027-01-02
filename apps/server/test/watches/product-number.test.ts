// "This is still my product" (S§5.8 "Another product at the listing's address", unit P2-S18): the
// person takes the product number a shop answers with for the listing's, and takes that back. Through
// the routes, the real sweep and the real Shopify reader over a scripted shop. No network.
import { schema } from '@agentic-dasher/db';
import type { Fetcher, FetcherResult } from '@agentic-dasher/fetch';
import type {
  ListingHistory,
  ProductNumberResponse,
  WatchDetail,
  WatchListingView,
} from '@agentic-dasher/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { storedReads } from '../../src/chat/stored.ts';
import {
  alertEventKey,
  createChannelService,
  recordEvent,
  runOutboxPass,
} from '../../src/notify/index.ts';
import { saveRead } from '../../src/search/store.ts';
import { checkListing } from '../../src/sweep/index.ts';
import type { SweepLogRecord } from '../../src/sweep/log.ts';
import {
  historyOf,
  latestPricedIn,
  newestStatedCondition,
  newestStatedTitle,
  observationById,
  stockTransitionBefore,
  titlesOf,
} from '../../src/sweep/rows.ts';
import { listingState } from '../../src/sweep/state.ts';
import { createWatchRoutes, createWatchService } from '../../src/watches/index.ts';
import { testSecrets } from '../notify/harness.ts';
import {
  CA,
  Clock,
  checkRow,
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
  Script,
  TempDb,
} from '../sweep/harness.ts';

const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const HOST = 'https://shop.example.ca';
const URL_OWN = `${HOST}/products/widget`;

interface Answer {
  readonly status?: number;
  readonly body?: string;
  readonly at?: string;
}
const js = (
  id: number,
  title: string,
  price: number,
  handle = 'widget',
  sizes = ['Default Title'],
) => ({
  body: JSON.stringify({
    ...{ id, title, handle, options: [sizes.length === 1 ? 'Title' : 'Size'] },
    variants: sizes.map((size, i) => ({
      ...{ id: id + 1 + i, title: size, option1: size, price, sku: `S-${id + i}`, available: true },
    })),
  }),
  ...(handle === 'widget' ? {} : { at: `${HOST}/products/${handle}.js` }),
});
const OWN = js(900, 'Widget', 10_000);
const OTHER = js(700, 'Gadget', 6_000);
const THIRD = js(500, 'Gizmo', 2_000);
const ELSEWHERE = js(700, 'Gadget', 6_000, 'gadget');
const NOT_FOUND: Answer = { status: 404, body: '' };
const WALL: Answer = { status: 403, body: '' };
const HTML: Answer = { body: '<!doctype html><html><body>Hello</body></html>' };
const soldOut = (answer: { body: string }) => ({
  body: answer.body.replaceAll('"available":true', '"available":false'),
});
/** A product page whose data states the product, as the page of 700 is read where no endpoint answers. */
const pageOf = (name: string, price: number, condition = 'NewCondition', currency = 'CAD') => {
  const schemaOrg = 'https://schema.org';
  const offer = {
    ...{ '@type': 'Offer', price: (price / 100).toFixed(2), priceCurrency: currency },
    ...{ availability: `${schemaOrg}/InStock`, itemCondition: `${schemaOrg}/${condition}` },
  };
  const data = JSON.stringify({ '@context': schemaOrg, '@type': 'Product', name, offers: offer });
  return {
    body: `<!doctype html><title>${name}</title><script type="application/ld+json">${data}</script><h1>${name}</h1>`,
  };
};

let tmp: TempDb;
let clock: Clock;
let logs: SweepLogRecord[];
let answers: { js: Answer; page: Answer };
let requests: number;
let due: number;
/** Runs while the shop is answering: what a person does during a read. */
let during: (() => void) | null;
let service: ReturnType<typeof createWatchService>;
let app: ReturnType<typeof createWatchRoutes>;

const shop: Fetcher = {
  get: async (request): Promise<FetcherResult> => {
    requests += 1;
    const act = during;
    during = null;
    act?.();
    const api = request.rung === 'api';
    const known = !api || new URL(request.url).pathname.endsWith('.js');
    const answer = !known ? NOT_FOUND : api ? answers.js : answers.page;
    const status = answer.status ?? 200;
    const contentType = api ? 'application/json' : 'text/html; charset=utf-8';
    const text = answer.body ?? '';
    return {
      outcome:
        status === 403
          ? { kind: 'wall', rung: request.rung, vendor: null, mode: 'access_denied' }
          : { kind: status === 404 ? 'not_found' : 'ok', rung: request.rung },
      response: {
        ...{ status, finalUrl: answer.at ?? request.url, headers: { 'content-type': contentType } },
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
  logs = [];
  answers = { js: OWN, page: NOT_FOUND };
  requests = 0;
  due = 0;
  during = null;
  service = createWatchService({
    db: tmp.db,
    now: clock.now,
    market: () => CA,
    onListingsDue: () => {
      due += 1;
    },
    log: (r) => logs.push(r),
  });
  app = createWatchRoutes({
    db: tmp.db,
    watches: service,
    refresh: () => ({ runId: 1, joined: false }),
    now: clock.now,
    marketCountry: () => 'CA',
  });
}
beforeEach(start);
afterEach(() => tmp.dispose());
/** Once more on a new database. */
function again() {
  tmp.dispose();
  start();
}

/** One listing with one watch, whose rule is the default drop. */
function listed() {
  const storeId = insertStore(tmp.db, { host: 'shop.example.ca' });
  const id = insertListing(tmp.db, clock, { storeId, url: URL_OWN });
  tmp.db.orm.update(schema.listing).set({ title: URL_OWN }).where(eq(schema.listing.id, id)).run();
  const watchId = insertWatch(tmp.db, clock);
  follow(tmp.db, watchId, id);
  return { id, watchId };
}

async function read(id: number, next: Partial<typeof answers> = {}, after = 12 * HOUR) {
  answers = { ...answers, ...next };
  clock.advance(after);
  const {
    readListing: _,
    endpointReaders: __,
    ...real
  } = depsOf(tmp, clock, new Script().read, logs);
  return (await checkListing({ ...real, fetcher: shop }, id, { force: true })).outcome;
}

/** A read that is stored, and the app stops before it is judged. */
async function stopped(id: number) {
  clock.advance(12 * HOUR);
  const { readListing: _, endpointReaders: __, ...real } = depsOf(tmp, clock, new Script().read);
  const hooks = {
    afterObservationWritten: () => {
      throw new Error('stopped');
    },
  };
  await expect(
    checkListing({ ...real, fetcher: shop, hooks }, id, { force: true }),
  ).rejects.toThrow('stopped');
}

/** The prices read before: enough for the alert rule to know what is usual. */
const FIRST = [10_000, 10_000, 10_000, 10_000];

/** A listing of the first product, whose last read `answer` was refused. */
async function refused(answer: Answer = OTHER, first: Answer = OWN) {
  const at = listed();
  for (const _ of FIRST) await read(at.id, { js: first });
  expect((await read(at.id, { js: answer })).kind).toBe('failed');
  return at;
}

async function viewOf(watchId: number, listingId: number): Promise<WatchListingView> {
  const detail = (await (await app.request(`/watches/${watchId}`)).json()) as WatchDetail;
  return detail.listings.find((l) => l.listingId === listingId) as WatchListingView;
}
const productOf = async (at: { watchId: number; id: number }) =>
  (await viewOf(at.watchId, at.id)).product;

async function press(at: { watchId: number; id: number }, from: unknown, to: unknown) {
  const res = await app.request(`/watches/${at.watchId}/listings/${at.id}/product`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ from, to }),
  });
  return { status: res.status, json: (await res.json()) as ProductNumberResponse };
}
async function pressed(at: { watchId: number; id: number }, from: string, to: string) {
  const { status, json } = await press(at, from, to);
  expect({ status, changed: json.changed }).toEqual({ status: 200, changed: true });
  expect(json.listing.product?.now).toBe(to);
  return json.listing;
}
const dueNow = (id: number) => (checkRow(tmp.db, id)?.nextCheckAt ?? '9') <= clock.iso();
const prices = (id: number) => observationsOf(tmp.db, id).map((o) => o.sticker);
/** The rows an act may change, whole. */
const rowsOf = (id: number) => [listingRow(tmp.db, id), checkRow(tmp.db, id)];
const dropped = () => eventsOf(tmp.db).filter((e) => e.kind === 'price_drop').length;

describe('the number a page can offer', () => {
  it("is the one the last read was refused for, at the listing's address or at another", async () => {
    for (const [answer, cause] of [
      [OTHER, 'other_id_here'],
      [ELSEWHERE, 'other_id_elsewhere'],
    ] as const) {
      const at = listed();
      expect(await productOf(at)).toBeNull();
      await read(at.id);
      expect(await productOf(at)).toEqual({ now: '900', refused: null, taken: null, ended: null });
      const page = {
        body: '<!doctype html><title>Gadget</title>',
        at: `${HOST}/products/gadget`,
      };
      await read(at.id, { js: answer, page: answer === OTHER ? NOT_FOUND : page });
      expect(checkRow(tmp.db, at.id)?.lastError).toBe(cause);
      expect(await productOf(at)).toEqual({ now: '900', refused: '700', taken: null, ended: null });
      expect(listingRow(tmp.db, at.id)?.otherProduct).toEqual({
        refused: { id: '700', at: clock.iso() },
        ...(answer === OTHER
          ? {}
          : { elsewhere: [{ id: '700', url: page.at, since: clock.iso() }] }),
      });
      again();
    }
  });

  it('is gone with any other read: a good one, or one that failed for another reason', async () => {
    const collection = { ...HTML, at: `${HOST}/collections/all` };
    for (const [what, next] of Object.entries({
      'a good read': { js: OWN, page: NOT_FOUND },
      'a page that does not exist': { js: NOT_FOUND, page: NOT_FOUND },
      'no price': { js: NOT_FOUND, page: HTML },
      'a page of no product': { js: NOT_FOUND, page: collection },
      'a page of no product after another product': { js: ELSEWHERE, page: collection },
    })) {
      const at = await refused();
      await read(at.id, next);
      const since = expect.any(String);
      expect((await productOf(at))?.refused, what).toBeNull();
      // What the endpoint said of another page stays (P2-S31).
      const elsewhere = [{ id: '700', url: `${HOST}/products/gadget`, since }];
      expect(listingRow(tmp.db, at.id)?.otherProduct, what).toEqual(
        next.js === ELSEWHERE ? { elsewhere } : null,
      );
      expect((await press(at, '900', '700')).json.changed, what).toBe(false);
      again();
    }
  });

  it('is not one that "Read it again" has set aside: the next read says what the shop has', async () => {
    const at = await refused();
    tmp.db.orm.update(schema.listing).set({ goneAt: clock.iso() }).run();
    expect(service.unblockListing(1, at.watchId, at.id).changed).toBe(true);
    expect((await productOf(at))?.refused).toBeNull();
    expect((await press(at, '900', '700')).json.changed).toBe(false);
    await read(at.id);
    expect((await productOf(at))?.refused).toBe('700');
  });

  it('is not one that a build from before the column left standing', async () => {
    const at = await refused();
    // That build read the page again and wrote what it knows to write.
    const lastReadAt = new Date(clock.ms + HOUR).toISOString();
    tmp.db.orm.update(schema.listingCheck).set({ lastReadAt }).run();
    expect((await productOf(at))?.refused).toBeNull();
    expect((await press(at, '900', '700')).json.changed).toBe(false);
  });
});

describe('the watch of a listing refused for another product number (P2-W3a)', () => {
  const watchOf = async (watchId: number) =>
    ((await (await app.request(`/watches/${watchId}`)).json()) as WatchDetail).watch;
  const says = { can: false, reason: 'other_product' };

  it('says that no alert can come, and why, until the product is back', async () => {
    const at = await refused();
    expect((await viewOf(at.watchId, at.id)).alerts).toEqual(says);
    expect((await watchOf(at.watchId)).alerts).toEqual(says);
    // The shop answers at each read, so the list does not say that it cannot be read.
    for (let i = 0; i < 3; i++) await read(at.id);
    expect(await watchOf(at.watchId)).toMatchObject({ alerts: says, noShopReadable: false });
    await read(at.id, { js: OWN });
    expect((await watchOf(at.watchId)).alerts).toEqual({ can: true });
  });

  it('or until the person says that it is still theirs, or the read fails for another reason', async () => {
    const at = await refused();
    // The same number, now at the address the shop sends the link on to.
    const gadget = {
      body: '<!doctype html><title>Gadget</title>',
      at: `${HOST}/products/gadget`,
    };
    await read(at.id, { js: ELSEWHERE, page: gadget });
    expect(checkRow(tmp.db, at.id)?.lastError).toBe('other_id_elsewhere');
    expect((await watchOf(at.watchId)).alerts).toEqual(says);
    await pressed(at, '900', '700');
    expect((await watchOf(at.watchId)).alerts).toEqual({ can: true });
    again();
    const walled = await refused();
    await read(walled.id, { js: WALL, page: WALL });
    expect((await watchOf(walled.watchId)).alerts).toEqual({ can: true });
  });

  it('beside another listing that can, only the listing says it', async () => {
    const at = await refused();
    const other = insertListing(tmp.db, clock, { storeId: insertStore(tmp.db) });
    follow(tmp.db, at.watchId, other);
    const r = readOf();
    const result = { kind: 'read' as const, read: r, methods: [], candidates: r.candidates };
    const deps = depsOf(tmp, clock, async () => result);
    await checkListing(deps, other, { force: true });
    expect((await watchOf(at.watchId)).alerts).toEqual({ can: true });
    expect((await viewOf(at.watchId, at.id)).alerts).toEqual(says);
  });
});

describe('taking the number', () => {
  it('is for every watch that follows the listing, asks the shop nothing, and reads it from then on', async () => {
    const at = await refused();
    const second = insertWatch(tmp.db, clock);
    follow(tmp.db, second, at.id);
    const asked = requests;
    clock.advance(HOUR);
    const view = await pressed(at, '900', '700');
    expect(view.product).toEqual({
      now: '700',
      refused: null,
      taken: { at: clock.iso(), before: '900' },
      ended: null,
    });
    expect(view).toMatchObject({ lastError: null, consecutiveErrors: 0, title: 'Widget' });
    expect(requests).toBe(asked);
    expect(due).toBe(1);
    expect(dueNow(at.id)).toBe(true);
    expect((await viewOf(second, at.id)).product).toEqual(view.product);
    expect(prices(at.id)).toEqual(FIRST);

    for (let i = 0; i < 2; i++) expect((await read(at.id)).kind).toBe('read');
    expect(prices(at.id)).toEqual([...FIRST, 6_000, 6_000]);
    // One alert of the lower price for each of the two watches.
    expect(dropped()).toBe(2);
    expect(logs.filter((l) => l.event === 'product_number_set')).toEqual([
      {
        ...{ level: 'info', event: 'product_number_set', at: expect.any(String) },
        ...{ listingId: at.id, watchId: at.watchId, act: 'taken', from: '900', to: '700' },
      },
    ]);
    // It stands on the listing's own record, and on the page, through later reads.
    expect((await productOf(at))?.taken?.before).toBe('900');
  });

  it('refuses a third product as before, and offers it', async () => {
    const at = await refused();
    await pressed(at, '900', '700');
    await read(at.id);
    expect((await read(at.id, { js: THIRD })).kind).toBe('failed');
    expect(prices(at.id)).toEqual([...FIRST, 6_000]);
    expect(await productOf(at)).toMatchObject({
      ...{ now: '700', refused: '500', taken: { before: '900' } },
    });
  });

  it('brings a listing back that was confirmed gone, and drops the blocks that caused', async () => {
    const at = await refused();
    tmp.db.orm.update(schema.listing).set({ goneAt: clock.iso() }).run();
    tmp.db.orm
      .insert(schema.watchBlockedUrl)
      .values({
        ...{ profileId: 1, watchId: at.watchId, listingId: at.id, urlCanonical: URL_OWN },
        ...{ reason: 'not_found' as const, blockedAt: clock.iso() },
      })
      .run();
    const view = await pressed(at, '900', '700');
    expect(view).toMatchObject({ gone: null, blocked: false });
    expect(dueNow(at.id)).toBe(true);
  });

  it('changes nothing where the page is old, and says so', async () => {
    const at = await refused();
    const before = rowsOf(at.id);
    const asked = due;
    for (const [from, to] of [
      ['900', '500'],
      ['800', '700'],
      ['700', '900'],
      ['900', '900'],
    ] as const) {
      const { status, json } = await press(at, from, to);
      expect({ status, changed: json.changed }).toEqual({ status: 200, changed: false });
      expect(json.listing.product).toEqual({
        now: '900',
        refused: '700',
        taken: null,
        ended: null,
      });
    }
    // Another product answers since the page was drawn.
    await read(at.id, { js: THIRD });
    const now = rowsOf(at.id);
    expect((await press(at, '900', '700')).json).toMatchObject({
      ...{ changed: false, listing: { product: { refused: '500' } } },
    });
    expect(rowsOf(at.id)).toEqual(now);
    // Pressed twice: the second finds the number as it asked for.
    await pressed(at, '900', '500');
    const taken = rowsOf(at.id);
    expect((await press(at, '900', '500')).json.changed).toBe(false);
    expect(rowsOf(at.id)).toEqual(taken);
    expect(due).toBe(asked + 1);
    expect(before).not.toEqual(taken);
  });

  it('is not for a paused watch, one that does not follow the listing, or an archived one', async () => {
    const at = await refused();
    const before = rowsOf(at.id);
    const setWatch = (over: object) => tmp.db.orm.update(schema.watch).set(over).run();
    setWatch({ pausedAt: clock.iso() });
    expect((await press(at, '900', '700')).json.changed).toBe(false);
    setWatch({ pausedAt: null });
    for (const role of ['candidate', 'excluded'] as const) {
      tmp.db.orm.update(schema.watchListing).set({ role }).run();
      expect((await press(at, '900', '700')).json.changed, role).toBe(false);
    }
    tmp.db.orm.update(schema.watchListing).set({ role: 'tracked' }).run();
    setWatch({ archivedAt: clock.iso() });
    const { status, json } = await press(at, '900', '700');
    expect(status).toBe(409);
    expect(json).toMatchObject({ error: { code: 'archived' } });
    expect(rowsOf(at.id)).toEqual(before);
    expect(due).toBe(0);
  });

  it('is not for another person’s watch, which is unknown to them', async () => {
    const at = await refused();
    const before = rowsOf(at.id);
    const mine = app;
    app = createWatchRoutes({
      ...{ db: tmp.db, watches: service, refresh: () => ({ runId: 1, joined: false }) },
      profileId: () => 2,
    });
    for (const [from, to] of [
      ['900', '700'],
      ['700', '900'],
    ] as const) {
      const { status, json } = await press(at, from, to);
      expect(status).toBe(404);
      expect(json).toMatchObject({ error: { code: 'not_found' } });
    }
    expect(rowsOf(at.id)).toEqual(before);
    expect(due).toBe(0);
    app = mine;
    await pressed(at, '900', '700');
  });

  it('refuses a listing the watch has not, and a body that is not two numbers', async () => {
    const at = await refused();
    const before = rowsOf(at.id);
    expect((await press({ ...at, id: 999 }, '900', '700')).status).toBe(404);
    expect((await press({ ...at, watchId: 999 }, '900', '700')).status).toBe(404);
    for (const [from, to] of [
      [undefined, '700'],
      ['900', undefined],
      ['900', ''],
      ['900', '7'.repeat(65)],
      [900, 700],
    ])
      expect((await press(at, from, to)).status).toBe(400);
    expect(rowsOf(at.id)).toEqual(before);
  });
});

describe('taking it back', () => {
  it('makes the listing what it was: the same answer is refused again, its first product accepted', async () => {
    const at = await refused();
    const was = listingRow(tmp.db, at.id);
    await pressed(at, '900', '700');
    // Good reads in between put the other product's title among those the listing has had, which
    // alone would accept the same answer afterwards.
    for (let i = 0; i < 3; i++) expect((await read(at.id)).kind).toBe('read');
    const between = listingRow(tmp.db, at.id) as NonNullable<ReturnType<typeof listingRow>>;
    expect(titlesOf(tmp.db, between).sort()).toEqual(['Gadget', 'Widget']);

    expect(dueNow(at.id)).toBe(false);
    const view = await pressed(at, '700', '900');
    expect(view.product).toEqual({ now: '900', refused: null, taken: null, ended: null });
    expect(dueNow(at.id)).toBe(true);
    const { title, sku, externalId, identifiers, variantsSeen } = was ?? {};
    expect(listingRow(tmp.db, at.id)).toMatchObject({
      ...{ title, sku, externalId, identifiers, variantsSeen, platformProductId: '900' },
    });
    // The prices read meanwhile stay in the history.
    expect(prices(at.id)).toEqual([...FIRST, 6_000, 6_000, 6_000]);

    for (let i = 0; i < 2; i++) expect((await read(at.id)).kind).toBe('failed');
    expect(await productOf(at)).toEqual({ now: '900', refused: '700', taken: null, ended: null });
    expect((await read(at.id, { js: OWN })).kind).toBe('read');
    expect(prices(at.id).at(-1)).toBe(10_000);
    expect(logs.filter((l) => l.event === 'product_number_set').map((l) => l.act)).toEqual([
      'taken',
      'taken_back',
    ]);
  });

  it('works before any read too, and after the shop changed the other product’s title', async () => {
    const at = await refused();
    await pressed(at, '900', '700');
    await pressed(at, '700', '900');
    expect(listingRow(tmp.db, at.id)?.otherProduct).toBeNull();
    expect((await read(at.id)).kind).toBe('failed');
    await pressed(at, '900', '700');
    await read(at.id);
    await read(at.id, { js: js(700, 'Gadget Pro', 6_500) });
    await pressed(at, '700', '900');
    for (const answer of [OTHER, js(700, 'Gadget Pro', 6_500), js(710, 'Gadget Pro', 6_500)])
      expect((await read(at.id, { js: answer })).kind).toBe('failed');
  });

  it('gives the variants seen back, since one of the other product’s would accept it', async () => {
    const at = await refused(
      js(700, 'Gadget', 6_000, 'widget', ['S', 'M']),
      js(900, 'Widget', 10_000, 'widget', ['S', 'M']),
    );
    const was = listingRow(tmp.db, at.id)?.variantsSeen;
    expect(JSON.stringify(was)).toContain('901');
    await pressed(at, '900', '700');
    // The variant this watch follows is the first product's: none of the other's is taken for it, so
    // no price is read, and the switch does not offer those. The page's words say what helps then
    // (apps/web listing-view.ts `versionAdvice`): a link that names one of them.
    expect((await read(at.id)).kind).toBe('failed');
    expect(prices(at.id)).toEqual(FIRST);
    const { variant, lastError } = await viewOf(at.watchId, at.id);
    expect(variant?.choices.map((c) => c.key)).toEqual(['id:902']);
    expect(lastError).toBe('variant_not_found');
    // As a read that saw them would store them: they go with the word.
    const selector = { variantId: '701' };
    const seen = [{ key: 'id:701', label: 'S', selector }];
    const variantsSeen = { observedAt: clock.iso(), chosen: null, seen };
    tmp.db.orm.update(schema.listing).set({ variantsSeen }).run();
    await pressed(at, '700', '900');
    expect(listingRow(tmp.db, at.id)?.variantsSeen).toEqual(was);
    expect((await read(at.id)).kind).toBe('failed');
    expect((await productOf(at))?.refused).toBe('700');
  });

  it('gives back what a store search or a page wrote meanwhile: title, SKU, ids, options, condition', async () => {
    const at = await refused();
    const was = listingRow(tmp.db, at.id) as NonNullable<ReturnType<typeof listingRow>>;
    await pressed(at, '900', '700');
    // As watches/service.ts `linkCandidate` and sweep/check.ts write them.
    const its = {
      ...{ title: 'Gadget', sku: 'S-700', externalId: '701', variant: { Size: 'S' } },
      ...{ condition: 'refurbished' as const, identifiers: { brand: 'G', mpn: null, gtin: null } },
    };
    tmp.db.orm.update(schema.listing).set(its).run();
    await pressed(at, '700', '900');
    const { title, sku, externalId, variant, condition, identifiers } = was;
    expect(listingRow(tmp.db, at.id)).toMatchObject({
      ...{ title, sku, externalId, variant, condition, identifiers },
    });
    expect((await read(at.id)).kind).toBe('failed');
    expect((await read(at.id, { js: OWN })).kind).toBe('read');
  });

  it('holds when it is done twice: the first round’s titles stay out', async () => {
    const at = await refused();
    for (let i = 0; i < 2; i++) {
      await pressed(at, '900', '700');
      expect((await read(at.id, { js: i === 0 ? OTHER : js(700, 'Second', 5_000) })).kind).toBe(
        'read',
      );
      await pressed(at, '700', '900');
      expect((await read(at.id)).kind).toBe('failed');
    }
    expect((await read(at.id, { js: OTHER })).kind).toBe('failed');
    expect((await read(at.id, { js: OWN })).kind).toBe('read');
  });

  it('is offered no more once the first product answers again by itself', async () => {
    const at = await refused();
    await pressed(at, '900', '700');
    await read(at.id);
    // Its first title is still one the listing has had, so it is the listing's.
    expect((await read(at.id, { js: OWN })).kind).toBe('read');
    const ended = clock.iso();
    expect(await productOf(at)).toEqual({ now: '900', refused: null, taken: null, ended });
    expect((await press(at, '700', '900')).json.changed).toBe(false);
  });
});

describe('one way back, to what the listing was before the first word that holds', () => {
  it('leads there from a second word on top of the first, past the product of the first', async () => {
    const at = await refused();
    const was = listingRow(tmp.db, at.id);
    clock.advance(HOUR);
    const first = (await pressed(at, '900', '700')).product?.taken;
    await read(at.id);
    await read(at.id, { js: THIRD });
    // The button for the third product is the word for that one, never the way back.
    expect((await pressed(at, '700', '500')).product).toEqual({
      ...{ now: '500', refused: null, taken: { at: first?.at, before: '900' }, ended: null },
    });
    await read(at.id);
    expect((await press(at, '500', '700')).json.changed).toBe(false);
    expect((await pressed(at, '500', '900')).product).toEqual({
      ...{ now: '900', refused: null, taken: null, ended: null },
    });
    const { title, sku, variantsSeen } = was ?? {};
    expect(listingRow(tmp.db, at.id)).toMatchObject({ title, sku, variantsSeen });
    for (const js of [OTHER, THIRD]) expect((await read(at.id, { js })).kind).toBe('failed');
    expect((await read(at.id, { js: OWN })).kind).toBe('read');
    expect(prices(at.id)).toEqual([...FIRST, 6_000, 2_000, 10_000]);
  });

  it('counts a read that was stored and, the app having stopped, never judged', async () => {
    const at = await refused();
    await pressed(at, '900', '700');
    await stopped(at.id);
    expect(prices(at.id)).toEqual([...FIRST, 6_000]);
    clock.advance(HOUR);
    await pressed(at, '700', '900');
    for (let i = 0; i < 3; i++) expect((await read(at.id)).kind).toBe('failed');
    expect(await productOf(at)).toEqual({ now: '900', refused: '700', taken: null, ended: null });
    expect(eventsOf(tmp.db)).toEqual([]);
  });

  it.each([31, 45])('goes on reading after such a stop when the word stood %i days', async (n) => {
    const at = await refused();
    await pressed(at, '900', '700');
    for (let i = 0; i < 4; i++) await read(at.id, {}, (n * DAY) / 4);
    const told = eventsOf(tmp.db);
    await stopped(at.id);
    await pressed(at, '700', '900');
    // The read left unjudged is the other product's: it is never judged as this listing's.
    logs = [];
    expect((await read(at.id)).kind).toBe('failed');
    for (let i = 0; i < 2; i++) expect((await read(at.id, { js: OWN })).kind).toBe('read');
    expect(logs.map((l) => l.event)).not.toContain('resumed_evaluation');
    expect(eventsOf(tmp.db)).toEqual(told);
    // And the first product's own prices alert again: at the third read, as without the stop.
    for (let i = 0; i < 3; i++) await read(at.id, { js: js(900, 'Widget', 5_000) });
    expect(eventsOf(tmp.db)).toHaveLength(told.length + 1);
  });

  it('holds for the time of an ended word also after two more, one on top of the other', async () => {
    const at = await refused();
    await pressed(at, '900', '700');
    await read(at.id);
    await pressed(at, '700', '900');
    await read(at.id, { js: OWN });
    await read(at.id, { js: THIRD });
    await pressed(at, '900', '500');
    await read(at.id);
    await read(at.id, { js: js(300, 'Doohickey', 4_000) });
    await pressed(at, '500', '300');
    await read(at.id);
    await pressed(at, '300', '900');
    for (const js of [OTHER, THIRD]) expect((await read(at.id, { js })).kind).toBe('failed');
    expect(titlesOf(tmp.db, at)).toEqual(['Widget']);
  });

  it('holds for the time of a word that ended by itself, also after a second one', async () => {
    const at = await refused();
    await pressed(at, '900', '700');
    await read(at.id);
    expect((await read(at.id, { js: OWN })).kind).toBe('read');
    const page = { ...pageOf('Gadget', 6_000), at: `${HOST}/products/gadget` };
    expect((await read(at.id, { js: ELSEWHERE, page })).kind).toBe('failed');
    await pressed(at, '900', '700');
    await read(at.id);
    await pressed(at, '700', '900');
    expect((await read(at.id, { js: OTHER, page: NOT_FOUND })).kind).toBe('failed');
    expect((await read(at.id, { js: OWN })).kind).toBe('read');
  });

  it("opens the other product's page while the word holds, and refuses it again after (P2-S31)", async () => {
    const page = { ...pageOf('Gadget', 6_000), at: `${HOST}/products/gadget` };
    const elsewhere = [{ id: '700', url: page.at }];
    const at = listed();
    for (const _ of FIRST) await read(at.id);
    expect((await read(at.id, { js: ELSEWHERE, page })).kind).toBe('failed');
    await pressed(at, '900', '700');
    expect((await read(at.id, { js: NOT_FOUND })).kind).toBe('read');
    // The endpoint says again what it said; the page is no other product's only by the word.
    expect((await read(at.id, { js: ELSEWHERE })).kind).toBe('read');
    expect(listingRow(tmp.db, at.id)?.otherProduct).toMatchObject({ elsewhere });
    await pressed(at, '700', '900');
    expect((await read(at.id, { js: NOT_FOUND })).kind).toBe('failed');
    expect((await productOf(at))?.refused).toBe('700');
    // The button on a refusal of the page alone, and the word ended by the first product itself.
    await pressed(at, '900', '700');
    expect((await read(at.id)).kind).toBe('read');
    expect((await read(at.id, { js: OWN })).kind).toBe('read');
    expect((await productOf(at))?.now).toBe('900');
    expect((await read(at.id, { js: NOT_FOUND })).kind).toBe('failed');
  });

  it("keeps no page for a third product while it holds: the listing's SKU is the first one's (P2-S31)", async () => {
    const third = js(500, 'Gizmo', 2_000, 'gizmo');
    const page = { ...pageOf('Gizmo', 2_000), at: `${HOST}/products/gizmo` };
    const pages = (at: { id: number }) => listingRow(tmp.db, at.id)?.otherProduct?.elsewhere;
    const at = await refused();
    await pressed(at, '900', '700');
    expect(await read(at.id, { js: third, page })).toMatchObject({ cause: 'other_id_elsewhere' });
    expect(pages(at)).toBeUndefined();
    // Once the word is taken back, the listing's SKU speaks for it again.
    await pressed(at, '700', '900');
    await read(at.id);
    expect(pages(at)).toMatchObject([{ id: '500', url: page.at }]);
  });

  it('keeps the time of an earlier round when the next is taken back before any read', async () => {
    const at = await refused();
    await pressed(at, '900', '700');
    await read(at.id);
    await pressed(at, '700', '900');
    await read(at.id);
    await pressed(at, '900', '700');
    await pressed(at, '700', '900');
    expect((await read(at.id)).kind).toBe('failed');
    expect(titlesOf(tmp.db, at)).toEqual(['Widget']);
  });
});

describe('a word that holds', () => {
  it('goes on when the shop makes that product again: only the first product ends it', async () => {
    const at = await refused();
    const given = (await pressed(at, '900', '700')).product?.taken;
    await read(at.id);
    // The same title under a new number, by which the rule accepts it.
    for (let i = 0; i < 2; i++)
      expect((await read(at.id, { js: js(710, 'Gadget', 6_000) })).kind).toBe('read');
    expect(await productOf(at)).toEqual({ now: '710', refused: null, taken: given, ended: null });
    await pressed(at, '710', '900');
    for (const js of [OTHER, THIRD]) expect((await read(at.id, { js })).kind).toBe('failed');
  });

  it('goes on when the first product answers from another address: only at this one is it back', async () => {
    const at = await refused();
    const given = (await pressed(at, '900', '700')).product?.taken;
    await read(at.id);
    // Accepted by the variant number that the listing knows.
    expect((await read(at.id, { js: js(900, 'Widget', 10_000, 'widget-2') })).kind).toBe('read');
    expect(await productOf(at)).toEqual({ now: '700', refused: null, taken: given, ended: null });
    expect((await read(at.id, { js: OTHER })).kind).toBe('read');
  });
});

/** The two ways a word for 700 ends; the first product answers at the read after either. */
const ENDS = {
  'taken back': async (at: { watchId: number; id: number }) => {
    await pressed(at, '700', '900');
  },
  'ended by itself': async () => {},
};

describe.each(Object.entries(ENDS))(
  'what was read while the word held, once it is %s',
  (how, end) => {
    /** 700 taken for the listing's product, read `times` with `next`, and the word ended. */
    async function after(next: Partial<typeof answers>, times = 1) {
      const at = await refused();
      await pressed(at, '900', '700');
      for (let i = 0; i < times; i++) expect((await read(at.id, next)).kind).toBe('read');
      await end(at);
      return at;
    }

    it('does not come back as the listing’s: the other product is refused, the first is the listing', async () => {
      const at = await after({});
      // As a store search and a page with several versions write them meanwhile.
      if ((await productOf(at))?.taken !== null) {
        const selector = { variantId: '701' };
        const seen = [{ key: 'id:701', label: 'S', selector }];
        const variantsSeen = { observedAt: clock.iso(), chosen: null, seen };
        const its = { title: 'Gadget', sku: 'S-700', externalId: '701', variantsSeen };
        tmp.db.orm.update(schema.listing).set(its).run();
      }
      expect((await read(at.id, { js: OWN })).kind).toBe('read');
      const ended = how === 'ended by itself' ? clock.iso() : null;
      expect(await productOf(at)).toEqual({ now: '900', refused: null, taken: null, ended });
      expect(listingRow(tmp.db, at.id)).toMatchObject({
        title: 'Widget',
        platformProductId: '900',
      });
      expect((await read(at.id, { js: OTHER })).kind).toBe('failed');
      expect((await productOf(at))?.refused).toBe('700');
      expect(prices(at.id)).toEqual([...FIRST, 6_000, 10_000]);
    });

    it('leaves the first product’s next read to fill in what the listing had not', async () => {
      const at = await refused();
      tmp.db.orm.update(schema.listing).set({ sku: null }).run();
      await pressed(at, '900', '700');
      await read(at.id);
      expect(listingRow(tmp.db, at.id)?.sku).toBe('S-700');
      await end(at);
      await read(at.id, { js: OWN });
      expect(listingRow(tmp.db, at.id)?.sku).toBe('S-900');
    });

    it('leaves none of the other product’s brand, MPN or GTIN on the listing', async () => {
      const at = await refused();
      const was = { brand: 'Acme', mpn: 'W-1', gtin: null };
      tmp.db.orm.update(schema.listing).set({ identifiers: was }).run();
      await pressed(at, '900', '700');
      await read(at.id);
      // As a page that states them would leave them.
      const its = { brand: 'Gadgets', mpn: 'G-7', gtin: '00012345600012' };
      tmp.db.orm.update(schema.listing).set({ identifiers: its }).run();
      await end(at);
      expect((await read(at.id, { js: OWN })).kind).toBe('read');
      expect(listingRow(tmp.db, at.id)?.identifiers).toEqual(was);
    });

    it('gives no alert of a price that only the other product’s make look low', async () => {
      const at = await after({ js: js(700, 'Gadget', 20_000) }, 8);
      expect(dropped()).toBe(0);
      for (let i = 0; i < 2; i++) await read(at.id, { js: OWN });
      expect(dropped()).toBe(0);
    });

    it('hides no alert of a price that only the other product’s make look usual', async () => {
      const at = await refused();
      const rules = { targetPrice: null, dropBasisPoints: 1_000, restock: false };
      tmp.db.orm.update(schema.watch).set({ rules }).run();
      await pressed(at, '900', '700');
      for (let i = 0; i < 8; i++) await read(at.id, { js: js(700, 'Gadget', 9_100) });
      expect(dropped()).toBe(0);
      await end(at);
      // A drop is told at its second read.
      for (let i = 0; i < 2; i++) await read(at.id, { js: js(900, 'Widget', 8_900) });
      expect(dropped()).toBe(1);
    });

    it('gives no alert that the first product is back in stock when only the other was sold out', async () => {
      const at = await refused();
      tmp.db.orm.update(schema.watch).set({ restockEnabledAt: clock.iso() }).run();
      await pressed(at, '900', '700');
      await read(at.id, { js: soldOut(OTHER) });
      await end(at);
      for (let i = 0; i < 2; i++) await read(at.id, { js: OWN });
      expect(eventsOf(tmp.db).filter((e) => e.kind === 'restock')).toEqual([]);
    });

    it('holds no alert for a condition only the other product’s page stated, or its title', async () => {
      for (const page of [
        pageOf('Gadget', 6_000, 'RefurbishedCondition'),
        pageOf('Gadget (Refurbished)', 6_000),
      ]) {
        const at = await refused();
        tmp.db.orm.update(schema.watchListing).set({ addedBy: 'discovery' }).run();
        tmp.db.orm.update(schema.watch).set({ kind: 'query', input: 'Widget' }).run();
        await pressed(at, '900', '700');
        expect((await read(at.id, { js: NOT_FOUND, page })).kind).toBe('read');
        await end(at);
        await read(at.id, { js: OWN, page: NOT_FOUND });
        const { condition, alerts } = await viewOf(at.watchId, at.id);
        expect(condition).toBe('new');
        expect(alerts).not.toMatchObject({ reason: 'condition' });
        // Nor do the chat and a search that reads it say so. A listing that nobody gave a word for
        // keeps what its own read of the same moment stated.
        const plain = insertListing(tmp.db, clock, { storeId: 1, url: `${HOST}/products/plain` });
        const { id: _, ...row } = observationsOf(tmp.db, at.id)[FIRST.length] as { id: number };
        const stated = { statedCondition: 'refurbished', statedTitleId: null };
        const its = { ...row, listingId: plain, ...stated };
        const o = schema.priceObservation;
        tmp.db.orm
          .insert(o)
          .values(its as typeof o.$inferInsert)
          .run();
        const said = storedReads(tmp.db).lastStated([plain, at.id]);
        expect(said.get(plain)?.condition).toBe('refurbished');
        expect(said.get(at.id)?.condition).toBe('new');
        const saved = saveRead(tmp.db, URL_OWN, readOf({ condition: 'unknown' }), clock.iso());
        expect(saved).toMatchObject({ kind: 'saved', saved: { condition: 'new' } });
        again();
      }
    });
  },
);

describe('that a word ended by itself (P2-S26)', () => {
  const endedOf = async (at: { watchId: number; id: number }) => (await productOf(at))?.ended;
  /** 700 taken and read, and ended by the first product's answer; with the time of that read. */
  async function over(answer: Answer = OTHER) {
    const at = await refused(answer);
    await pressed(at, '900', '700');
    await read(at.id);
    expect(await endedOf(at)).toBeNull();
    expect((await read(at.id, { js: OWN })).kind).toBe('read');
    return { ...at, ended: clock.iso() };
  }

  it('is told with its time, on every watch, whatever answers next; nothing is stored for it', async () => {
    const at = await over();
    const second = insertWatch(tmp.db, clock);
    follow(tmp.db, second, at.id);
    expect((await viewOf(second, at.id)).product?.ended).toBe(at.ended);
    // The record holds what a build before this one reads, and loses nothing by.
    const record = listingRow(tmp.db, at.id)?.otherProduct;
    expect(record).toEqual({ apart: { from: expect.any(String), to: expect.any(String) } });
    for (const next of [OTHER, THIRD, NOT_FOUND, OWN]) {
      await read(at.id, { js: next });
      expect(await endedOf(at)).toBe(at.ended);
    }
    await read(at.id, { js: WALL, page: WALL });
    expect(checkRow(tmp.db, at.id)?.lastError).toBe('wall');
    expect(await endedOf(at)).toBe(at.ended);
    // Confirmed gone, and asked for again by the person.
    tmp.db.orm.update(schema.listing).set({ goneAt: clock.iso() }).run();
    expect(await endedOf(at)).toBe(at.ended);
    service.unblockListing(1, at.watchId, at.id);
    expect(await endedOf(at)).toBe(at.ended);
  });

  it('is told for 30 days, and after them only while the shop answers with another number', async () => {
    const at = await over();
    await read(at.id, {}, 30 * DAY - 1);
    expect(await endedOf(at)).toBe(at.ended);
    clock.advance(1);
    expect(await endedOf(at)).toBeNull();
    await read(at.id, { js: OTHER });
    expect(await productOf(at)).toMatchObject({ refused: '700', ended: at.ended });
    await read(at.id, { js: OWN });
    expect(await endedOf(at)).toBeNull();
  });

  it('is told no more once the person says it again, and then of the last end alone', async () => {
    const at = await over();
    await read(at.id, { js: OTHER });
    await pressed(at, '900', '700');
    expect(await endedOf(at)).toBeNull();
    await read(at.id);
    await pressed(at, '700', '900');
    expect(await endedOf(at)).toBeNull();
    await read(at.id);
    await pressed(at, '900', '700');
    await read(at.id);
    expect(await endedOf(at)).toBeNull();
    await read(at.id, { js: OWN });
    expect(await endedOf(at)).toBe(clock.iso());
  });

  it('is told again where the new word is taken back before any read: all is as it was', async () => {
    const at = await over();
    await read(at.id, { js: OTHER });
    await pressed(at, '900', '700');
    await pressed(at, '700', '900');
    expect(await endedOf(at)).toBe(at.ended);
  });

  it('is told of two words, one on top of the other, as of one', async () => {
    const at = await refused();
    await pressed(at, '900', '700');
    await read(at.id);
    await read(at.id, { js: THIRD });
    await pressed(at, '700', '500');
    await read(at.id);
    await read(at.id, { js: OWN });
    expect(await endedOf(at)).toBe(clock.iso());
  });

  it.each([
    ['good', OTHER],
    ['refused', THIRD],
  ])('is right when the clock is set back, after a %s read', async (_, last) => {
    // Ended by itself: told, at the time the read is stored with.
    let at = await refused();
    await pressed(at, '900', '700');
    await read(at.id);
    await read(at.id, { js: last });
    await read(at.id, { js: OWN }, -3 * HOUR);
    expect(await endedOf(at)).toBe(checkRow(tmp.db, at.id)?.lastReadAt);
    // Taken back: never told, though the next read comes as soon after it as one can.
    again();
    at = await refused();
    await pressed(at, '900', '700');
    await read(at.id);
    await read(at.id, { js: last });
    await pressed(at, '700', '900');
    expect((await read(at.id, { js: OWN }, -3 * HOUR)).kind).toBe('read');
    expect(await endedOf(at)).toBeNull();
    expect(prices(at.id).at(-1)).toBe(10_000);
  });

  it('is kept from a take-back by one millisecond on the last read’s time, and no more', async () => {
    const at = await refused();
    await pressed(at, '900', '700');
    await read(at.id);
    const last = Date.parse(checkRow(tmp.db, at.id)?.lastReadAt ?? '');
    await pressed(at, '700', '900');
    expect(checkRow(tmp.db, at.id)?.lastReadAt).toBe(new Date(last + 1).toISOString());
  });

  it('is not told where the clock is behind at the press and the first read after it ends the word', async () => {
    // Nothing was read under the word, so no time is left out for it: known, and left (S§5.8).
    const first = await refused();
    clock.advance(-3 * HOUR);
    await pressed(first, '900', '700');
    await read(first.id, { js: OWN }, MIN);
    expect(await productOf(first)).toMatchObject({ now: '900', taken: null, ended: null });
    // After an end before it, that one is still told.
    again();
    const at = await over();
    await read(at.id, { js: OTHER });
    clock.advance(-3 * HOUR);
    await pressed(at, '900', '700');
    expect(await endedOf(at)).toBeNull();
    await read(at.id, { js: OWN }, MIN);
    expect(await productOf(at)).toMatchObject({ now: '900', taken: null, ended: at.ended });
  });

  it('comes only with the number the listing had at the press, read at this link', async () => {
    // The shop had made the first product again before: the listing's number was then 910.
    const at = await refused();
    const AGAIN = js(910, 'Widget', 10_000);
    await read(at.id, { js: AGAIN });
    await read(at.id, { js: OTHER });
    await pressed(at, '910', '700');
    await read(at.id);
    const noPrice = { body: AGAIN.body.replaceAll('"price":10000', '"price":null') };
    for (const next of [OWN, js(910, 'Widget', 10_000, 'widget-2'), noPrice]) {
      await read(at.id, { js: next });
      expect((await productOf(at))?.taken?.before).toBe('910');
      expect(await endedOf(at)).toBeNull();
    }
    expect((await read(at.id, { js: soldOut(AGAIN) })).kind).toBe('read');
    expect(await productOf(at)).toEqual({
      ...{ now: '910', refused: null, taken: null, ended: clock.iso() },
    });
  });

  it('is not told by a search’s or another listing’s read of that moment, nor where the word was never read under', async () => {
    let at = await refused();
    await pressed(at, '900', '700');
    await read(at.id);
    await pressed(at, '700', '900');
    const last = observationsOf(tmp.db, at.id).at(-1) as { id: number; observedAt: string };
    const { id: _, ...row } = last;
    const observedAt = new Date(Date.parse(row.observedAt) + 1).toISOString();
    const o = schema.priceObservation;
    const plain = insertListing(tmp.db, clock, { storeId: 1, url: `${HOST}/products/plain` });
    for (const its of [{ origin: 'search' }, { listingId: plain, statedTitleId: null }])
      tmp.db.orm
        .insert(o)
        .values({ ...row, observedAt, ...its } as unknown as typeof o.$inferInsert)
        .run();
    expect(await endedOf(at)).toBeNull();
    again();
    at = await refused();
    await pressed(at, '900', '700');
    await pressed(at, '700', '900');
    await read(at.id, { js: OWN });
    expect(await endedOf(at)).toBeNull();
  });
});

describe('the page after the word is taken back', () => {
  it('has no reference made of the other product’s prices, on any watch that follows the listing', async () => {
    const at = await refused();
    const second = insertWatch(tmp.db, clock);
    follow(tmp.db, second, at.id);
    await pressed(at, '900', '700');
    for (let i = 0; i < 8; i++) await read(at.id, { js: js(700, 'Gadget', 20_000) });
    const references = () =>
      tmp.db.orm
        .select()
        .from(schema.watch)
        .all()
        .map((w) => w.referencePrice);
    expect(references()).toEqual([20_000, 20_000]);
    await pressed(at, '700', '900');
    expect(references()).toEqual([10_000, 10_000]);
  });

  it('shows the listing’s own last price, as an old one, and the other’s in the history alone', async () => {
    const at = await refused();
    await read(at.id, { js: OWN });
    const own = clock.iso();
    await read(at.id, { js: OTHER });
    await pressed(at, '900', '700');
    await read(at.id);
    await read(at.id, { js: soldOut(OTHER) });
    const get = async <T>(path: string) =>
      (await (await app.request(`/listings/${at.id}${path}`)).json()) as T;
    const verdictNow = async () => (await get<{ verdict: object | null }>('')).verdict;
    // While the word holds the other product's price is the listing's.
    expect(await viewOf(at.watchId, at.id)).toMatchObject({
      ...{ price: { sticker: { amountMinor: 6_000 } }, freshness: 'current', availability: 'out' },
    });
    expect(JSON.stringify(await verdictNow())).toContain('6000');

    await pressed(at, '700', '900');
    const old = {
      ...{ price: { sticker: { amountMinor: 10_000 }, observedAt: own }, freshness: 'stale' },
      ...{ availability: 'in', availabilityAt: own },
    };
    expect(await viewOf(at.watchId, at.id)).toMatchObject(old);
    expect(listingState(tmp.db, at.id)).toMatchObject({
      shown: { freshness: 'stale' },
      state: { lastKnownAvailability: 'in', lastPrice: { price: { amountMinor: 10_000 } } },
    });
    const verdict = await verdictNow();
    expect(verdict).not.toBeNull();
    expect(JSON.stringify(verdict)).not.toContain('6000');
    await read(at.id);
    expect(await viewOf(at.watchId, at.id)).toMatchObject(old);

    const { points } = await get<ListingHistory>('/history');
    expect(points.map((p) => p.sticker)).toEqual(prices(at.id));
    expect(prices(at.id)).toEqual([...FIRST, 10_000, 6_000, 6_000]);
  });

  it('says of the alerts what the listing’s own prices say, not the currency of the other’s', async () => {
    const at = await refused();
    await pressed(at, '900', '700');
    const page = pageOf('Gadget', 6_000, 'NewCondition', 'USD');
    expect((await read(at.id, { js: NOT_FOUND, page })).kind).toBe('read');
    const alerts = async () => (await viewOf(at.watchId, at.id)).alerts;
    expect(await alerts()).toMatchObject({ can: false });
    await pressed(at, '700', '900');
    expect(await alerts()).toEqual({ can: true });
  });

  it('is judged by queries that all leave that time out, and none leaves out more', async () => {
    const at = await refused();
    const id = at.id;
    await pressed(at, '900', '700');
    const page = pageOf('Gadget', 6_000, 'RefurbishedCondition');
    await read(id, { js: NOT_FOUND, page });
    await read(id, { js: soldOut(OTHER), page: NOT_FOUND });
    const all = () => ({
      history: historyOf(tmp.db, id, { sinceIso: '0', upTo: null, limit: 99 }).map((o) => o.id),
      price: latestPricedIn(tmp.db, id, 'CAD')?.effective,
      condition: newestStatedCondition(tmp.db, id, null),
      title: newestStatedTitle(tmp.db, id, null),
    });
    expect(all()).toEqual({
      ...{ history: [1, 2, 3, 4, 5, 6], price: 6_000 },
      ...{ condition: 'refurbished', title: 'Gadget' },
    });
    await pressed(at, '700', '900');
    const own = {
      ...{ price: 10_000, title: 'Widget' },
      condition: expect.not.stringMatching('refurbished') as unknown,
    };
    // At once, and after the next read of its own.
    expect(all()).toEqual({ ...own, history: [1, 2, 3, 4] });
    await read(id, { js: OWN });
    expect(all()).toEqual({ ...own, history: [1, 2, 3, 4, 7] });
    const last = observationById(tmp.db, 7) as NonNullable<ReturnType<typeof observationById>>;
    expect(stockTransitionBefore(tmp.db, id, last)).toEqual([]);
    // A sold-out read of its own after that time counts.
    await read(id, { js: soldOut(OWN) });
    await read(id, { js: OWN });
    const newest = observationById(tmp.db, 9) as typeof last;
    expect(stockTransitionBefore(tmp.db, id, newest).map((o) => o.id)).toEqual([8]);
  });

  it('keeps the listing followed where a search finds the other product there again', async () => {
    const at = await refused();
    await pressed(at, '900', '700');
    await read(at.id);
    await pressed(at, '700', '900');
    const queued = { lookupState: 'queued' as const, lookupDueAt: clock.iso(), lookupAttempts: 0 };
    tmp.db.orm
      .update(schema.watch)
      .set({ kind: 'query', input: 'Widget', ...queued })
      .run();
    tmp.db.orm.update(schema.watchListing).set({ addedBy: 'discovery' }).run();
    const found = {
      ...{ url: URL_OWN, storeHost: 'shop.example.ca', marketPrefix: '', title: 'Gadget' },
      ...{ gtin: null, mpn: null, sku: 'S-700', brand: null, variant: {} },
    };
    const searching = createWatchService({
      ...{ db: tmp.db, now: clock.now, market: () => CA, log: () => {} },
      discover: async () => [found],
    });
    await searching.runLookup(at.watchId);
    expect(tmp.db.orm.select().from(schema.watchListing).all()).toMatchObject([
      { listingId: at.id, role: 'tracked' },
    ]);
  });
});

describe('an alert of the first product that still waits to be sent (S§5.11, P2-S24)', () => {
  /** The alert is recorded for a read at 100.00; then 700 is taken and read at 60.00. */
  async function waiting() {
    const at = await refused();
    const secrets = testSecrets();
    createChannelService({ db: tmp.db, secrets, now: clock.now }).create(1, {
      ...{ type: 'webhook', name: 'W', config: { url: 'https://hook.example/' } },
    });
    await read(at.id, { js: OWN }, 5 * MIN);
    const observationId = observationsOf(tmp.db, at.id).at(-1)?.id as number;
    const { watchId, id: listingId } = at;
    const key = alertEventKey({ kind: 'price_drop', watchId, observationId });
    const event = { kind: 'price_drop' as const, key, watchId, listingId, observationId };
    recordEvent(tmp.db, { profileId: 1, now: clock.now, event });
    expect((await read(at.id, { js: OTHER }, 5 * MIN)).kind).toBe('failed');
    await pressed(at, '900', '700');
    expect((await read(at.id, {}, 5 * MIN)).kind).toBe('read');
    expect(prices(at.id).slice(-2)).toEqual([10_000, 6_000]);
    /** What the webhook is sent now. */
    const sent = async () => {
      const bodies: { text: string; alert: { laterRead?: unknown } }[] = [];
      const hook = (async (_url: unknown, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response('{}');
      }) as typeof fetch;
      await runOutboxPass({ db: tmp.db, secrets, now: clock.now, fetch: hook });
      expect(bodies).toHaveLength(1);
      return bodies[0] as (typeof bodies)[number];
    };
    return { at, sent };
  }
  const was = /\. This alert was for CA\$100\.00, read at /;

  it('leads with the other product’s price while the word holds: it is the listing’s', async () => {
    const { sent } = await waiting();
    const { text, alert } = await sent();
    expect(text).toMatch(/^CA\$60\.00 at shop\.example\.ca when read at /);
    expect(text).toMatch(was);
    expect(alert.laterRead).toMatchObject({ price: { amountMinor: 6_000 }, availability: 'in' });
  });

  it('says nothing of that price once the word is taken back', async () => {
    const { at, sent } = await waiting();
    await pressed(at, '700', '900');
    const { text, alert } = await sent();
    expect(text).toMatch(/^Now CA\$100\.00 at shop\.example\.ca\n/);
    expect(text).not.toContain('60.00');
    expect(alert).not.toHaveProperty('laterRead');
  });

  it.each(Object.entries(ENDS))(
    'leads with the first product’s own next price once the word is %s',
    async (_, end) => {
      const { at, sent } = await waiting();
      await end(at);
      expect((await read(at.id, { js: js(900, 'Widget', 9_900) }, 5 * MIN)).kind).toBe('read');
      const { text } = await sent();
      expect(text).toMatch(/^CA\$99\.00 at shop\.example\.ca when read at /);
      expect(text).toMatch(was);
      expect(text).not.toContain('60.00');
    },
  );
});

describe('a read under way at the press', () => {
  const act = (at: { watchId: number; id: number }, from: string, to: string) => () => {
    expect(service.setProductNumber(1, at.watchId, at.id, { from, to }).changed).toBe(true);
  };

  it('is dropped when the number is taken: it was judged by the number before', async () => {
    const at = await refused();
    const events = eventsOf(tmp.db).length;
    during = act(at, '900', '700');
    const outcome = await read(at.id);
    expect(outcome.kind).toBe('aborted');
    // The person's word stands as it was given, and the listing is due at once.
    expect(await productOf(at)).toEqual({
      now: '700',
      refused: null,
      taken: { at: clock.iso(), before: '900' },
      ended: null,
    });
    expect(dueNow(at.id)).toBe(true);
    expect(checkRow(tmp.db, at.id)?.lastError).toBeNull();
    expect(listingRow(tmp.db, at.id)?.consecutiveErrors).toBe(0);
    expect(eventsOf(tmp.db)).toHaveLength(events);
    expect((await read(at.id)).kind).toBe('read');
    expect(prices(at.id)).toEqual([...FIRST, 6_000]);
  });

  it('is dropped when the number is taken back: its price is not the listing’s', async () => {
    const at = await refused();
    await pressed(at, '900', '700');
    await read(at.id);
    const events = eventsOf(tmp.db).length;
    during = act(at, '700', '900');
    const outcome = await read(at.id, { js: js(700, 'Gadget', 3_000) }, DAY);
    expect(outcome.kind).toBe('aborted');
    expect(prices(at.id)).toEqual([...FIRST, 6_000]);
    expect(eventsOf(tmp.db)).toHaveLength(events);
    expect(listingRow(tmp.db, at.id)).toMatchObject({ title: 'Widget', platformProductId: '900' });
    expect(dueNow(at.id)).toBe(true);
    expect((await read(at.id)).kind).toBe('failed');
    expect((await read(at.id, { js: OWN })).kind).toBe('read');
  });
});
