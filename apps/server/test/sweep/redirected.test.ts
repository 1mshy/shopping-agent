// The log line of a stored read that ended at another address than the listing's own (S§5.8). A
// scripted fetcher says where each request ended; the reads are scripted, and the last tests go
// through the real ladder.
import { schema } from '@agentic-dasher/db';
import type { Fetcher, FetcherResult } from '@agentic-dasher/fetch';
import type { ListingRead } from '@agentic-dasher/sources';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReadListingFn } from '../../src/sweep/check.ts';
import { checkListing, type SweepDeps } from '../../src/sweep/index.ts';
import { type SweepLogRecord, stderrLogger } from '../../src/sweep/log.ts';
import { logRedirectedRead } from '../../src/sweep/redirected.ts';
import {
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
  storeRow,
  TempDb,
} from './harness.ts';

const SHOP = 'https://shop.example.ca';
const A = `${SHOP}/products/a`;

let tmp: TempDb;
let clock: Clock;
let logs: SweepLogRecord[];

beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
  logs = [];
});
afterEach(() => tmp.dispose());

const lines = () => logs.filter((l) => l.event === 'redirected_read');

function tracked(url = A, options: { marketPrefix?: string; title?: string } = {}) {
  const storeId = insertStore(tmp.db, { host: 'shop.example.ca' });
  if (options.marketPrefix !== undefined) {
    tmp.db.orm
      .update(schema.store)
      .set({ marketPrefix: options.marketPrefix })
      .where(eq(schema.store.id, storeId))
      .run();
  }
  const listingId = insertListing(tmp.db, clock, { storeId, url });
  if (options.title !== undefined) {
    tmp.db.orm
      .update(schema.listing)
      .set({ title: options.title })
      .where(eq(schema.listing.id, listingId))
      .run();
  }
  follow(tmp.db, insertWatch(tmp.db, clock, { restock: true }), listingId);
  return { storeId, listingId };
}

interface Asked {
  readonly url: string;
  readonly rung: 'api' | 'http';
  /** Where the answer came from; the address asked when left out. */
  readonly finalUrl?: string;
  readonly optional?: true;
  readonly status?: 'not_found';
}

/** A read that makes these requests and then answers `read` (null: a failed read). */
function depsFor(
  asked: readonly Asked[],
  read: Partial<ListingRead> | null,
  extra: Partial<SweepDeps> = {},
): SweepDeps {
  const fetcher: Fetcher = {
    get: async (request): Promise<FetcherResult> => {
      const a = asked.find((x) => x.url === request.url) as Asked;
      return {
        outcome: { kind: a.status ?? 'ok', rung: a.rung },
        response: {
          status: a.status === undefined ? 200 : 404,
          finalUrl: a.finalUrl ?? a.url,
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
  const scripted: ReadListingFn = async (_request, _readers, context) => {
    for (const a of asked) {
      await context.get({ url: a.url, rung: a.rung, ...(a.optional ? { optional: true } : {}) });
    }
    if (read === null) {
      return {
        kind: 'failed',
        reason: 'no_price',
        detail: 'scripted',
        fetch: null,
        methods: [],
        candidates: [],
      };
    }
    const r = readOf(read);
    return { kind: 'read', read: r, methods: [], candidates: r.candidates };
  };
  return depsOf(tmp, clock, scripted, logs, { fetcher, ...extra });
}

const PAGE = { method: 'json_ld', rung: 'http' } as const;
const pageTo = (finalUrl: string, url = A): Asked[] => [{ url, rung: 'http', finalUrl }];

async function check(deps: SweepDeps, listingId: number) {
  clock.advance(30 * MIN);
  return (await checkListing(deps, listingId, { force: true })).outcome;
}

describe('which stored reads have a line', () => {
  it.each([
    ['no redirect', A, A],
    ['a trailing slash', A, `${A}/`],
    ['http', A, 'http://shop.example.ca/products/a'],
    ['www', A, 'https://www.shop.example.ca/products/a'],
    ['letter case', A, `${SHOP}/Products/A`],
    ['a tracking parameter', A, `${A}?utm_source=x&gclid=1`],
    ['the variant kept', `${A}?variant=1`, `${A}?utm_source=x&variant=1`],
    ['a followed variant’s key', `${A}#variant=sku%3AA`, A],
    ['another market prefix', `${SHOP}/en-ca/products/a`, `${SHOP}/fr-ca/products/a`],
    ['no market prefix', `${SHOP}/en-ca/products/a`, A],
    ['a collection path', A, `${SHOP}/collections/all/products/a`],
    ['another market prefix of a plain page', `${SHOP}/en-ca/tent.html`, `${SHOP}/fr/tent.html/`],
  ])('no line: %s', async (_name, url, finalUrl) => {
    const { listingId } = tracked(url, {
      marketPrefix: url.includes('/en-ca/') ? '/en-ca' : '',
    });
    const outcome = await check(depsFor(pageTo(finalUrl, url), PAGE), listingId);
    expect(outcome.kind).toBe('read');
    expect(lines()).toEqual([]);
  });

  it.each([
    ['product_page', A, `${SHOP}/products/b`],
    ['product_page', `${SHOP}/product/a/`, `${SHOP}/product/b/`],
    ['other_query', `${A}?variant=1`, A],
    ['other_query', `${A}?variant=1`, `${A}?variant=2`],
    ['other_query', `${SHOP}/en-ca/tent.html?size=4`, `${SHOP}/fr-ca/tent.html?size=6`],
    ['other_site', A, 'https://us.shop.example.ca/products/a'],
    ['other_page', A, `${SHOP}/pages/sorry`],
    ['other_page', `${SHOP}/tent.html`, `${SHOP}/tarp.html`],
  ])('a line: %s, from %s to %s', async (ended, url, finalUrl) => {
    const { listingId } = tracked(url);
    await check(depsFor(pageTo(finalUrl, url), PAGE), listingId);
    expect(lines()).toMatchObject([{ ended, by: 'page' }]);
  });

  // Asked directly: whether the sweep stores a read that ended at such a page is its own rule.
  it.each([
    ['home', `${SHOP}/`, ''],
    ['listing_page', `${SHOP}/collections/all`, ''],
    ['listing_page', `${SHOP}/search?q=a`, ''],
    // The home page of the store's own market, which the listing's address does not name.
    ['home', `${SHOP}/en-ca`, '/en-ca'],
  ])('a line, when such a read is stored: %s, at %s', (ended, finalUrl, marketPrefix) => {
    const { storeId, listingId } = tracked(A, { marketPrefix });
    logRedirectedRead((r) => logs.push(r), tmp.db, {
      at: clock.iso(),
      observationId: 1,
      listing: listingRow(tmp.db, listingId) as NonNullable<ReturnType<typeof listingRow>>,
      store: storeRow(tmp.db, storeId) as NonNullable<ReturnType<typeof storeRow>>,
      read: readOf(PAGE),
      served: [{ url: A, rung: 'http', optional: false, finalUrl }],
    });
    expect(lines()).toMatchObject([{ ended, by: 'page' }]);
  });

  it('a read that stored nothing has none', async () => {
    const { listingId } = tracked();
    const outcome = await check(depsFor(pageTo(`${SHOP}/products/b`), null), listingId);
    expect(outcome.kind).toBe('failed');
    // A read whose figures make no observation record.
    const bad = await check(
      depsFor(pageTo(`${SHOP}/products/b`), { ...PAGE, sticker: -5 }),
      listingId,
    );
    expect(bad.kind).toBe('failed');
    expect(observationsOf(tmp.db, listingId)).toEqual([]);
    expect(lines()).toEqual([]);
  });

  it('a read with no request behind it has none', async () => {
    const { listingId } = tracked();
    expect((await check(depsFor([], PAGE), listingId)).kind).toBe('read');
    expect(lines()).toEqual([]);
  });
});

describe('the request that served the read', () => {
  const JS = `${A}.js`;
  const B_JS = `${SHOP}/products/b.js`;

  it('the endpoint’s own address is the listing’s, under any market prefix or query', async () => {
    const { listingId } = tracked();
    await check(
      depsFor(
        [
          {
            url: JS,
            rung: 'api',
            finalUrl: `https://www.shop.example.ca/en-us/products/a.js?country=US`,
          },
        ],
        {},
      ),
      listingId,
    );
    expect(lines()).toEqual([]);
  });

  it('an endpoint redirected to another product', async () => {
    const { listingId } = tracked();
    await check(depsFor([{ url: JS, rung: 'api', finalUrl: B_JS }], {}), listingId);
    expect(lines()).toMatchObject([
      { by: 'endpoint', ended: 'product_page', url: A, askedUrl: JS, finalUrl: B_JS },
    ]);
  });

  it('the line holds the address asked, the one compared, beside the listing’s page', async () => {
    const url = `${SHOP}/product/a/`;
    const api = `${SHOP}/wp-json/wc/store/v1/products`;
    const { listingId } = tracked(url);
    const asked = `${api}?slug=a`;
    await check(
      depsFor([{ url: asked, rung: 'api', finalUrl: `${asked}&lang=en` }], {}),
      listingId,
    );
    expect(lines()).toMatchObject([
      { by: 'endpoint', ended: 'other_query', url, askedUrl: api, finalUrl: api },
    ]);
  });

  it('only the rung that read counts, and only an answer that was ok', async () => {
    const { listingId } = tracked();
    // The endpoint ended elsewhere, and the page, at its own address, gave the price.
    await check(
      depsFor(
        [
          { url: JS, rung: 'api', finalUrl: `${SHOP}/` },
          { url: A, rung: 'http' },
        ],
        PAGE,
      ),
      listingId,
    );
    await check(
      depsFor(
        [
          { url: JS, rung: 'api', finalUrl: B_JS, status: 'not_found' },
          { url: `${A}.json`, rung: 'api' },
        ],
        {},
      ),
      listingId,
    );
    // A later request of the same reader (the cart, for its currency) is not the product's.
    await check(
      depsFor(
        [
          { url: JS, rung: 'api' },
          { url: `${SHOP}/cart.js`, rung: 'api', finalUrl: `${SHOP}/en-ca/checkout.js` },
        ],
        {},
      ),
      listingId,
    );
    expect(lines()).toEqual([]);
  });

  it('a steered read is judged by its steering request, any other by the plain one', async () => {
    const steering = (outcome: 'steered' | 'failed') => ({
      steering: {
        target: 'CAD',
        stated: 'USD',
        outcome,
        via: 'shopify_markets',
        element: 'query_parameter',
        url: null,
        detail: 'scripted',
      } as const,
    });
    const asked: Asked[] = [
      { url: JS, rung: 'api' },
      { url: `${JS}?currency=CAD`, rung: 'api', optional: true, finalUrl: `${B_JS}?currency=CAD` },
    ];
    const { listingId } = tracked();
    await check(depsFor(asked, steering('failed')), listingId);
    expect(lines()).toEqual([]);
    await check(depsFor(asked, steering('steered')), listingId);
    expect(lines()).toMatchObject([{ by: 'endpoint', ended: 'product_page', finalUrl: B_JS }]);
  });
});

describe('what a line holds', () => {
  it('the listing, both addresses, both titles and both sides’ ids', async () => {
    const { storeId, listingId } = tracked(A, { title: 'Tent 4' });
    tmp.db.orm
      .update(schema.listing)
      .set({
        externalId: '11',
        sku: 'T4',
        identifiers: { brand: 'Acme', mpn: 'M-4', gtin: '00012345600012' },
      })
      .where(eq(schema.listing.id, listingId))
      .run();
    const outcome = await check(
      depsFor(pageTo(`${SHOP}/products/b?sid=SECRET#x`), {
        ...PAGE,
        title: 'Tent 6',
        identifiers: {
          brand: 'Acme',
          gtin: '00012345600029',
          mpn: 'M-6',
          sku: 'T6',
          externalId: '22',
        },
      }),
      listingId,
    );
    expect(lines()).toEqual([
      {
        level: 'info',
        event: 'redirected_read',
        at: clock.iso(),
        listingId,
        observationId: outcome.kind === 'read' ? outcome.observationId : null,
        storeId,
        host: 'shop.example.ca',
        by: 'page',
        ended: 'product_page',
        url: A,
        askedUrl: A,
        finalUrl: `${SHOP}/products/b`,
        storedTitle: 'Tent 4',
        readTitle: 'Tent 6',
        storedIds: { externalId: '11', sku: 'T4', gtin: '00012345600012', mpn: 'M-4' },
        readIds: { externalId: '22', sku: 'T6', gtin: '00012345600029', mpn: 'M-6' },
      },
    ]);
  });

  it('the stored side is the one from before the read; an address is no title', async () => {
    const url = `${A}?token=SECRET`;
    const { listingId } = tracked(url, { title: url });
    await check(
      depsFor(pageTo(`${SHOP}/b;jsessionid=SECRET/c;x=SECRET?t=SECRET`, url), {
        ...PAGE,
        title: 'Tent 6',
        identifiers: {
          brand: null,
          gtin: '00012345600029',
          mpn: null,
          sku: 'T6',
          externalId: '22',
        },
      }),
      listingId,
    );
    expect(lines()).toMatchObject([
      {
        url: A,
        askedUrl: A,
        finalUrl: `${SHOP}/b/c`,
        storedTitle: null,
        readTitle: 'Tent 6',
        storedIds: { externalId: null, sku: null, gtin: null, mpn: null },
        readIds: { externalId: '22', sku: 'T6', gtin: '00012345600029', mpn: null },
      },
    ]);
    // The read filled the listing, and the line does not show it.
    expect(listingRow(tmp.db, listingId)).toMatchObject({
      sku: 'T6',
      identifiers: { gtin: '00012345600029' },
    });
    expect(JSON.stringify(lines())).not.toContain('SECRET');
  });

  it.each([
    ['quotes and line breaks', '"Tent"\r\n{"a":1}\\ \u2028x\u2029\u0085'],
    ['control and format characters', 'Te\u0000nt\u001b[31m\u202e\u200b\u007f'],
    ['lone surrogates', 'Tent \ud800 \udc00'],
    ['100,000 characters', '"\n'.repeat(50_000)],
    ['100,000 emoji', '\u{1f3d5}'.repeat(50_000)],
    ['only control characters', '\u0000'.repeat(100_000)],
  ])('one valid, bounded line: %s', async (_name, text) => {
    const { listingId } = tracked(A, { title: `t${text}` });
    tmp.db.orm
      .update(schema.listing)
      .set({ externalId: text, sku: text, identifiers: { brand: text, mpn: text, gtin: text } })
      .where(eq(schema.listing.id, listingId))
      .run();
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    let written: string[];
    try {
      await check(
        depsFor(
          pageTo(new URL(`${SHOP}/products/${encodeURIComponent('"\n'.repeat(50_000))}`).href),
          {
            ...PAGE,
            title: text,
            identifiers: { brand: text, gtin: text, mpn: text, sku: text, externalId: text },
          },
          { logger: stderrLogger },
        ),
        listingId,
      );
      written = write.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.includes('redirected_read'));
    } finally {
      write.mockRestore();
    }
    expect(written).toHaveLength(1);
    const line = written[0] as string;
    expect(line.length).toBeLessThan(3_000);
    expect(line.endsWith('\n')).toBe(true);
    expect(line.slice(0, -1)).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|\\u|\\n|\\r/u);
    const record = JSON.parse(line);
    expect(record.source).toBe('sweep');
    expect(record.finalUrl).toHaveLength(300);
    expect((record.readTitle ?? '').length).toBeLessThanOrEqual(200);
    expect(record.storedTitle.length).toBeLessThanOrEqual(200);
    for (const ids of [record.storedIds, record.readIds]) {
      expect(Object.keys(ids)).toEqual(['externalId', 'sku', 'gtin', 'mpn']);
      for (const id of Object.values(ids)) {
        expect(String(id ?? '').length).toBeLessThanOrEqual(100);
      }
    }
    expect(`${record.readTitle}${record.storedTitle}`.isWellFormed()).toBe(true);
  });
});

describe('how often', () => {
  it('once per listing and address; another address or listing has its own', async () => {
    const first = tracked();
    const toB = depsFor(pageTo(`${SHOP}/products/b`), PAGE);
    await check(toB, first.listingId);
    await check(toB, first.listingId);
    await check(depsFor(pageTo(`${SHOP}/products/b?x=1`), PAGE), first.listingId);
    expect(lines()).toHaveLength(1);
    await check(depsFor(pageTo(`${SHOP}/products/c`), PAGE), first.listingId);
    await check(toB, first.listingId);
    expect(lines()).toHaveLength(2);
    const second = insertListing(tmp.db, clock, {
      storeId: first.storeId,
      url: `${SHOP}/products/z`,
    });
    follow(tmp.db, insertWatch(tmp.db, clock), second);
    await check(depsFor(pageTo(`${SHOP}/products/b`, `${SHOP}/products/z`), PAGE), second);
    expect(lines().map((l) => l.listingId)).toEqual([first.listingId, first.listingId, second]);
  });

  it('the same final address reached another way, with another `ended`, has a line of its own', async () => {
    const url = `${SHOP}/product/a/`;
    const finalUrl = `${SHOP}/product/b/`;
    const { listingId } = tracked(url);
    await check(depsFor(pageTo(finalUrl, url), PAGE), listingId);
    const api = `${SHOP}/wp-json/wc/store/v1/products?slug=a`;
    await check(depsFor([{ url: api, rung: 'api', finalUrl }], {}), listingId);
    expect(lines()).toMatchObject([
      { by: 'page', ended: 'product_page', finalUrl },
      { by: 'endpoint', ended: 'other_page', finalUrl },
    ]);
  });

  it('five at most for one listing: a shop with a new address each time cannot fill the log', async () => {
    const { listingId } = tracked();
    for (let i = 0; i < 12; i += 1) {
      await check(depsFor(pageTo(`${SHOP}/p/${i}`), PAGE), listingId);
    }
    expect(observationsOf(tmp.db, listingId)).toHaveLength(12);
    expect(lines()).toHaveLength(5);
  });

  it('a new process (another database handle) logs again', async () => {
    const { listingId } = tracked();
    await check(depsFor(pageTo(`${SHOP}/products/b`), PAGE), listingId);
    tmp.db.close();
    tmp.db = TempDb.open(tmp.file);
    await check(depsFor(pageTo(`${SHOP}/products/b`), PAGE), listingId);
    expect(lines()).toHaveLength(2);
  });
});

describe('the check never depends on it', () => {
  it('a logger that throws on the line fails nothing, and the line is tried again', async () => {
    const { listingId } = tracked();
    let broken = true;
    let tries = 0;
    const logger = (r: SweepLogRecord) => {
      if (r.event === 'redirected_read') {
        tries += 1;
        if (broken) throw new Error('disk full');
      }
      logs.push(r);
    };
    const run = (price: number, availability: 'in' | 'out') =>
      check(
        depsFor(
          pageTo(`${SHOP}/products/b`),
          { ...PAGE, sticker: price, availability },
          { logger },
        ),
        listingId,
      );
    const outcome = await run(10_000, 'out');
    expect(outcome.kind).toBe('read');
    expect(checkRow(tmp.db, listingId)).toMatchObject({ lastReadAt: clock.iso(), lastError: null });
    await run(10_000, 'in');
    // The restock alert of the second read went out all the same.
    expect(eventsOf(tmp.db)).toHaveLength(1);
    expect([tries, lines().length]).toEqual([2, 0]);
    broken = false;
    await run(10_000, 'in');
    expect(lines()).toHaveLength(1);
  });

  it('a throw while the line is made goes nowhere', () => {
    const odd = {
      get served(): never {
        throw new Error('a value that cannot be read');
      },
    };
    const log = (r: SweepLogRecord) => logs.push(r);
    expect(() => logRedirectedRead(log, tmp.db, odd as never)).not.toThrow();
    expect(logs).toEqual([]);
  });
});

describe('through the real ladder', () => {
  it('a page redirected to another product: one line, and the same requests', async () => {
    const { listingId } = tracked();
    const requests: string[] = [];
    const html =
      '<html><head><meta property="og:type" content="product"><meta property="og:title" content="Tarp"><meta property="og:price:amount" content="20.00"><meta property="og:price:currency" content="CAD"></head><body>x</body></html>';
    const fetcher: Fetcher = {
      get: async (request): Promise<FetcherResult> => {
        requests.push(`${request.rung} ${request.url}`);
        const base = { robots: null, closedUntil: null };
        if (request.rung === 'api') {
          return { ...base, outcome: { kind: 'not_found', rung: 'api' }, response: null };
        }
        return {
          ...base,
          outcome: { kind: 'ok', rung: 'http' },
          response: {
            status: 200,
            finalUrl: `${SHOP}/products/b`,
            headers: { 'content-type': 'text/html' },
            setCookies: [],
            contentType: 'text/html',
            body: new TextEncoder().encode(html),
            text: html,
          },
        };
      },
    };
    const {
      readListing: _scripted,
      endpointReaders: _none,
      ...deps
    } = depsFor([], null, { fetcher });
    expect((await check(deps, listingId)).kind).toBe('read');
    expect(requests).toEqual([`api ${A}.js`, `http ${A}`]);
    expect(lines()).toMatchObject([
      { by: 'page', ended: 'product_page', storedTitle: 'Widget', readTitle: 'Tarp' },
    ]);
  });
});
