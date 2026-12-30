// A push that waited, sent after a later read of a listing the lookup found (S§5.11, P2-S24), and what
// the person did with the listing meanwhile. The ordinary routes, lookup, page reader, sweep and
// outbox on a real SQLite file; only the store search and the network are scripted.
import { schema } from '@agentic-dasher/db';
import type { Fetcher } from '@agentic-dasher/fetch';
import type { WatchDetail } from '@agentic-dasher/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createChannelService, runOutboxPass } from '../../src/notify/index.ts';
import { checkListing } from '../../src/sweep/index.ts';
import { createWatchRoutes, createWatchService } from '../../src/watches/index.ts';
import { testSecrets } from '../notify/harness.ts';
import { CA, Clock, depsOf, listingRow, MIN, observationsOf, TempDb } from '../sweep/harness.ts';

const NAME = 'Acme ZX100';
const PAGE = 'https://shop.example.ca/item/acme-zx100';
interface Page {
  readonly price: string;
  readonly condition?: 'NewCondition' | 'RefurbishedCondition';
  /** Null: the page has none anywhere. */
  readonly title?: string | null;
}
const NEW: Page = { price: '85.00', condition: 'NewCondition' };
const REFURBISHED: Page = { price: '50.00', condition: 'RefurbishedCondition' };

function htmlOf({ price, condition, title = NAME }: Page): string {
  const at = 'https://schema.org/';
  const offers = {
    ...{ '@type': 'Offer', url: PAGE, price, priceCurrency: 'CAD', availability: `${at}InStock` },
    ...(condition === undefined ? {} : { itemCondition: `${at}${condition}` }),
  };
  const named = title === null ? {} : { name: title };
  const product = { '@context': at, '@type': 'Product', ...named, offers };
  const head = title === null ? '' : `<title>${title}</title>`;
  return `<!doctype html><html lang="en"><head>${head}<script type="application/ld+json">${JSON.stringify(product)}</script></head><body></body></html>`;
}

let tmp: TempDb;
let clock: Clock;
beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
});
afterEach(() => tmp.dispose());

/** An alert for a new one at CA$85.00 waits; then these reads and presses; then it is sent. */
async function sentAfter(steps: readonly (Page | string)[]) {
  const { db } = tmp;
  const { now } = clock;
  let page = NEW;
  const fetcher: Fetcher = {
    get: async ({ url: finalUrl, rung }) => {
      const text = htmlOf(page);
      const contentType = 'text/html; charset=utf-8';
      const headers = { 'content-type': contentType };
      const body = new TextEncoder().encode(text);
      const response = { status: 200, finalUrl, headers, setCookies: [], contentType, body, text };
      return { outcome: { kind: 'ok', rung }, response, robots: null, closedUntil: null };
    },
  };
  const ids = { brand: null, mpn: null, gtin: null, sku: null, variant: {} };
  const one = { url: PAGE, storeHost: 'shop.example.ca', marketPrefix: '', title: NAME, ...ids };
  const watches = createWatchService({ db, now, market: () => CA, discover: async () => [one] });
  const refresh = () => ({ runId: 1, joined: false });
  const app = createWatchRoutes({ db, watches, refresh });
  const post = async (path: string, body: object = {}) => {
    const headers = { 'content-type': 'application/json' };
    const res = await app.request(path, { method: 'POST', headers, body: JSON.stringify(body) });
    expect(res.status).toBeLessThan(300);
    return res.json();
  };
  const secrets = testSecrets();
  createChannelService({ db, secrets, now }).create(1, {
    ...{ type: 'webhook', name: 'w', config: { url: 'http://127.0.0.1:9/w' } },
  });
  const target = { targetPrice: { amountMinor: 9_000, currency: 'CAD' } };
  const { watch } = (await post('/watches', { input: NAME, ...target })) as WatchDetail;
  const listing = db.orm.select().from(schema.listing).get()?.id as number;
  const scripted = depsOf(tmp, clock, async () => {
    throw new Error('the page reader is the real one');
  });
  const { readListing: _r, endpointReaders: _e, ...deps } = { ...scripted, fetcher };
  const read = async (next: Page) => {
    page = next;
    clock.advance(5 * MIN);
    return (await checkListing(deps, listing, { force: true }))?.outcome.kind;
  };
  const pass = async (status: number) => {
    const got: { title: string; text: string; alert: { laterRead?: object } }[] = [];
    const receiver: typeof fetch = async (_url, init) => {
      got.push(JSON.parse(String(init?.body)));
      return new Response('{}', { status });
    };
    const sleep = async (ms: number) => clock.advance(ms);
    await runOutboxPass({ db, secrets, now, sleep, fetch: receiver });
    return got;
  };
  expect(await read(NEW)).toBe('read');
  expect((await pass(503))[0]?.text).toMatch(/^Now CA\$85\.00 at /);
  for (const step of steps) {
    if (typeof step === 'string') await post(`/watches/${watch.id}/listings/${listing}/${step}`);
    else expect(await read(step)).toBe('read');
  }
  clock.advance(MIN);
  const [first] = await pass(200);
  const [line] = first?.text.split(' This alert was for ') ?? [];
  const said = line?.replace(/ at shop\.example\.ca when read at [-\d]+ [:\d]+ UTC/, '');
  return { title: first?.title, said, laterRead: first?.alert.laterRead, listing };
}

const held = {
  title: `Price alert: ${NAME}`,
  said: 'No price that fits this watch: last listed as refurbished.',
  laterRead: { condition: 'refurbished', fitsWatch: false },
};
/** `fitsWatch` speaks of the condition alone: the person has said something of the listing. */
const led = {
  title: `Price alert (refurbished): ${NAME}`,
  said: 'CA$50.00 (refurbished).',
  laterRead: { condition: 'refurbished', fitsWatch: true },
};

it.each([
  ['nothing', [REFURBISHED], held],
  ['they asked for its alerts', ['track', REFURBISHED], led],
] as const)('a later read that is refurbished, and %s', async (_, steps, expected) => {
  expect(await sentAfter(steps)).toMatchObject(expected);
});

// P2-S32: from then on the alert that waited is not sent, also when they follow it again.
it.each([
  ['they marked it wrong', ['wrong-match']],
  ['they marked it wrong after a later read', [REFURBISHED, 'wrong-match']],
  ['they took it off the watch', [REFURBISHED, 'exclude']],
  ['they took it off and followed it again', [REFURBISHED, 'exclude', 'track']],
  ['they asked for its alerts and took that back', ['track', REFURBISHED, 'exclude']],
] as const)('nothing is sent once %s', async (_, steps) => {
  expect((await sentAfter(steps)).title).toBeUndefined();
});

it('marked wrong, followed again and read: what is sent is the alert of that read', async () => {
  const { title, said, laterRead } = await sentAfter(['wrong-match', 'track', REFURBISHED]);
  expect(title).toBe(led.title);
  expect(said).toMatch(/^Now CA\$50\.00 at /);
  expect(laterRead).toBeUndefined();
});

const untitled = { title: null } as const;
const titled = { price: '50.00', title: `${NAME} (Refurbished)` } as const;
it.each([
  ['refurbished', [{ ...REFURBISHED, ...untitled }], held],
  [
    'new',
    [{ ...NEW, price: '70.00', ...untitled }],
    { said: 'CA$70.00.', laterRead: { condition: 'new', fitsWatch: true } },
  ],
  [
    'nothing',
    [{ price: '70.00', ...untitled }],
    { said: 'CA$70.00.', laterRead: { condition: null, fitsWatch: true } },
  ],
  [
    'new, after a title that said refurbished',
    [titled, { ...NEW, price: '45.00', ...untitled }],
    {
      said: 'No price that fits this watch.',
      laterRead: { condition: 'new', fitsWatch: false },
    },
  ],
  [
    'nothing, after a title that said refurbished',
    [titled, { price: '45.00', ...untitled }],
    { said: held.said, laterRead: { condition: null, fitsWatch: false } },
  ],
] as const)('a page with no title that states %s', async (_, steps, expected) => {
  const { listing, ...sent } = await sentAfter(steps);
  expect(observationsOf(tmp.db, listing).at(-1)?.statedTitleId).toBeNull();
  expect(listingRow(tmp.db, listing)?.title).toBe(NAME);
  expect(sent).toMatchObject(expected);
});
