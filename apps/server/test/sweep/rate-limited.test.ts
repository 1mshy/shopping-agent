// A shop that answers 429, through the sweep on its own schedule (P2-S3; S§5.1 Pacing, S§5.8
// "Per-listing scheduling"): the real job, readers, fetcher and pacing over a scripted network and
// clock. The fault these tests hold down: a check whose own request was answered 429 was taken for
// one refused before it was sent, because the pause that 429 began refused its next request. It was
// put off to the end of that pause with nothing counted, so a shop that gives no Retry-After was
// asked every minute (1,434 requests a day) and the last price stayed shown as current.
import { schema } from '@agentic-dasher/db';
import {
  CookieJars,
  classifyResponse,
  createFetcher,
  type HttpNetwork,
  memoryPacingStore,
  memoryPlaybookStore,
} from '@agentic-dasher/fetch';
import { asc } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ReadListingFn } from '../../src/sweep/check.ts';
import { runSweep, type SweepDeps } from '../../src/sweep/index.ts';
import type { SweepLogRecord } from '../../src/sweep/log.ts';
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
/** The requests that reached the shop, and what it answered each. */
let asked: { at: number; path: string; status: number }[];
/** What the shop answers now: a status, for a 429 its Retry-After, and another for its pages. */
let shop: { status: 200 | 404 | 429; retryAfter?: string; page?: 404 };
let deps: SweepDeps;
let storeId: number;

beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
  logs = [];
  asked = [];
  shop = { status: 200 };
  storeId = insertStore(tmp.db, { host: 'shop.example.com' });
  const network: HttpNetwork = {
    open: () => ({
      lookup: async () => ['93.184.215.14'],
      exchange: async (_address, _port, url) => {
        const path = new URL(url).pathname;
        const status = path.endsWith('.js') ? shop.status : (shop.page ?? shop.status);
        asked.push({ at: clock.ms, path, status });
        const ok = status === 200;
        const body = ok
          ? JSON.stringify({
              title: 'Widget',
              variants: [{ id: 1, title: 'Default Title', price: 20_000, available: true }],
            })
          : `<html><body><p>${'Too many requests, please slow down. '.repeat(10)}</p></body></html>`;
        const headers: [string, string][] = [
          ['content-type', ok ? 'application/json' : 'text/html'],
          ...(ok ? [['set-cookie', 'cart_currency=CAD; path=/'] as [string, string]] : []),
          ...(shop.retryAfter ? [['retry-after', shop.retryAfter] as [string, string]] : []),
        ];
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
  const id = insertListing(tmp.db, clock, {
    storeId,
    url: `${SHOP}/products/${name}`,
    currency: 'CAD',
  });
  follow(tmp.db, insertWatch(tmp.db, clock), id);
  return id;
}

/** Runs the sweep job at each minute a listing is due, until `end`. */
async function until(end: number): Promise<void> {
  for (;;) {
    const lc = schema.listingCheck;
    const soonest = tmp.db.orm
      .select({ at: lc.nextCheckAt })
      .from(lc)
      .orderBy(asc(lc.nextCheckAt))
      .get();
    const due = Math.ceil(Math.max(Date.parse(soonest?.at ?? ''), clock.ms + 1) / MIN) * MIN;
    if (due >= end) break;
    clock.ms = due;
    await runSweep(deps, { concurrency: 1 });
  }
  clock.ms = Math.max(clock.ms, end);
}

const nextIn = (id: number, from: number) =>
  (Date.parse(checkRow(tmp.db, id)?.nextCheckAt ?? '') - from) / MIN;
const shown = (id: number) => listingState(tmp.db, id)?.shown.freshness;

/** The listing is read once, then the shop starts to answer 429, and its next check is made. */
async function limited(id: number, retryAfter?: string): Promise<number> {
  await runSweep(deps, { concurrency: 1 });
  expect(shown(id)).toBe('current');
  shop = { status: 429, ...(retryAfter === undefined ? {} : { retryAfter }) };
  const before = asked.length;
  clock.ms = Date.parse(checkRow(tmp.db, id)?.nextCheckAt ?? '');
  const at = clock.ms;
  await runSweep(deps, { concurrency: 1 });
  expect(asked.length).toBeGreaterThan(before);
  return at;
}

describe('a shop that answers 429', () => {
  it('with no Retry-After, is a failed read of the listing: counted, dated, its price no longer current', async () => {
    const id = tracked('a');
    const at = await limited(id);
    expect(asked.map((r) => [r.path, r.status])).toEqual([
      ['/products/a.js', 200],
      ['/products/a.js', 429],
    ]);
    const when = new Date(at).toISOString();
    expect(checkRow(tmp.db, id)).toMatchObject({
      lastError: 'rate_limited',
      firstErrorAt: when,
      lastReadAt: when,
      nextCheckAt: new Date(at + 30 * MIN).toISOString(),
    });
    expect(listingRow(tmp.db, id)?.consecutiveErrors).toBe(1);
    expect(storeRow(tmp.db, storeId)).toMatchObject({
      consecutiveErrors: 1,
      lastError: 'rate_limited',
    });
    // The kept price is the last one read, and says it is not from the latest read (S§2.10).
    expect(shown(id)).toBe('stale');
    expect(observationsOf(tmp.db, id).map((o) => o.sticker)).toEqual([20_000]);
    // The log names the shop's answer, and that the page was refused only after it.
    expect(logs.find((l) => l.event === 'failed_read')).toMatchObject({
      cause: 'rate_limited',
      fetch: { kind: 'rate_limited', rung: 'api', retryAfterMs: null },
      detail: expect.stringContaining('answered 429'),
    });
    expect(logs.filter((l) => l.event === 'deferred_read')).toHaveLength(0);
  });

  /** The hours after `at` at which the shop was asked and answered 429. */
  const askedAfter = (at: number) =>
    asked.filter((r) => r.status === 429).map((r) => (r.at - at) / H);

  it.each([
    ['none', undefined],
    ['garbage', 'soon'],
    // The page was asked at once, or after the 5 s, by the same check (P2-S4): two requests a check.
    ['0 seconds', '0'],
    ['5 seconds', '5'],
    ['10 minutes', '600'],
  ])(
    'all day (Retry-After: %s), is asked on the failed-read schedule, not at each opening',
    async (_, retryAfter) => {
      const id = tracked('a');
      const at = await limited(id, retryAfter);
      await until(at + 24 * H);
      // 30 min, 1 h, 2 h, 4 h, then every 6 h (S§5.8).
      expect(askedAfter(at)).toEqual([0, 0.5, 1.5, 3.5, 7.5, 13.5, 19.5]);
      expect(listingRow(tmp.db, id)?.consecutiveErrors).toBe(7);
      expect(shown(id)).toBe('stale');
    },
  );

  it('that answers again, is read again when the back-off says', async () => {
    const id = tracked('a');
    const at = await limited(id);
    shop = { status: 200 };
    await until(at + H);
    expect(asked.at(-1)).toMatchObject({ at: at + 30 * MIN, status: 200 });
    expect(checkRow(tmp.db, id)).toMatchObject({ lastError: null, firstErrorAt: null });
    expect(listingRow(tmp.db, id)?.consecutiveErrors).toBe(0);
    expect(shown(id)).toBe('current');
  });

  // An hour is the longest a Retry-After closes a host (S§5.1 Pacing), so it moves only the first
  // of the back-off's steps.
  it.each([
    ['2 hours', '7200'],
    ['3 days', '259200'],
  ])(
    'and asks for %s, holds the listing for an hour, then the failed-read schedule',
    async (_, retryAfter) => {
      const id = tracked('a');
      const at = await limited(id, retryAfter);
      expect(nextIn(id, at)).toBe(60);
      await until(at + 24 * H);
      expect(askedAfter(at)).toEqual([0, 1, 2, 4, 8, 14, 20]);
      shop = { status: 200 };
      // Six hours after the seventh failed read at the latest.
      await until(at + 26 * H + MIN);
      expect(asked.at(-1)).toMatchObject({ at: at + 26 * H, status: 200 });
      expect(shown(id)).toBe('current');
    },
  );

  it('is not asked for another listing inside the pause: that one is put off, not failed, and fails by its own 429', async () => {
    const [a, b, c] = [tracked('a'), tracked('b'), tracked('c')];
    await runSweep(deps, { concurrency: 1 });
    // All three due at one minute (their first reads ended seconds apart, by the host's pacing).
    const due = [a, b, c].map((id) => Date.parse(checkRow(tmp.db, id)?.nextCheckAt ?? ''));
    clock.ms = Math.ceil(Math.max(...due) / MIN) * MIN;
    const read = checkRow(tmp.db, b)?.lastReadAt;
    shop = { status: 429, retryAfter: '600' };
    asked = [];
    const at = clock.ms;
    await runSweep(deps, { concurrency: 1 });
    expect(asked.map((r) => r.path)).toEqual(['/products/a.js']);
    for (const id of [b, c]) {
      // No request was made for it: only its next check moves, to when the host opens.
      expect(listingRow(tmp.db, id)?.consecutiveErrors).toBe(0);
      expect(checkRow(tmp.db, id)?.lastError).toBeNull();
      expect(nextIn(id, at)).toBe(10);
    }
    expect(checkRow(tmp.db, b)?.lastReadAt).toBe(read);
    await until(at + 21 * MIN);
    expect(asked.map((r) => [r.path, (r.at - at) / MIN])).toEqual([
      ['/products/a.js', 0],
      ['/products/b.js', 10],
      ['/products/c.js', 20],
    ]);
    for (const id of [a, b, c]) {
      expect(listingRow(tmp.db, id)?.consecutiveErrors).toBe(1);
      expect(checkRow(tmp.db, id)?.lastError).toBe('rate_limited');
      expect(shown(id)).toBe('stale');
    }
  });

  it('for its product endpoint, then 404 for the page asked after the wait, is a page not found', async () => {
    const id = tracked('a');
    await runSweep(deps, { concurrency: 1 });
    shop = { status: 429, retryAfter: '2', page: 404 };
    clock.advance(30 * MIN);
    // A check's 429 closes the host for a minute at least (S§5.1), longer than its own deadline.
    await runSweep({ ...deps, checkDeadlineMs: 2 * MIN }, { concurrency: 1 });
    expect(asked.slice(-2).map((r) => [r.path, r.status])).toEqual([
      ['/products/a.js', 429],
      ['/products/a', 404],
    ]);
    // The read ended by what the page answered, not by the 429 before it.
    expect(checkRow(tmp.db, id)).toMatchObject({ lastError: 'not_found', goneReads: 1 });
  });

  it('to a steering request, whose pause then refuses the page, is a failed read too', async () => {
    const id = tracked('a');
    shop = { status: 429 };
    const read: ReadListingFn = async (request, _readers, context) => {
      await context.get({ url: `${request.url}.js?currency=CAD`, rung: 'api', optional: true });
      const page = await context.get({ url: request.url, rung: 'http' });
      expect(page.outcome).toMatchObject({ kind: 'refused_by_policy', reason: 'host_limit' });
      return {
        kind: 'failed',
        reason: 'fetch_failed',
        detail: 'scripted',
        fetch: page.outcome,
        methods: [],
        candidates: [],
      };
    };
    await runSweep({ ...deps, readListing: read }, { concurrency: 1 });
    expect(checkRow(tmp.db, id)?.lastError).toBe('rate_limited');
    expect(listingRow(tmp.db, id)?.consecutiveErrors).toBe(1);
  });
});

it('a check whose request budget ran out is put off, with nothing counted', async () => {
  const id = tracked('a');
  shop = { status: 404 };
  const at = clock.ms;
  await runSweep({ ...deps, checkRequestBudget: 1 }, { concurrency: 1 });
  expect(asked.map((r) => r.path)).toEqual(['/products/a.js']);
  expect(logs.find((l) => l.event === 'deferred_read')).toMatchObject({ reason: 'budget' });
  expect(nextIn(id, at)).toBe(5);
  expect(listingRow(tmp.db, id)?.consecutiveErrors).toBe(0);
  expect(checkRow(tmp.db, id)?.lastError).toBeNull();
});
