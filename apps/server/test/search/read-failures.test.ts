// P2-F7: why a store read failed, with the reader ladder, the endpoint readers and the fetcher the
// server runs, over a scripted network (S§5.6 "Progress stream"). lost-work.test.ts has the same
// reasons from a scripted reader.
import {
  CookieJars,
  classifyResponse,
  createFetcher,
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

/** One search of pasted links or hits at the shop; each read's end, and the store's entry. */
async function read(
  paths: readonly string[],
  replies: Record<string, PageReply>,
  options: { robots?: RobotsMode; network?: Error } = {},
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
