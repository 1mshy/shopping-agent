// What the sweep's log lines show of an address (S§5.8): origin and path, never a query, a fragment
// or a path parameter, which can hold a session. The listing's id stands on every line. A line says
// less than the row: the stored addresses stay whole. (`redirected_read` has its own tests.)
import type { Fetcher, FetcherResult } from '@agentic-dasher/fetch';
import type { ListingRead, ListingReadResult } from '@agentic-dasher/sources';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ReadListingFn } from '../../src/sweep/check.ts';
import { checkListing } from '../../src/sweep/index.ts';
import type { SweepLogRecord } from '../../src/sweep/log.ts';
import {
  Clock,
  checkRow,
  depsOf,
  follow,
  insertListing,
  insertStore,
  insertWatch,
  listingRow,
  MIN,
  readOf,
  TempDb,
} from './harness.ts';

const SHOP = 'https://shop.example.ca';
const A = `${SHOP}/products/a`;
const LISTED = `${A}?variant=1&token=SECRET#variant=sku%3AA`;
/** What a shop can add to any address it answers from. */
const SESSION = ';jsessionid=SECRET?sid=SECRET#SECRET';
const COLLECTION = `${SHOP}/collections/all`;
const HALF_DAY = 12 * 60;

let tmp: TempDb;
let clock: Clock;
let logs: SweepLogRecord[];
let storeId: number;

beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
  logs = [];
  storeId = insertStore(tmp.db, { host: 'shop.example.ca' });
});
afterEach(() => tmp.dispose());

function tracked(url = LISTED): number {
  const listingId = insertListing(tmp.db, clock, { storeId, url });
  follow(tmp.db, insertWatch(tmp.db, clock), listingId);
  return listingId;
}

type Page = { readonly kind: 'ok' | 'not_found'; readonly finalUrl: string | null };

/** One check whose page answers `page` and whose product endpoint answers 404. */
async function failedCheck(listingId: number, page: Page, minutes = HALF_DAY) {
  const fetcher: Fetcher = {
    get: async (request): Promise<FetcherResult> => {
      const api = request.rung === 'api';
      const finalUrl = api ? request.url : page.finalUrl;
      return {
        outcome: { kind: api ? 'not_found' : page.kind, rung: request.rung },
        response:
          finalUrl === null
            ? null
            : {
                status: 200,
                finalUrl,
                headers: {},
                setCookies: [],
                contentType: 'text/html',
                body: new Uint8Array(),
                text: '',
              },
        robots: null,
        closedUntil: null,
      };
    },
  };
  return check(
    listingId,
    async (request, _readers, context) => {
      const { origin, pathname } = new URL(request.url);
      await context.get({ url: `${origin}${pathname}.js`, rung: 'api' });
      const { outcome } = await context.get({ url: request.url, rung: 'http' });
      const missing = outcome.kind === 'not_found';
      return {
        kind: 'failed',
        reason: missing ? 'fetch_failed' : 'no_structured_data',
        detail: 'scripted',
        fetch: missing ? outcome : null,
        methods: [],
        candidates: [],
      };
    },
    minutes,
    fetcher,
  );
}

const priced = (over: Partial<ListingRead> = {}): ListingReadResult => {
  const read = readOf(over);
  return { kind: 'read', read, methods: [], candidates: read.candidates };
};

async function check(listingId: number, read: ReadListingFn, minutes = 30, fetcher?: Fetcher) {
  clock.advance(minutes * MIN);
  const deps = depsOf(tmp, clock, read, logs, fetcher === undefined ? {} : { fetcher });
  return (await checkListing(deps, listingId, { force: true })).outcome;
}

const lines = (event: string) => logs.filter((l) => l.event === event);

/** No line of the test holds the secret, and each says which listing it is about. */
function nothingLeaks(...listingIds: number[]): void {
  expect(JSON.stringify(logs)).not.toContain('SECRET');
  for (const line of logs) expect(listingIds).toContain(line.listingId);
}

describe('failed_read', () => {
  it.each<[string, Page, Record<string, unknown>]>([
    [
      'a 404 at another query of the page',
      { kind: 'not_found', finalUrl: `${A}?variant=2&sid=SECRET` },
      { kind: 'weak', reason: 'not_found', finalUrl: A },
    ],
    [
      'a redirect the endpoint does not prove',
      { kind: 'ok', finalUrl: `${COLLECTION}${SESSION}` },
      { kind: 'weak', reason: 'redirected_listing', finalUrl: COLLECTION },
    ],
    [
      'a 404 of the page itself',
      { kind: 'not_found', finalUrl: LISTED },
      { kind: 'gone', reason: 'not_found', finalUrl: A, endpointNotFound: true },
    ],
    [
      'a 404 with no final address',
      { kind: 'not_found', finalUrl: null },
      { kind: 'gone', reason: 'not_found', finalUrl: null, endpointNotFound: true },
    ],
  ])('%s', async (_name, page, gone) => {
    const listingId = tracked();
    await failedCheck(listingId, page);
    expect(lines('failed_read')).toMatchObject([{ listingId, url: A, gone }]);
    nothingLeaks(listingId);
  });

  it('another product page: the line is cut, the stored address is not', async () => {
    const listingId = tracked();
    await failedCheck(listingId, { kind: 'ok', finalUrl: `${SHOP}/products/b${SESSION}` });
    expect(lines('failed_read')).toMatchObject([
      { listingId, url: A, gone: { kind: 'moved', to: `${SHOP}/products/b` } },
    ]);
    expect(checkRow(tmp.db, listingId)?.movedTo).toBe(`${SHOP}/products/b;jsessionid=SECRET`);
    expect(listingRow(tmp.db, listingId)?.urlCanonical).toBe(LISTED);
    nothingLeaks(listingId);
  });

  it('a final address of any length is cut to 300 characters', async () => {
    const listingId = tracked();
    await failedCheck(listingId, {
      kind: 'ok',
      finalUrl: `${COLLECTION}/${'x'.repeat(10_000)}`,
    });
    const [line] = lines('failed_read') as { gone?: { finalUrl?: string } }[];
    expect(line?.gone?.finalUrl).toHaveLength(300);
  });
});

it('reader_error', async () => {
  const listingId = tracked();
  await check(listingId, async () => {
    throw new Error('odd markup');
  });
  expect(lines('reader_error')).toMatchObject([{ listingId, url: A, error: 'Error: odd markup' }]);
  nothingLeaks(listingId);
});

describe('a gone listing', () => {
  /** A price through the endpoint (its proof), then three gone reads by redirect over a day. */
  async function gone(listingId: number) {
    await check(listingId, async () => priced());
    for (let i = 0; i < 3; i += 1) {
      await failedCheck(listingId, { kind: 'ok', finalUrl: `${COLLECTION}${SESSION}` });
    }
    expect(listingRow(tmp.db, listingId)?.goneAt).toBe(clock.iso());
  }

  it('listing_gone, then listing_back when its page answers', async () => {
    const listingId = tracked();
    await gone(listingId);
    expect(lines('failed_read').at(-1)).toMatchObject({
      gone: { kind: 'gone', reason: 'redirected_listing', finalUrl: COLLECTION },
    });
    expect(lines('listing_gone')).toMatchObject([{ listingId, url: A }]);
    await failedCheck(listingId, { kind: 'ok', finalUrl: LISTED }, 7 * 24 * 60);
    expect(lines('listing_back')).toMatchObject([{ listingId, url: A, by: 'page_answered' }]);
    nothingLeaks(listingId);
  });

  it('listing_back when it is read again', async () => {
    const listingId = tracked();
    await gone(listingId);
    await check(listingId, async () => priced(), 7 * 24 * 60);
    expect(lines('listing_back')).toMatchObject([{ listingId, url: A, by: 'observation' }]);
    nothingLeaks(listingId);
  });

  it('gone_withheld, when two listings of the store go together', async () => {
    const first = tracked();
    const second = tracked(`${SHOP}/products/b?token=SECRET`);
    await check(first, async () => priced());
    for (let i = 0; i < 3; i += 1) {
      const page: Page = { kind: 'ok', finalUrl: `${COLLECTION}${SESSION}` };
      await failedCheck(first, page);
      await failedCheck(second, page, 0);
    }
    expect(lines('gone_withheld')).toMatchObject([
      { listingId: first, url: A },
      { listingId: second, url: `${SHOP}/products/b` },
    ]);
    nothingLeaks(first, second);
  });
});

describe('currency_steering', () => {
  it.each([
    ['a switch', `${SHOP}/switch.aspx;s=SECRET?cid=CAD&osCsid=SECRET`, `${SHOP}/switch.aspx`],
    ['none asked', null, null],
  ])('%s: the currency stays on the line, the query does not', async (_name, url, shown) => {
    const listingId = tracked();
    const steering = {
      target: 'CAD',
      stated: 'USD',
      outcome: 'failed',
      via: 'shopify_markets',
      element: 'query_parameter',
      url,
      detail: 'not under ?currency=CAD',
    } as const;
    await check(listingId, async () => priced({ steering }));
    expect(lines('currency_steering')).toMatchObject([
      { listingId, target: 'CAD', stated: 'USD', url: shown, detail: 'not under ?currency=CAD' },
    ]);
    nothingLeaks(listingId);
  });
});
