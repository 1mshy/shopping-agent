// Which failure a read stores when its shop had refused an earlier one (P2-S1; S§4.1 last_error,
// S§5.2 "Currency steering"): the real sweep job, readers and fetcher over a scripted network and
// clock. After a wall or a 429 on a `?currency=` request the shop is not steered for 6 hours, and
// the reader hands the outcome met then to every read that needs the currency meanwhile. The sweep
// stored it as that read's own: "the store showed a bot check" for a listing whose one request was
// answered with its product.
import {
  CookieJars,
  classifyResponse,
  createFetcher,
  type HttpNetwork,
  memoryPacingStore,
  memoryPlaybookStore,
} from '@agentic-dasher/fetch';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runSweep, type SweepDeps } from '../../src/sweep/index.ts';
import type { SweepLogRecord } from '../../src/sweep/log.ts';
import { failureCause } from '../../src/sweep/policy.ts';
import { listingState } from '../../src/sweep/state.ts';
import {
  CA,
  Clock,
  checkRow,
  follow,
  insertListing,
  insertStore,
  insertWatch,
  listingRow,
  MIN,
  observationsOf,
  storeRow,
  TempDb,
} from './harness.ts';

const H = 60 * MIN;
const SHOP = 'https://shop.example.com';

let tmp: TempDb;
let clock: Clock;
let logs: SweepLogRecord[];
/** The requests that reached the shop since the last sweep began, without the origin. */
let asked: string[];
/** What a request for the price in CAD is answered; every other request is answered 200. */
let steered: 200 | 403 | 429 | 'not the product';
/** What every request is answered instead, when set. */
let all: 403 | null;
let deps: SweepDeps;
let storeId: number;

beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
  logs = [];
  asked = [];
  steered = 200;
  all = null;
  storeId = insertStore(tmp.db, { host: 'shop.example.com' });
  const network: HttpNetwork = {
    open: () => ({
      lookup: async () => ['93.184.215.14'],
      exchange: async (_address, _port, address) => {
        const url = new URL(address);
        asked.push(`${url.pathname}${url.search}`);
        const currency = url.searchParams.get('currency') ?? 'USD';
        const cad = currency === 'CAD' ? steered : 200;
        const status = all ?? (cad === 'not the product' ? 200 : cad);
        const variants = [{ id: 1, title: 'Default Title', price: 20_000, available: true }];
        const body =
          status === 200 && cad !== 'not the product'
            ? JSON.stringify({ title: 'Widget', variants })
            : `<html><body><p>${'The shop does not answer this request. '.repeat(10)}</p></body></html>`;
        const headers: [string, string][] =
          status === 200
            ? [
                ['content-type', 'application/json'],
                ['set-cookie', `cart_currency=${currency}; path=/`],
              ]
            : [['content-type', 'text/html']];
        return {
          status,
          headers,
          location: undefined,
          contentLength: null,
          body: (async function* () {
            yield new TextEncoder().encode(body);
          })(),
        };
      },
    }),
  };
  deps = {
    db: tmp.db,
    now: clock.now,
    market: () => CA,
    logger: (r) => logs.push(r),
    fetcher: createFetcher({
      network,
      jars: new CookieJars(),
      classify: classifyResponse,
      pacing: memoryPacingStore(),
      playbook: memoryPlaybookStore(),
      robotsMode: () => 'ignore',
      now: clock.now,
      random: () => 0.5,
      sleep: async (ms) => clock.advance(ms),
    }),
  };
});
afterEach(() => tmp.dispose());

function tracked(name: string): number {
  const url = `${SHOP}/products/${name}`;
  const id = insertListing(tmp.db, clock, { storeId, url, currency: 'CAD' });
  follow(tmp.db, insertWatch(tmp.db, clock), id);
  return id;
}

/** The next sweep that finds `id` due: what it asked, and its counts by outcome that are not 0. */
async function sweep(id: number) {
  clock.ms = Math.max(clock.ms, Date.parse(checkRow(tmp.db, id)?.nextCheckAt ?? ''));
  asked = [];
  const started = clock.ms;
  const { outcomes } = await runSweep(deps, { concurrency: 1 });
  const counted = Object.fromEntries(Object.entries(outcomes).filter(([, n]) => n > 0));
  return { started, counted };
}

describe.each([
  ['a wall', 403, 'wall'],
  ['a 429', 429, 'rate_limited'],
] as const)('%s met by a request for the price in CAD', (_, status, cause) => {
  it('is the cause of the read whose request met it, and of no later read that sent none', async () => {
    const a = tracked('a');
    steered = status;
    expect((await sweep(a)).counted).toEqual({ [cause]: 1 });
    expect(asked).toEqual(['/products/a.js', '/products/a.js?currency=CAD']);
    expect(checkRow(tmp.db, a)?.lastError).toBe(cause);
    expect(storeRow(tmp.db, storeId)?.lastError).toBe(cause);

    // Another listing of the shop, then the first one again: each asks only its product, gets it,
    // and is held back from asking for CAD.
    clock.advance(2 * MIN);
    const b = tracked('b');
    for (const [id, path, errors] of [
      [b, '/products/b.js', 1],
      [a, '/products/a.js', 2],
    ] as const) {
      logs.length = 0;
      const { started, counted } = await sweep(id);
      expect(asked).toEqual([path]);
      expect(counted).toEqual({ refused_by_policy: 1 });
      expect(storeRow(tmp.db, storeId)?.lastError).toBe('refused_by_policy');
      // Still a failed read (S§5.2), counted and backed off like any other.
      expect(listingRow(tmp.db, id)?.consecutiveErrors).toBe(errors);
      expect(checkRow(tmp.db, id)).toMatchObject({
        lastError: 'refused_by_policy',
        nextCheckAt: new Date(clock.ms + (errors === 1 ? 30 * MIN : H)).toISOString(),
        goneSince: null,
      });
      expect(clock.ms - started).toBeLessThan(MIN);
      expect(observationsOf(tmp.db, id)).toHaveLength(0);
      // The log keeps what the reader said, the earlier outcome and the held request among it.
      expect(logs.find((l) => l.event === 'failed_read')).toMatchObject({
        cause: 'refused_by_policy',
        fetch: { kind: cause },
        detail: expect.stringContaining('not asked'),
      });
    }
  });

  it('is the cause again once the shop is asked again and refuses again', async () => {
    const a = tracked('a');
    steered = status;
    await sweep(a);
    const seen: [string, string | null | undefined][] = [];
    for (let i = 0; i < 4; i++) {
      await sweep(a);
      seen.push([asked.at(-1) ?? '', checkRow(tmp.db, a)?.lastError]);
    }
    expect(seen).toEqual([
      ['/products/a.js', 'refused_by_policy'],
      ['/products/a.js', 'refused_by_policy'],
      ['/products/a.js', 'refused_by_policy'],
      // 7.5 h after the first: the 6 hours are over.
      ['/products/a.js?currency=CAD', cause],
    ]);
  });
});

it('a kept price is stale while a listing is held back, and current once CAD is given again', async () => {
  const [a, b] = [tracked('a'), tracked('b')];
  await sweep(b);
  expect(listingState(tmp.db, a)?.shown.freshness).toBe('current');
  steered = 403;
  await sweep(b);
  expect(listingState(tmp.db, a)?.lastError).toBe('wall');
  expect(listingState(tmp.db, b)).toMatchObject({
    lastError: 'refused_by_policy',
    shown: { freshness: 'stale', price: { amountMinor: 20_000, currency: 'CAD' } },
  });
  steered = 200;
  clock.advance(7 * H);
  await sweep(b);
  expect(listingState(tmp.db, b)).toMatchObject({
    lastError: null,
    shown: { freshness: 'current' },
  });
});

it('a shop that walls every request: the read’s own wall is its cause', async () => {
  const a = tracked('a');
  all = 403;
  expect((await sweep(a)).counted).toEqual({ wall: 1 });
  expect(asked).toEqual(['/products/a.js', '/products/a']);
  expect(checkRow(tmp.db, a)?.lastError).toBe('wall');
});

it('a request for CAD answered 200 with something else stays `empty`, as S§5.2 asks', async () => {
  const a = tracked('a');
  steered = 'not the product';
  expect((await sweep(a)).counted).toEqual({ empty: 1 });
  expect(asked).toEqual(['/products/a.js', '/products/a.js?currency=CAD']);
});

it('failureCause tells a read’s own answer from an equal one of another read', () => {
  const wall = () => ({ kind: 'wall', rung: 'api', vendor: null, mode: 'access_denied' }) as const;
  const failed = (fetch: ReturnType<typeof wall> | null) =>
    ({
      kind: 'failed',
      reason: 'fetch_failed',
      detail: '',
      fetch,
      methods: [],
      candidates: [],
    }) as const;
  const own = wall();
  expect(failureCause(failed(own), [{ kind: 'ok', rung: 'api' }, own])).toBe('wall');
  expect(failureCause(failed(own), [wall()])).toBe('refused_by_policy');
  expect(failureCause(failed(null), [])).toBe('network_error');
});
