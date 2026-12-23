// P2-F7: why a store read failed, with the reader ladder, the endpoint readers and the fetcher the
// server runs, over a scripted network (S§5.6 "Progress stream"). lost-work.test.ts has the same
// reasons from a scripted reader.
import {
  CookieJars,
  classifyResponse,
  createFetcher,
  type Fetcher,
  type HttpNetwork,
  memoryPacingStore,
  memoryPlaybookStore,
  type RobotsMode,
} from '@agentic-dasher/fetch';
import { CoverageRecord, foldStream } from '@agentic-dasher/shared';
import { magentoReader, readListing, shopifyReader, wooReader } from '@agentic-dasher/sources';
import { afterEach, describe, expect, it } from 'vitest';
import {
  coded,
  type PageReply,
  scriptedNetwork,
} from '../../../../packages/fetch/test/page/net.ts';
import { nodeTimers } from '../../src/scheduler/time.ts';
import { SEC, World } from './harness.ts';

const SHOP = 'https://shop.example';
const reply = (status: number, headers: [string, string][] = []): PageReply => ({
  status,
  headers: [['content-type', 'text/html'], ...headers],
  body: [
    `<html><body><p>${'An answer of the shop with words in it. '.repeat(40)}</p></body></html>`,
  ],
});

let w: World;
afterEach(() => w.dispose());

/** A Shopify product's `.js` as a shop that bills in USD answers it. */
const inUsd: PageReply = {
  status: 200,
  headers: [
    ['content-type', 'application/json'],
    ['set-cookie', 'cart_currency=USD; path=/'],
  ],
  body: [
    JSON.stringify({
      title: 'Widget Pro',
      options: ['Title'],
      variants: [
        { id: 1, title: 'Default Title', option1: 'Default Title', price: 1000, available: true },
      ],
    }),
  ],
};

interface Options {
  readonly robots?: RobotsMode;
  readonly network?: Error;
  readonly readsPerSearch?: number;
  readonly deadlineMs?: number;
  /** How long an answer takes, by path (fake time). */
  readonly after?: Readonly<Record<string, number>>;
  /** A path whose request throws, before anything is sent. */
  readonly throws?: string;
}

/** The shop, over which several searches can run; its replies may change between them. */
function open(replies: Record<string, PageReply>, options: Options = {}) {
  w = new World();
  const net = scriptedNetwork({
    dns: { 'shop.example': ['93.184.215.14'] },
    get replies() {
      return Object.fromEntries(Object.entries(replies).map(([k, v]) => [`${SHOP}${k}`, v]));
    },
    ...(options.network ? { failing: { '93.184.215.14': options.network } } : {}),
  });
  const network: HttpNetwork = {
    open(context) {
      const { lookup, exchange } = net.network.open(context);
      return {
        lookup,
        async exchange(address, port, url) {
          const delayMs = options.after?.[url.slice(SHOP.length)];
          if (delayMs !== undefined) await w.wait({ delayMs });
          return exchange(address, port, url);
        },
      };
    },
  };
  const real = createFetcher({
    network,
    jars: new CookieJars(),
    classify: classifyResponse,
    pacing: memoryPacingStore(),
    playbook: memoryPlaybookStore(),
    robotsMode: () => options.robots ?? 'ignore',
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
  const fetcher: Fetcher = {
    async get(request) {
      if (request.url === `${SHOP}${options.throws}`) throw new Error('scripted');
      return real.get(request);
    },
  };
  let urls: string[] = [];
  const svc = w.build({
    fetcher,
    readListing,
    limits: {
      ...(options.readsPerSearch ? { readsPerSearch: options.readsPerSearch } : {}),
      ...(options.deadlineMs ? { deadlineMs: options.deadlineMs } : {}),
    },
    endpointReaders: [shopifyReader, wooReader, magentoReader],
    directory: {
      stores: () => [{ storeId: 900, host: 'other.example', marketPrefix: '' }],
      search: async () => ({ state: 'answered', urls }),
    },
    webSearch: null,
  });
  /** One search of pasted links or hits at the shop; each read's end, and the store's entry. */
  return async (paths: readonly string[], input = 'Widget Pro') => {
    urls = paths.map((p) => `${SHOP}${p}`);
    const before = net.hops.length;
    const started = svc.start({ input, origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    const folded = foldStream(w.events(started.searchRunId));
    if (!folded.ok) throw new Error(folded.error);
    const record = CoverageRecord.parse(w.run(started.searchRunId)?.coverage);
    const store = record.sources.find((s) => s.kind === 'store' && s.host === 'shop.example');
    return {
      ended: folded.blocks.flatMap((b) =>
        b.type === 'store_read' ? [[b.state, b.failure ?? null]] : [],
      ),
      reasons: store?.kind === 'store' ? store.readFailures : null,
      walled: store?.walled,
      onlyPasted: folded.blocks.flatMap((b) => (b.type === 'plan' ? [b.onlyPasted] : []))[0],
      asked: net.hops.slice(before).map((h) => h.url.slice(SHOP.length)),
    };
  };
}

const read = (
  paths: readonly string[],
  replies: Record<string, PageReply>,
  options: Options = {},
) => open(replies, options)(paths);

describe('why a page was not had', () => {
  // A path no endpoint reader takes, so the page is the read's one request.
  const PAGE = '/p/widget-pro';

  it.each([
    [400, 'http_error'],
    [405, 'http_error'],
    [406, 'http_error'],
    [418, 'http_error'],
    [422, 'http_error'],
    [451, 'http_error'],
    // Answered, with a redirect that names no address: a status like any other.
    [302, 'http_error'],
    [500, 'server_error'],
    [503, 'server_error'],
    [404, 'not_found'],
    [410, 'not_found'],
    [401, 'login_required'],
    [402, 'payment_required'],
    [429, 'rate_limited'],
  ])('M1: a page that answers %i ends failed, %s', async (status, reason) => {
    const { ended, reasons } = await read([PAGE], { [PAGE]: reply(status) });
    expect(ended).toEqual([['failed', reason]]);
    expect(reasons).toEqual([reason]);
  });

  it('M1: a page that redirects without end was answered, every time', async () => {
    const { ended } = await read([PAGE], { [PAGE]: reply(302, [['location', PAGE]]) });
    expect(ended).toEqual([['failed', 'http_error']]);
  });

  it('M1: a connection reset got no answer', async () => {
    const { ended } = await read([PAGE], {}, { network: coded('ECONNRESET') });
    expect(ended).toEqual([['failed', 'network_error']]);
  });
});

describe('M2: a shop that answers 429 to a first request of a read', () => {
  const PRODUCT = '/products/widget-pro';
  const limited = (retryAfter?: string) =>
    reply(429, retryAfter === undefined ? [] : [['retry-after', retryAfter]]);

  it('is the reason, though the page was then refused by our own pacing', async () => {
    const { ended, reasons, asked } = await read([PRODUCT], {
      [`${PRODUCT}.js`]: limited(),
      [PRODUCT]: reply(200),
    });
    // The page was never asked for: the pause the shop's answer set refused it.
    expect(asked).toEqual([`${PRODUCT}.js`]);
    expect(ended).toEqual([['failed', 'rate_limited']]);
    expect(reasons).toEqual(['rate_limited']);
  });

  it('is not the reason of another read, which the pause refused with no answer of its own', async () => {
    const { ended, reasons, asked } = await read([PRODUCT, '/p/other'], {
      [`${PRODUCT}.js`]: limited(),
    });
    expect(asked).toEqual([`${PRODUCT}.js`]);
    expect(ended).toEqual([
      ['failed', 'rate_limited'],
      ['failed', 'refused_by_policy'],
    ]);
    expect(reasons).toEqual(['rate_limited', 'refused_by_policy']);
  });

  it('is not the reason when the page was asked for after a short pause, and answered', async () => {
    const { ended, asked } = await read([PRODUCT], {
      [`${PRODUCT}.js`]: limited('2'),
      [PRODUCT]: reply(451),
    });
    expect(asked).toEqual([`${PRODUCT}.js`, PRODUCT]);
    expect(ended).toEqual([['failed', 'http_error']]);
  });

  it('is the reason when it was robots.txt, asked for by this read, that got the 429', async () => {
    const { ended, asked } = await read(
      ['/p/widget-pro'],
      { '/robots.txt': limited() },
      { robots: 'report' },
    );
    expect(asked).toEqual(['/robots.txt']);
    expect(ended).toEqual([['failed', 'rate_limited']]);
  });

  it('is not the reason of another read, refused by the pause that robots.txt’s 429 set', async () => {
    const { ended, asked } = await read(
      ['/p/one', '/p/two'],
      { '/robots.txt': limited() },
      { robots: 'report' },
    );
    expect(asked).toEqual(['/robots.txt']);
    expect(ended).toEqual([
      ['failed', 'rate_limited'],
      ['failed', 'refused_by_policy'],
    ]);
  });

  it('is not the reason when what refused the page was no pause', async () => {
    const { ended } = await read([PRODUCT], {
      [`${PRODUCT}.js`]: limited('2'),
      [PRODUCT]: reply(302, [['location', 'http://127.0.0.1/']]),
    });
    expect(ended).toEqual([['failed', 'refused_by_policy']]);
  });

  it('a refusal of ours that is no pause stays ours', async () => {
    const { ended } = await read(['/p/widget-pro'], {
      '/p/widget-pro': reply(302, [['location', 'http://127.0.0.1/']]),
    });
    expect(ended).toEqual([['failed', 'refused_by_policy']]);
  });
});

describe('P2-F7-f1 L1: a pause or a back-off that is not of this read’s own 429', () => {
  const limited = (retryAfter?: string) =>
    reply(429, retryAfter === undefined ? [] : [['retry-after', retryAfter]]);

  it.each([
    ['a pause that would have let the page through', '1'],
    ['a pause that would have refused the page too', undefined],
  ])('an earlier wall closed the page, whatever the 429 asked for: %s', async (_, retryAfter) => {
    const { ended, reasons, asked } = await read(['/p/one', '/products/two'], {
      '/p/one': reply(403),
      '/products/two.js': limited(retryAfter),
      '/products/two': reply(451),
    });
    expect(asked).toEqual(['/p/one', '/products/two.js']);
    expect(ended).toEqual([
      ['walled', null],
      ['failed', 'refused_by_policy'],
    ]);
    expect(reasons).toEqual(['refused_by_policy']);
  });

  it('another read’s 429 closed the page, after this read’s own short pause', async () => {
    const { ended, asked } = await read(['/products/one', '/products/two'], {
      '/products/one.js': limited('2'),
      '/products/two.js': limited(),
    });
    expect(asked).toEqual(['/products/one.js', '/products/two.js']);
    expect(ended).toEqual([
      ['failed', 'refused_by_policy'],
      ['failed', 'rate_limited'],
    ]);
  });

  it('a currency request another read’s 429 backed off was not asked by this one', async () => {
    const { ended, asked } = await read(
      ['/products/one', '/products/two'],
      {
        '/products/one.js': inUsd,
        '/products/one.js?currency=CAD': limited('2'),
        '/products/two.js': inUsd,
      },
      { readsPerSearch: 1 },
    );
    expect(asked.filter((url) => url.includes('currency'))).toEqual([
      '/products/one.js?currency=CAD',
    ]);
    expect(ended).toEqual([
      ['failed', 'rate_limited'],
      ['failed', 'refused_by_policy'],
    ]);
  });
});

describe('P2-F7-f2: whose answer it was', () => {
  const limited = (retryAfter?: string) =>
    reply(429, retryAfter === undefined ? [] : [['retry-after', retryAfter]]);
  const CURRENCY = '/products/one.js?currency=CAD';
  const HOUR = 3_600 * SEC;

  it('M3: a wall on one read’s currency request is not the next read’s', async () => {
    const replies: Record<string, PageReply> = {
      '/products/one.js': inUsd,
      [CURRENCY]: reply(403),
      '/products/two.js': inUsd,
      '/products/three.js': inUsd,
    };
    const search = open(replies, { readsPerSearch: 1 });
    const first = await search(['/products/one', '/products/two']);
    expect(first.asked).toEqual(['/products/one.js', CURRENCY, '/products/two.js']);
    expect(first.ended).toEqual([
      ['walled', null],
      ['failed', 'refused_by_policy'],
    ]);
    expect(first).toMatchObject({ reasons: ['refused_by_policy'], walled: true });
    // The back-off lasts six hours: another search, an hour later, meets no wall of its own.
    await w.advance(HOUR);
    const second = await search(['/products/three']);
    expect(second.asked).toEqual(['/products/three.js']);
    expect(second.ended).toEqual([['failed', 'refused_by_policy']]);
    expect(second).toMatchObject({ reasons: ['refused_by_policy'], walled: false });
    // M1: pasted, its product data was read too, though nothing more was asked.
    const pasted = await search([], `${SHOP}/products/three`);
    expect(pasted.asked).toEqual(['/products/three.js']);
    expect(pasted).toMatchObject({
      ended: [['failed', 'refused_by_policy']],
      onlyPasted: 'page_gave_no_price',
    });
    // Once it is over the shop is asked again, and that wall is this read's.
    await w.advance(6 * HOUR);
    replies['/products/three.js?currency=CAD'] = reply(403);
    const third = await search(['/products/three']);
    expect(third).toMatchObject({ ended: [['walled', null]], walled: true });
  });

  it.each([
    ['the page', '/p/one', { '/p/one': reply(403) }],
    [
      'the shop’s product data, and then the page',
      '/products/one',
      { '/products/one.js': reply(403), '/products/one': reply(403) },
    ],
    [
      'the currency request',
      '/products/one',
      { '/products/one.js': inUsd, [CURRENCY]: reply(403) },
    ],
  ])('M3: a wall that %s met is the read’s own', async (_, path, replies) => {
    expect(await read([path], replies)).toMatchObject({
      ended: [['walled', null]],
      reasons: undefined,
      walled: true,
    });
  });

  it.each([
    ['L2: another read’s 429', limited('2'), ['failed', 'rate_limited'], limited('1')],
    ['M3: another read’s wall', reply(403), ['walled', null], reply(403)],
  ])(
    '%s is not this one’s, though its own robots.txt answered one',
    async (_, first, ends, robots) => {
      const replies: Record<string, PageReply> = {
        '/robots.txt': reply(500),
        '/products/one.js': inUsd,
        [CURRENCY]: first,
        '/products/two.js': inUsd,
      };
      const search = open(replies, { robots: 'report' });
      expect((await search(['/products/one'])).ended).toEqual([ends]);
      // The robots.txt answer is kept for a while; the steering back-off, longer.
      await w.advance(20 * 60 * SEC);
      replies['/robots.txt'] = robots;
      const { asked, ended } = await search(['/products/two']);
      expect(asked).toEqual(['/robots.txt', '/products/two.js']);
      expect(ended).toEqual([['failed', 'refused_by_policy']]);
    },
  );

  // The search has 40 s; the pacing's gap after a first request is 2,688 ms here.
  it.each([3, 6])(
    'L3: a back-off that refuses a page %i ms before the deadline is no lack of time',
    async (ms) => {
      const { ended, asked } = await read(
        ['/p/zero', '/products/one'],
        { '/p/zero': reply(403), '/products/one.js': reply(404) },
        { readsPerSearch: 1, after: { '/products/one.js': 40 * SEC - 2_688 - ms } },
      );
      expect(asked).toEqual(['/p/zero', '/products/one.js']);
      expect(ended).toEqual([
        ['walled', null],
        ['failed', 'refused_by_policy'],
      ]);
    },
  );

  it.each([3, 6])(
    'L3: nor is the pause of the read’s own 429, answered %i ms before the deadline',
    async (ms) => {
      const { ended, asked } = await read(
        ['/products/one'],
        { '/products/one.js': limited() },
        { after: { '/products/one.js': 40 * SEC - ms } },
      );
      expect(asked).toEqual(['/products/one.js']);
      expect(ended).toEqual([['failed', 'rate_limited']]);
    },
  );

  it('a pause of the read’s own 429 that ends as the search does refuses the page too', async () => {
    const { ended, asked } = await read(['/products/one'], { '/products/one.js': limited('40') });
    expect(asked).toEqual(['/products/one.js']);
    expect(ended).toEqual([['failed', 'rate_limited']]);
  });

  it('L3: a read whose turn at its host does not come in time is still cut', async () => {
    // The gap after the first request lasts past this search's deadline.
    const { ended, asked } = await read(
      ['/p/one', '/p/two'],
      { '/p/one': reply(404) },
      { deadlineMs: SEC, after: { '/p/one': SEC - 3 } },
    );
    expect(asked).toEqual(['/p/one']);
    expect(ended).toEqual([
      ['failed', 'not_found'],
      ['cut', null],
    ]);
  });

  it('M2: an error of this app in place of a request is not the shop’s connection', async () => {
    const { ended, asked } = await read(
      ['/products/one'],
      { '/products/one.js': inUsd },
      { throws: CURRENCY },
    );
    expect(asked).toEqual(['/products/one.js']);
    expect(ended).toEqual([['failed', 'reader_error']]);
  });

  it('M2: every way not to reach a shop, or to lose it, is one reason', async () => {
    for (const network of ['ENOTFOUND', 'ECONNREFUSED', 'ERR_PROXY', 'ERR_TRANSPORT']) {
      const { ended } = await read(['/p/one'], {}, { network: coded(network) });
      expect(ended, network).toEqual([['failed', 'network_error']]);
      w.dispose();
    }
    w = new World();
  });
});

describe('P2-F7-f1 M2: real timers, the first request of a shop hangs', () => {
  /** Every request hangs until its deadline or its abort, as the HTTP engine ends one. */
  const hanging: HttpNetwork = {
    open: ({ deadline, signal }) => ({
      lookup: async () => ['93.184.215.14'],
      exchange: () =>
        new Promise<never>((_, reject) => {
          const timer = setTimeout(() => reject(coded('ETIMEDOUT')), deadline - Date.now());
          signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(coded('ABORT_ERR'));
          });
        }),
    }),
  };

  async function twoLinks(deadlineMs: number): Promise<string[]> {
    const world = new World();
    try {
      const fetcher = createFetcher({
        network: hanging,
        jars: new CookieJars(),
        classify: classifyResponse,
        pacing: memoryPacingStore(),
        playbook: memoryPlaybookStore(),
        robotsMode: () => 'ignore',
      });
      const svc = world.build({
        now: Date.now,
        timers: nodeTimers,
        limits: { deadlineMs },
        fetcher,
        readListing,
        endpointReaders: [shopifyReader, wooReader, magentoReader],
        webSearch: null,
        directory: {
          stores: () => [{ storeId: 900, host: 'other.example', marketPrefix: '' }],
          search: async () => ({ state: 'answered', urls: [`${SHOP}/p/one`, `${SHOP}/p/two`] }),
        },
      });
      const started = svc.start({ input: 'Widget Pro', origin: 'user' });
      if (!started.ok) throw new Error('not started');
      // The search's own timers do not hold the process open.
      const hold = setInterval(() => {}, 50);
      await svc.settled(started.searchRunId);
      clearInterval(hold);
      const folded = foldStream(world.events(started.searchRunId));
      if (!folded.ok) throw new Error(folded.error);
      return folded.blocks.flatMap((b) =>
        b.type === 'store_read' ? [`${b.state}/${b.failure ?? '-'}`] : [],
      );
    } finally {
      world.dispose();
    }
  }

  it.each([
    [120, 40],
    [1_000, 20],
  ])(
    'both reads are cut at a deadline of %i ms, in each of %i searches',
    async (ms, n) => {
      w = new World();
      const all = await Promise.all(
        Array.from({ length: n }, async (_, i) => {
          await new Promise((resolve) => setTimeout(resolve, i * 23));
          return twoLinks(ms);
        }),
      );
      const counts: Record<string, number> = {};
      for (const ended of all) counts[ended.join(' ')] = (counts[ended.join(' ')] ?? 0) + 1;
      expect(counts).toEqual({ 'cut/- cut/-': n });
    },
    60_000,
  );
});
