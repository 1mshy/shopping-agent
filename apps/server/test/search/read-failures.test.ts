// P2-F7: why a store read failed, with the reader ladder, the endpoint readers and the fetcher the
// server runs, over a scripted network (S§5.6 "Progress stream"). lost-work.test.ts has the same
// reasons from a scripted reader.
import {
  CookieJars,
  classifyResponse,
  createFetcher,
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
import { World } from './harness.ts';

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

/** One search of pasted links or hits at the shop; each read's end, and the store's entry. */
async function read(
  paths: readonly string[],
  replies: Record<string, PageReply>,
  options: { robots?: RobotsMode; network?: Error; readsPerSearch?: number } = {},
) {
  w = new World();
  const net = scriptedNetwork({
    dns: { 'shop.example': ['93.184.215.14'] },
    replies: Object.fromEntries(Object.entries(replies).map(([k, v]) => [`${SHOP}${k}`, v])),
    ...(options.network ? { failing: { '93.184.215.14': options.network } } : {}),
  });
  const fetcher = createFetcher({
    network: net.network,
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
  const urls = paths.map((p) => `${SHOP}${p}`);
  const svc = w.build({
    fetcher,
    readListing,
    ...(options.readsPerSearch ? { limits: { readsPerSearch: options.readsPerSearch } } : {}),
    endpointReaders: [shopifyReader, wooReader, magentoReader],
    directory: {
      stores: () => [{ storeId: 900, host: 'other.example', marketPrefix: '' }],
      search: async () => ({ state: 'answered', urls }),
    },
    webSearch: null,
  });
  const started = svc.start({ input: 'Widget Pro', origin: 'user' });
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
    asked: net.hops.map((h) => h.url.slice(SHOP.length)),
  };
}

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
