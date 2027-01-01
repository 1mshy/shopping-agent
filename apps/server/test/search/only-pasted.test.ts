// P2-F7-f1 M1: a pasted link and nothing typed, when no other store is asked: the reason on the
// `plan` block is what became of the page's read, and the board's sentence for it is true (S§5.6).
// The reader ladder, the endpoint readers and the fetcher the server runs, over a scripted network;
// the stored events then go through the web app's own reducer and board.
import {
  CookieJars,
  classifyResponse,
  createFetcher,
  type HttpNetwork,
  memoryPacingStore,
  memoryPlaybookStore,
} from '@agentic-dasher/fetch';
import { ONLY_PASTED_REASONS, type OnlyPastedReason } from '@agentic-dasher/shared';
import { magentoReader, readListing, shopifyReader, wooReader } from '@agentic-dasher/sources';
import { afterEach, describe, expect, it } from 'vitest';
import {
  coded,
  type PageReply,
  scriptedNetwork,
} from '../../../../packages/fetch/test/page/net.ts';
import { buildBoard } from '../../../web/src/search/board.ts';
import { applyMessage, blocksOf, EMPTY_LIVE } from '../../../web/src/search/live.ts';
import type { ReadListingFn } from '../../src/sweep/check.ts';
import { insertStore } from '../sweep/harness.ts';
import { type ReadStep, SEC, World } from './harness.ts';

const SHOP = 'https://shop.example';
const LINK = `${SHOP}/p/1`;
/** A path the Shopify reader takes: its `.js` is asked before the page. */
const PRODUCT = `${SHOP}/products/widget`;
const TITLE = 'Acme Widget 3000';

const SENTENCE: Record<OnlyPastedReason, string> = {
  page_title_not_plain:
    'No other store was asked, because the title of the page you pasted could not be used as a search.',
  page_has_no_title:
    'No other store was asked, because the page you pasted gave no title to search for.',
  page_gave_no_price:
    'This app found no price it could use for the page you pasted. No other store was asked.',
  page_not_read: 'The page you pasted could not be read. No other store was asked.',
};

const page = (head: string): PageReply => ({
  status: 200,
  headers: [['content-type', 'text/html']],
  body: [
    `<!DOCTYPE html><html lang="en"><head>${head}</head><body><p>${'Words of the shop about it. '.repeat(40)}</p></body></html>`,
  ],
});
const status = (code: number, headers: [string, string][] = []): PageReply => ({
  ...page('<title>An answer</title>'),
  status: code,
  headers: [['content-type', 'text/html'], ...headers],
});
const json = (value: unknown, headers: [string, string][] = []): PageReply => ({
  status: 200,
  headers: [['content-type', 'application/json'], ...headers],
  body: [JSON.stringify(value)],
});
const ld = (product: object) =>
  `<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'Product', ...product })}</script>`;
const offer = (price: string, currency: string | null = 'CAD') => ({
  '@type': 'Offer',
  price,
  ...(currency === null ? {} : { priceCurrency: currency }),
});
/** A Shopify product's `.js`. */
const js = (currency: string, price: number | null) =>
  json(
    {
      title: TITLE,
      options: ['Title'],
      variants: [
        { id: 1, title: 'Default Title', option1: 'Default Title', price, available: true },
      ],
    },
    [['set-cookie', `cart_currency=${currency}; path=/`]],
  );
/** At a shop that bills in USD. */
const inUsd = js('USD', 1000);

let w: World;
afterEach(() => w.dispose());

interface Options {
  readonly network?: HttpNetwork;
  readonly readListing?: ReadListingFn;
  /** Before the search starts, and once it runs. */
  readonly before?: () => void;
  readonly during?: (id: number) => Promise<void>;
}

/** One search of a pasted link, every other source on: how its read ended and what is said of it. */
async function paste(url: string, replies: Record<string, PageReply>, options: Options = {}) {
  w = new World();
  options.before?.();
  w.catalogLeads([]);
  const net = scriptedNetwork({ dns: { 'shop.example': ['93.184.215.14'] }, replies });
  const fetcher = createFetcher({
    network: options.network ?? net.network,
    jars: new CookieJars(),
    classify: classifyResponse,
    pacing: memoryPacingStore(),
    playbook: memoryPlaybookStore(),
    robotsMode: () => 'ignore',
    now: w.clock.now,
    random: () => 0.5,
    sleep: (ms, signal) =>
      new Promise((resolve) => {
        const handle = w.timers.setTimeout(resolve, ms);
        signal.addEventListener('abort', () => {
          w.timers.clearTimeout(handle);
          resolve();
        });
      }),
  });
  const shops: string[] = [];
  const svc = w.build({
    fetcher,
    readListing: options.readListing ?? readListing,
    endpointReaders: [shopifyReader, wooReader, magentoReader],
    catalog: w.catalog(),
    directory: {
      stores: () => [{ storeId: 900, host: 'other.example', marketPrefix: '' }],
      search: async (_store, query) => {
        shops.push(query);
        return { state: 'answered', urls: [] };
      },
    },
  });
  const started = svc.start({ input: url, origin: 'user' });
  if (!started.ok) throw new Error('not started');
  const id = started.searchRunId;
  await options.during?.(id);
  await w.finish(id);
  // As the browser gets it: one SSE message per stored event.
  const live = w
    .events(id)
    .map(({ event, seq, ...payload }) => ({
      event,
      id: String(seq),
      data: JSON.stringify(payload),
    }))
    .reduce(applyMessage, EMPTY_LIVE);
  expect(live.broken).toBeNull();
  const [read] = blocksOf(live, 'store_read');
  const [plan] = blocksOf(live, 'plan');
  if (plan === undefined) throw new Error('no plan block');
  const board = buildBoard({ live, run: null, nowMs: w.clock.ms, time: (iso) => iso });
  return {
    read: read === undefined ? null : [read.state, read.failure ?? null],
    price: read?.price ?? null,
    plan,
    notes: board.notes,
    readsTitle: board.readsTitle,
    sentTo: { web: w.webCalls.length, catalog: w.catalogSent.length, shops: shops.length },
    asked: net.hops.map((h) => h.url.slice(SHOP.length)),
  };
}

type Pasted = Awaited<ReturnType<typeof paste>>;
function expectOnlyPasted(
  got: Pasted,
  read: [string, string | null] | null,
  why: OnlyPastedReason,
) {
  expect(got.read).toEqual(read);
  expect(got.plan).toMatchObject({ onlyPasted: why, queries: [] });
  expect(got.notes).toEqual([SENTENCE[why]]);
  expect(got.sentTo).toEqual({ web: 0, catalog: 0, shops: 0 });
}

const hanging: HttpNetwork = {
  open: () => ({
    lookup: async () => ['93.184.215.14'],
    exchange: () => new Promise<never>(() => {}),
  }),
};
const reset = scriptedNetwork({
  dns: { 'shop.example': ['93.184.215.14'] },
  replies: {},
  failing: { '93.184.215.14': coded('ECONNRESET') },
}).network;

describe('the page was not read', () => {
  it('1: a bot wall', async () => {
    expectOnlyPasted(await paste(LINK, { [LINK]: status(403) }), ['walled', null], 'page_not_read');
  });

  it('2: a connection reset', async () => {
    expectOnlyPasted(
      await paste(LINK, {}, { network: reset }),
      ['failed', 'network_error'],
      'page_not_read',
    );
  });

  it('3: a page that hangs to the deadline', async () => {
    expectOnlyPasted(await paste(LINK, {}, { network: hanging }), ['cut', null], 'page_not_read');
  });

  it('a cancel while it is read', async () => {
    const during = async (id: number) => {
      await w.advance(SEC);
      w.service?.cancel(id);
    };
    expectOnlyPasted(
      await paste(LINK, {}, { network: hanging, during }),
      ['cut', null],
      'page_not_read',
    );
  });

  it.each([
    [404, 'not_found'],
    [410, 'not_found'],
    [500, 'server_error'],
    [451, 'http_error'],
    [401, 'login_required'],
    [402, 'payment_required'],
    [429, 'rate_limited'],
  ])('8: a page that answers %i', async (code, failure) => {
    expectOnlyPasted(
      await paste(LINK, { [LINK]: status(code) }),
      ['failed', failure],
      'page_not_read',
    );
  });

  it('9: a 429 whose pause lasts past the deadline, so the page is never asked for', async () => {
    const got = await paste(PRODUCT, { [`${PRODUCT}.js`]: status(429) });
    expect(got.asked).toEqual(['/products/widget.js']);
    expectOnlyPasted(got, ['failed', 'rate_limited'], 'page_not_read');
  });

  it('9: a refusal of our own rules', async () => {
    const inside = status(302, [['location', 'http://127.0.0.1/']]);
    expectOnlyPasted(
      await paste(LINK, { [LINK]: inside }),
      ['failed', 'refused_by_policy'],
      'page_not_read',
    );
  });

  // P2-F7-f3: its last label a number, the host without its dots is no address at all, so it is kept.
  it.each(['..', '...', '....', '..:8443'])(
    'a host that is no address once its dots are off: shop.1%s',
    async (dots) => {
      const got = await paste(`https://shop.1${dots}/p/1`, {});
      expectOnlyPasted(got, null, 'page_not_read');
      expect(got.asked).toEqual([]);
      expect(w.run(1)?.status).toBe('completed');
    },
  );

  it('a reader that stopped on an error', async () => {
    const throws: ReadListingFn = async () => {
      throw new Error('scripted');
    };
    expectOnlyPasted(
      await paste(LINK, {}, { readListing: throws }),
      ['failed', 'reader_error'],
      'page_not_read',
    );
  });

  // P2-F7-f3: what the shop had answered by then is not forgotten with the reader's error.
  it('a reader that stopped on an error once the shop’s data had given the product', async () => {
    const throws: ReadListingFn = async (...args) => {
      await readListing(...args);
      throw new Error('scripted');
    };
    const got = await paste(PRODUCT, { [`${PRODUCT}.js`]: inUsd }, { readListing: throws });
    expect(got.asked).toEqual(['/products/widget.js', '/products/widget.js?currency=CAD']);
    expectOnlyPasted(got, ['failed', 'reader_error'], 'page_gave_no_price');
  });

  // P2-F7-f2: nothing of the product came with any answer.
  it('neither the shop’s product data nor the page', async () => {
    expectOnlyPasted(
      await paste(PRODUCT, { [`${PRODUCT}.js`]: status(500), [PRODUCT]: status(500) }),
      ['failed', 'server_error'],
      'page_not_read',
    );
  });

  it('a product address that is no Shopify product, and then a page that answers 404', async () => {
    expectOnlyPasted(
      await paste(PRODUCT, { [`${PRODUCT}.js`]: page(''), [PRODUCT]: status(404) }),
      ['failed', 'not_found'],
      'page_not_read',
    );
  });
});

// P2-F7-f2 M1: the shop's own data for the product was read, and a later request gave nothing. The
// page was not, so it is not said that it was; nor that it was not, nor that there was no name.
describe('the shop’s product data was read, and a later request failed', () => {
  const html = page('<title>An answer</title>');
  const elsewhere = status(302, [['location', `${SHOP}/en-us/products/widget.js?currency=CAD`]]);
  const later: [string, PageReply, string, string | null][] = [
    ['429', status(429), 'failed', 'rate_limited'],
    ['403', status(403), 'walled', null],
    ['401', status(401), 'failed', 'login_required'],
    ['402', status(402), 'failed', 'payment_required'],
    ['451', status(451), 'failed', 'http_error'],
    ['500', status(500), 'failed', 'server_error'],
    ['a reset', { status: 200, body: [coded('ECONNRESET')] }, 'failed', 'network_error'],
  ];

  it.each([
    ...later,
    // The shop had just answered with the product: it does not say there is none.
    ['404', status(404), 'failed', 'currency_not_given'],
    ['410', status(410), 'failed', 'currency_not_given'],
    ['HTML', html, 'failed', 'currency_not_given'],
    ['another market’s product', elsewhere, 'failed', 'currency_not_given'],
  ] as const)('its request for the currency answers %s', async (_, answer, state, failure) => {
    const got = await paste(PRODUCT, {
      [`${PRODUCT}.js`]: inUsd,
      [`${PRODUCT}.js?currency=CAD`]: answer,
      [`${SHOP}/en-us/products/widget.js?currency=CAD`]: inUsd,
    });
    expect(got.asked).not.toContain('/products/widget');
    expectOnlyPasted(got, [state, failure], 'page_gave_no_price');
  });

  // P2-F7-f3 L4: every other way that request gives no price in the currency (S§5.6).
  const other = json({
    title: TITLE,
    options: ['Title'],
    variants: [{ id: 2, title: 'Blue', option1: 'Blue', price: 1000, available: true }],
  });
  const noCurrencyStated = json({
    title: TITLE,
    options: ['Title'],
    variants: [
      { id: 1, title: 'Default Title', option1: 'Default Title', price: 1000, available: true },
    ],
  });
  const answered = (variant: object, currency: string | null) =>
    json(
      {
        title: TITLE,
        options: ['Title'],
        variants: [
          { id: 1, title: 'Default Title', option1: 'Default Title', available: true, ...variant },
        ],
      },
      currency === null ? [] : [['set-cookie', `cart_currency=${currency}; path=/`]],
    );
  const nothing = { ...status(200), body: [''] };
  const viewed = (value: unknown) => ({ [`${PRODUCT}.json?currency=CAD`]: json(value) });
  it.each([
    ['an empty answer', PRODUCT, nothing, {}],
    ['a price of zero', PRODUCT, js('CAD', 0), {}],
    ['a price of zero, sold out', PRODUCT, answered({ price: 0, available: false }, 'CAD'), {}],
    ['a price that is no number', PRODUCT, answered({ price: 'ask us' }, 'CAD'), {}],
    ['the product without a price', PRODUCT, js('CAD', null), {}],
    ['only another variant', `${PRODUCT}?variant=1`, other, {}],
    [
      'a price in no stated currency, and the request that would tell it nothing',
      PRODUCT,
      noCurrencyStated,
      { [`${PRODUCT}.json?currency=CAD`]: nothing },
    ],
  ])('its request for the currency gives %s', async (_, link, answer, more) => {
    const got = await paste(link, {
      [`${PRODUCT}.js`]: inUsd,
      [`${PRODUCT}.js?currency=CAD`]: answer,
      ...more,
    });
    expectOnlyPasted(got, ['failed', 'currency_not_given'], 'page_gave_no_price');
  });

  // And those that end otherwise: the shop's own currency stands when no answer tells the other's.
  it.each([
    ['404', { [`${PRODUCT}.json?currency=CAD`]: status(404) }],
    ['410', { [`${PRODUCT}.json?currency=CAD`]: status(410) }],
    ['{}', viewed({})],
    ['a price with no currency', viewed({ product: { variants: [{ id: 1, price: '10.00' }] } })],
  ])('a price in no stated currency, and the request that would tell it: %s', async (_, view) => {
    const got = await paste(PRODUCT, {
      [`${PRODUCT}.js`]: inUsd,
      [`${PRODUCT}.js?currency=CAD`]: noCurrencyStated,
      ...view,
    });
    expect(got.read).toEqual(['priced', null]);
    expect(got.price).toEqual({ amountMinor: 1_000, currency: 'USD' });
  });

  it('sold out with no price, in the currency asked for', async () => {
    const got = await paste(PRODUCT, {
      [`${PRODUCT}.js`]: inUsd,
      [`${PRODUCT}.js?currency=CAD`]: answered({ price: null, available: false }, 'CAD'),
    });
    expect(got.read).toEqual(['no_price', null]);
  });

  // P2-F7-f3 L5: Magento's own error for its product query counts as an answer about the product.
  it.each([
    [500, 'server_error'],
    [404, 'not_found'],
  ])('a Magento shop’s product query fails, and the page answers %i', async (code, failure) => {
    const link = `${SHOP}/widget.html`;
    const failed = json({ errors: [{ message: 'Internal server error' }] });
    // The query is a part of the address asked.
    const replies = new Proxy<Record<string, PageReply>>(
      { [link]: status(code) },
      { get: (own, url: string) => (url.startsWith(`${SHOP}/graphql?`) ? failed : own[url]) },
    );
    const got = await paste(link, replies, {
      before: () => {
        insertStore(w.db, { host: 'shop.example' });
        w.exec("UPDATE store SET platform = 'magento'");
      },
    });
    expect(got.asked).toHaveLength(2);
    expectOnlyPasted(got, ['failed', failure], 'page_gave_no_price');
  });

  it.each([...later, ['404', status(404), 'failed', 'not_found'] as const])(
    'its data gives no price, and the page answers %s',
    async (_, answer, state, failure) => {
      for (const price of [null, 0]) {
        const got = await paste(PRODUCT, {
          [`${PRODUCT}.js`]: js('CAD', price),
          [PRODUCT]: answer,
        });
        expect(got.asked).toEqual(['/products/widget.js', '/products/widget']);
        expectOnlyPasted(got, [state, failure], 'page_gave_no_price');
        w.dispose();
      }
      w = new World();
    },
  );

  it.each([
    ['its request for the currency', inUsd, '/products/widget.js?currency=CAD'],
    ['the page, its data giving no price', js('CAD', null), '/products/widget'],
  ])('and the deadline cut %s', async (_, first, hangs) => {
    const script = scriptedNetwork({
      dns: { 'shop.example': ['93.184.215.14'] },
      replies: { [`${PRODUCT}.js`]: first },
    });
    const asked: string[] = [];
    const network: HttpNetwork = {
      open: (context) => {
        const net = script.network.open(context);
        return {
          lookup: net.lookup,
          exchange: (address, port, url) => {
            asked.push(url.slice(SHOP.length));
            return url === SHOP + hangs ? new Promise(() => {}) : net.exchange(address, port, url);
          },
        };
      },
    };
    const got = await paste(PRODUCT, {}, { network });
    expect(asked).toEqual(['/products/widget.js', hangs]);
    expectOnlyPasted(got, ['cut', null], 'page_gave_no_price');
  });

  // A WooCommerce product's variation has an answer of its own; its store is known from before.
  it('and the variation it names answers 500, then the page', async () => {
    const link = `${SHOP}/product/widget/?attribute_pa_size=l`;
    const parent = {
      id: 7,
      slug: 'widget',
      name: TITLE,
      type: 'variable',
      attributes: [
        {
          name: 'Size',
          taxonomy: 'pa_size',
          has_variations: true,
          terms: [{ name: 'L', slug: 'l' }],
        },
      ],
      variations: [{ id: 8, attributes: [{ name: 'Size', value: 'l' }] }],
    };
    const got = await paste(
      link,
      {
        [`${SHOP}/wp-json/wc/store/v1/products?slug=widget`]: json([parent]),
        [`${SHOP}/wp-json/wc/store/v1/products/8`]: status(500),
        [link]: status(500),
      },
      {
        before: () => {
          insertStore(w.db, { host: 'shop.example' });
          w.exec("UPDATE store SET platform = 'woo'");
        },
      },
    );
    expect(got.asked).toHaveLength(3);
    expectOnlyPasted(got, ['failed', 'server_error'], 'page_gave_no_price');
  });
});

// P2-W3b: the page came and was refused for the work that reading it would ask. It showed no price
// to this app, and that says nothing of the page.
describe('the page was refused for the work that reading it would ask', () => {
  const words = 'Words of the shop about it. '.repeat(40);
  const heavy = {
    ...page(''),
    body: [`<html><body>${'<div>'.repeat(600)}${words}</body></html>`],
  };

  it('a pasted link: it could not be read', async () => {
    const got = await paste(LINK, { [LINK]: heavy });
    expect(got.asked).toHaveLength(1);
    expectOnlyPasted(got, ['failed', 'too_much_work'], 'page_not_read');
  });

  it('a shop whose own product data was read, and gave no price', async () => {
    const got = await paste(PRODUCT, { [`${PRODUCT}.js`]: js('CAD', null), [PRODUCT]: heavy });
    expectOnlyPasted(got, ['failed', 'too_much_work'], 'page_gave_no_price');
  });
});

describe('the page was read and gave no usable price', () => {
  it.each([
    ['4: no title either', ''],
    ['7: a title tag', `<title>${TITLE}</title>`],
    ['7: an og:title', `<meta property="og:title" content="${TITLE}">`],
    ['7: a JSON-LD name', ld({ name: TITLE })],
    ['two prices', ld({ name: TITLE, offers: [offer('10.00'), offer('20.00')] })],
  ])('%s: nothing is said of a title', async (_, head) => {
    const got = await paste(LINK, { [LINK]: page(head) });
    expectOnlyPasted(got, ['no_price', null], 'page_gave_no_price');
    expect(got.notes.join()).not.toMatch(/title/i);
  });

  it('a variant the shop does not have, by the shop’s own product data', async () => {
    const link = `${PRODUCT}?variant=999`;
    expectOnlyPasted(
      await paste(link, { [`${PRODUCT}.js`]: inUsd }),
      ['no_price', null],
      'page_gave_no_price',
    );
  });

  // Its block says why the platform's request failed; the page itself was asked for and read.
  it('a page whose price is in another currency, when the platform could not be asked', async () => {
    const usd = ld({ name: TITLE, offers: offer('10.00', 'USD') });
    const got = await paste(PRODUCT, {
      [`${PRODUCT}.js`]: status(429, [['retry-after', '2']]),
      [PRODUCT]: page(`<link rel="preconnect" href="https://cdn.shopify.com">${usd}`),
    });
    expect(got.asked).toEqual(['/products/widget.js', '/products/widget']);
    expectOnlyPasted(got, ['failed', 'rate_limited'], 'page_gave_no_price');
  });
});

// P2-F7-f3 L1: the page was read and its price not taken, and the read ends as the shop's own data
// did. So the heading counts what was tried, and says of no page that it was not read.
describe('the page was read, and the read ends as the shop’s product data did', () => {
  const usd = ld({ name: TITLE, offers: offer('10.00', 'USD') });
  it.each([
    ['403', status(403), 'walled', null],
    ['429', status(429, [['retry-after', '2']]), 'failed', 'rate_limited'],
    ['500', status(500), 'failed', 'server_error'],
    ['nothing', { ...status(200), body: [''] }, 'failed', 'empty'],
    ['a reset', { status: 200, body: [coded('ECONNRESET')] }, 'failed', 'network_error'],
  ] as const)('its data answers %s', async (_, answer, state, failure) => {
    const got = await paste(PRODUCT, {
      [`${PRODUCT}.js`]: answer,
      [PRODUCT]: page(`<link rel="preconnect" href="https://cdn.shopify.com">${usd}`),
    });
    expect(got.asked).toEqual(['/products/widget.js', '/products/widget']);
    expectOnlyPasted(got, [state, failure], 'page_gave_no_price');
    expect(got.readsTitle).toBe('Store pages tried (1)');
  });
});

describe('the page was read and gave a listing', () => {
  it('5: priced, with no title', async () => {
    expectOnlyPasted(
      await paste(LINK, { [LINK]: page(ld({ offers: offer('10.00') })) }),
      ['priced', null],
      'page_has_no_title',
    );
  });

  it('6: priced, with a title that is not plain text', async () => {
    const name = 'Acme Widget site:evil.example';
    expectOnlyPasted(
      await paste(LINK, { [LINK]: page(ld({ name, offers: offer('10.00') })) }),
      ['priced', null],
      'page_title_not_plain',
    );
  });

  it('10: priced, with a plain title: the others are asked, and there is no reason', async () => {
    const got = await paste(LINK, {
      [LINK]: page(ld({ name: TITLE, offers: offer('10.00') })),
    });
    expect(got.read).toEqual(['priced', null]);
    expect(got.plan).not.toHaveProperty('onlyPasted');
    expect(got.notes).toEqual([]);
    expect(got.sentTo).toEqual({ web: 2, catalog: 1, shops: 1 });
  });

  it('priced, with no title, though the shop’s product data gave no price', async () => {
    const got = await paste(PRODUCT, {
      [`${PRODUCT}.js`]: js('CAD', null),
      [PRODUCT]: page(ld({ offers: offer('10.00') })),
    });
    expectOnlyPasted(got, ['priced', null], 'page_has_no_title');
  });

  // P2-F7-f2: the absolute form of a host. No block, coverage entry or store row holds it.
  it.each([
    ['https://shop.example./p/1', LINK],
    ['https://shop.example.:8443/p/1', 'https://shop.example:8443/p/1'],
    // P2-F7-f3 L6: with more than one, which no name has.
    ['https://shop.example../p/1', LINK],
    ['https://shop.example...:8443/p/1', 'https://shop.example:8443/p/1'],
  ])('%s, a host with a trailing dot, is read and recorded without it', async (link, read) => {
    const got = await paste(link, {
      [read]: page(ld({ name: `${TITLE} | shop.example`, offers: offer('10.00') })),
    });
    expect(got.read).toEqual(['priced', null]);
    expect(got.notes).toEqual([]);
    expect(got.sentTo).toEqual({ web: 2, catalog: 1, shops: 1 });
    expect(w.logs).toEqual([]);
    expect(w.coverage(1)).toContainEqual(
      expect.objectContaining({ host: 'shop.example', completed: true, verified: 1 }),
    );
  });

  // Dots that are not at the end of the host are the shop's own.
  it.each(['/p..', '/p../x', '/p/1?u=http%3A%2F%2Fx..%2F'])(
    'dots after the host: %s',
    async (path) => {
      const read = `${SHOP}${path}`;
      const got = await paste(read, {
        [read]: page(ld({ name: TITLE, offers: offer('10.00') })),
      });
      expect(got.asked).toEqual([path]);
      expect(got.read).toEqual(['priced', null]);
    },
  );

  /** The page's read as given, by the scripted reader. */
  const scripted = (step: ReadStep, before: () => void = () => {}) =>
    paste(
      LINK,
      {},
      {
        network: scriptedNetwork({
          dns: { 'shop.example': ['93.184.215.14'] },
          replies: { [LINK]: page('') },
        }).network,
        readListing: (request, readers, context) => w.readListing(request, readers, context),
        before: () => {
          w.reads.set(LINK, [step]);
          before();
        },
      },
    );
  const noCurrency = { currency: 'unknown', sticker: null } as const;

  it.each([
    ['a title no search can hold', '$ € %', 'page_title_not_plain'],
    ['a title that shows nothing', '\u200b \u2060', 'page_has_no_title'],
  ] as const)('priced, with %s', async (_, title, why) => {
    const got = await scripted({ read: { title, sticker: 1_000 } });
    expectOnlyPasted(got, ['priced', null], why);
  });

  it.each([
    ['no title: it gave no price', null, 'page_gave_no_price'],
    ['a title that is not plain', 'Widget site:evil.example', 'page_title_not_plain'],
  ] as const)('in a currency that is not known, with %s', async (_, title, why) => {
    const got = await scripted({ read: { title, ...noCurrency } });
    expectOnlyPasted(got, ['no_price', null], why);
  });

  it('sold out with no price, and no title', async () => {
    const got = await scripted({ read: { title: null, sticker: null, availability: 'out' } });
    expectOnlyPasted(got, ['no_price', null], 'page_gave_no_price');
  });

  // The block's `no_price` is this app's doing here; the page did give one.
  it('priced and not saved, with no title', async () => {
    const got = await scripted({ read: { title: null, sticker: 1_000 } }, () =>
      w.exec(
        `CREATE TEMP TRIGGER no_observation BEFORE INSERT ON price_observation
         BEGIN SELECT RAISE(ABORT, 'scripted'); END`,
      ),
    );
    expect(w.logs.map((r) => r.event)).toContain('read_not_saved');
    expectOnlyPasted(got, ['no_price', null], 'page_has_no_title');
  });
});

it('has a sentence of its own for each reason, and each says that no other store was asked', () => {
  w = new World();
  expect(Object.keys(SENTENCE).sort()).toEqual([...ONLY_PASTED_REASONS].sort());
  expect(new Set(Object.values(SENTENCE)).size).toBe(ONLY_PASTED_REASONS.length);
  for (const text of Object.values(SENTENCE)) expect(text).toContain('No other store was asked');
});
