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
  page_not_read:
    'The page you pasted was not read, so there was no product name to search for. No other store was asked.',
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
/** A Shopify product's `.js` at a shop that bills in USD. */
const inUsd = json(
  {
    title: TITLE,
    options: ['Title'],
    variants: [
      { id: 1, title: 'Default Title', option1: 'Default Title', price: 1000, available: true },
    ],
  },
  [['set-cookie', 'cart_currency=USD; path=/']],
);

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
  return {
    read: read === undefined ? null : [read.state, read.failure ?? null],
    plan,
    notes: buildBoard({ live, run: null, nowMs: w.clock.ms, time: (iso) => iso }).notes,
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

  it('a currency request that failed, before the page was asked for', async () => {
    const got = await paste(PRODUCT, {
      [`${PRODUCT}.js`]: inUsd,
      [`${PRODUCT}.js?currency=CAD`]: status(429),
    });
    expect(got.asked).not.toContain('/products/widget');
    expectOnlyPasted(got, ['failed', 'rate_limited'], 'page_not_read');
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
