// Which version of its page speaks for a link watch (S§5.8 "Goods that are not new", migration 0021)
// where the shop's address answers with another product (migrations 0018 and 0019 of main). Through
// the routes, the real sweep and the real Shopify reader over a scripted shop. No network.
import { schema } from '@agentic-dasher/db';
import type { Fetcher, FetcherResult } from '@agentic-dasher/fetch';
import type { WatchDetail, WatchListingView } from '@agentic-dasher/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkListing } from '../../src/sweep/index.ts';
import { type Candidate, createWatchRoutes, createWatchService } from '../../src/watches/index.ts';
import { CA, Clock, depsOf, listingRow, MIN, readOf, Script, TempDb } from '../sweep/harness.ts';

const HOUR = 60 * MIN;
const HOST = 'https://shop.example.ca';
const PAGE = `${HOST}/products/widget`;
const USED = 'Widget Refurbished';
const TARGET = { targetPrice: { amountMinor: 12_000, currency: 'CAD' } };

interface Answer {
  readonly status?: number;
  readonly body?: string;
  readonly at?: string;
}
const product = (id: number, title: string, labels = ['Default Title'], handle = 'widget') => ({
  body: JSON.stringify({
    ...{ id, title, handle, options: [labels.length === 1 ? 'Title' : 'Condition'] },
    variants: labels.map((label, i) => ({
      ...{ id: id + 1 + i, title: label, option1: label, price: 20_000 },
      ...{ sku: `S-${id + i}`, available: true },
    })),
  }),
  ...(handle === 'widget' ? {} : { at: `${HOST}/products/${handle}.js` }),
});
const NOT_FOUND: Answer = { status: 404, body: '' };
const HERE = product(700, 'Gadget');
const ELSEWHERE = product(700, 'Gadget', ['Default Title'], 'gadget');
/** The page itself sends its visitor on to the other product's. */
const SENT_ON: Answer = {
  body: '<!doctype html><title>Gadget</title><h1>Gadget</h1>',
  at: `${HOST}/products/gadget`,
};

let tmp: TempDb;
let clock: Clock;
let found: Candidate[];
let answers: { js: Answer; page: Answer };
let service: ReturnType<typeof createWatchService>;
let app: ReturnType<typeof createWatchRoutes>;

const shop: Fetcher = {
  get: async (request): Promise<FetcherResult> => {
    const api = request.rung === 'api';
    const known = !api || new URL(request.url).pathname.endsWith('.js');
    const answer = !known ? NOT_FOUND : api ? answers.js : answers.page;
    const status = answer.status ?? 200;
    const contentType = api ? 'application/json' : 'text/html; charset=utf-8';
    const text = answer.body ?? '';
    return {
      outcome: { kind: status === 404 ? 'not_found' : 'ok', rung: request.rung },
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

beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
  found = [];
  answers = { js: NOT_FOUND, page: NOT_FOUND };
  service = createWatchService({
    ...{ db: tmp.db, now: clock.now, market: () => CA, discover: async () => found },
  });
  app = createWatchRoutes({
    ...{ db: tmp.db, watches: service, refresh: () => ({ runId: 1, joined: false }) },
    ...{ now: clock.now, marketCountry: () => 'CA' },
  });
});
afterEach(() => tmp.dispose());

async function post<T>(path: string, body: object = {}): Promise<T> {
  const headers = { 'content-type': 'application/json' };
  const res = await app.request(path, { method: 'POST', headers, body: JSON.stringify(body) });
  expect(res.status, path).toBeLessThan(300);
  return (await res.json()) as T;
}
const listings = async (watch: number) =>
  ((await (await app.request(`/watches/${watch}`)).json()) as WatchDetail).listings;

/** A read of the shop's page by the real reader. */
async function read(id: number, js: Answer, page: Answer = NOT_FOUND) {
  answers = { js, page };
  clock.advance(12 * HOUR);
  const { readListing: _, endpointReaders: __, ...real } = depsOf(tmp, clock, new Script().read);
  return (await checkListing({ ...real, fetcher: shop }, id, { force: true })).outcome.kind;
}
/** The page answers so for ten days. */
async function answersSo(id: number, js: Answer, page?: Answer) {
  for (let i = 0; i < 20; i++) await read(id, js, page);
}
async function pasted(js: Answer) {
  const { watch } = await post<WatchDetail>('/watches', { input: PAGE, ...TARGET });
  const id = (await listings(watch.id))[0]?.listingId as number;
  expect(await read(id, js)).toBe('read');
  return { watch: watch.id, id };
}
const act = (watch: number, id: number, action: string, body: object = {}) =>
  post(`/watches/${watch}/listings/${id}/${action}`, body);
const isGone = (id: number) => listingRow(tmp.db, id)?.goneAt != null;
const asksOf = (id: number) =>
  tmp.db.orm.select().from(schema.watchListing).where(eq(schema.watchListing.listingId, id)).get()
    ?.asks;

/** A refurbished listing the lookup finds in another shop, and what its next read does. */
async function replacement(watch: number) {
  found = [
    {
      ...{ url: 'https://other.example.ca/products/widget', storeHost: 'other.example.ca' },
      ...{ marketPrefix: '', title: USED, brand: null, mpn: null, gtin: null, sku: null },
      variant: {},
    },
  ];
  const w = schema.watch;
  tmp.db.orm
    .update(w)
    .set({ lookupState: 'queued', lookupDueAt: clock.iso() })
    .where(eq(w.id, watch))
    .run();
  await service.runLookup(watch);
  const all = await listings(watch);
  // Not the page the shop sends the listing's visitors to: that one is only suggested.
  const next = all.find((l) => l.storeHost === 'other.example.ca') as WatchListingView;
  expect(next).toMatchObject({ role: 'tracked', addedBy: 'discovery' });
  return async () => {
    clock.advance(HOUR);
    const seen = readOf({ title: USED, condition: 'refurbished' });
    const deps = depsOf(tmp, clock, async () => ({
      ...{ kind: 'read' as const, read: seen, methods: [], candidates: seen.candidates },
    }));
    const { outcome } = await checkListing(deps, next.listingId, { force: true });
    if (outcome.kind !== 'read') throw new Error('not read');
    const price = outcome.evaluations[0]?.price;
    return price?.silence === 'condition_not_asked' ? 'held' : 'judged';
  };
}

describe('the address answers with another product', () => {
  it.each([
    ['refurbished', USED, 'judged'],
    ['new', 'Widget', 'held'],
  ])('the refused reads say nothing: a page that was %s', async (_case, title, expected) => {
    const { watch, id } = await pasted(product(900, title));
    // The other product's own title says the opposite.
    const other = title === USED ? 'Gadget' : 'Gadget Refurbished';
    await answersSo(id, product(700, other, ['Default Title'], 'gadget'));
    expect(isGone(id)).toBe(true);
    const next = await replacement(watch);
    expect(await next()).toBe(expected);
    await act(watch, id, 'exclude');
    expect(asksOf(id)).toBe(1);
    expect(await next()).toBe(expected);
  });

  // S§5.8 "Known misses": while the page itself does not answer 404, another product never confirms the
  // listing gone, so to stop following it there does not tidy a dead card.
  it.each<[string, Answer, Answer, boolean, string]>([
    ['nothing is there: tidied', NOT_FOUND, NOT_FOUND, true, 'judged'],
    ['the endpoint sent on, the page 404: tidied', ELSEWHERE, NOT_FOUND, true, 'judged'],
    ['its own address: left, and the page gone after that', HERE, NOT_FOUND, false, 'held'],
    ['the page sent on to it: left, and gone after that', ELSEWHERE, SENT_ON, false, 'held'],
  ])('the refurbished card stopped first, %s', async (_case, js, page, dead, expected) => {
    const both = product(900, 'Widget', ['New', 'Refurbished']);
    const { watch, id: n } = await pasted(both);
    const seen = listingRow(tmp.db, n)?.variantsSeen?.seen ?? [];
    const key = seen.find((s) => s.label.includes('Refurbished'))?.key;
    const chosen = await act(watch, n, 'variant', { key });
    const r = (chosen as { listing: WatchListingView }).listing.listingId;
    await act(watch, n, 'track');
    expect(await read(r, both)).toBe('read');
    await answersSo(r, js, page);
    await answersSo(n, js, page);
    expect([isGone(n), isGone(r)]).toEqual([dead, dead]);
    await act(watch, r, 'exclude');
    if (!dead) await answersSo(n, NOT_FOUND);
    expect(isGone(n)).toBe(true);
    const next = await replacement(watch);
    await act(watch, n, 'exclude');
    expect([asksOf(n), asksOf(r)]).toEqual([1, dead ? 1 : null]);
    expect(await next()).toBe(expected);
  });

  it('"This is still my product": its reads speak while the word holds, and no longer', async () => {
    const { watch, id } = await pasted(product(900, 'Widget'));
    const other = product(700, 'Gadget Refurbished');
    expect(await read(id, other)).toBe('failed');
    await act(watch, id, 'product', { from: '900', to: '700' });
    expect(await read(id, other)).toBe('read');
    await answersSo(id, NOT_FOUND);
    expect(isGone(id)).toBe(true);
    const next = await replacement(watch);
    expect(await next()).toBe('judged');
    await act(watch, id, 'exclude');
    expect([asksOf(id), await next()]).toEqual([1, 'judged']);
    // The word can be taken back only on a listing they follow.
    await act(watch, id, 'track');
    await act(watch, id, 'product', { from: '700', to: '900' });
    expect([asksOf(id), await next()]).toEqual([1, 'held']);
    await act(watch, id, 'exclude');
    expect([asksOf(id), await next()]).toEqual([1, 'held']);
  });

  it('the same product under a new number of the shop’s goes on speaking', async () => {
    const { watch, id } = await pasted(product(900, USED));
    expect(await read(id, product(901, USED))).toBe('read');
    await answersSo(id, NOT_FOUND);
    const next = await replacement(watch);
    await act(watch, id, 'exclude');
    expect([asksOf(id), await next()]).toEqual([1, 'judged']);
  });
});
