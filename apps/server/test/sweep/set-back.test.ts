// The machine's clock set back under the sweep (P2-S13b). A listing read in the hour that is then
// taken back had its next read an interval after that, so nothing was read, and no alert made, until
// the clock had come there again. Held here: L10 (due one interval from now at the latest, never
// sooner than an interval of true time after its last read), and what must keep its time: a listing
// in back-off or gone, a host's back-off that a listing waits out (L11, L17), and one alert a drop.
import { schema } from '@agentic-dasher/db';
import {
  CookieJars,
  classifyResponse,
  createFetcher,
  type HttpNetwork,
  sqlitePacingStore,
  sqlitePlaybookStore,
} from '@agentic-dasher/fetch';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ReadListingFn } from '../../src/sweep/check.ts';
import { runSweep, type SweepDeps } from '../../src/sweep/index.ts';
import {
  CA,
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
  resultOf,
  Script,
  T0,
  TempDb,
  watchRow,
} from './harness.ts';

const SEC = 1_000;
const H = 60 * MIN;
const HOST = 'shop.example.com';

let tmp: TempDb;
let clock: Clock;
/** True time less the time of day: what the clock was set back by. */
let back: number;

beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
  back = 0;
});
afterEach(() => tmp.dispose());

const trueNow = () => clock.ms + back;
function setBack(ms: number): void {
  clock.ms -= ms;
  back += ms;
}

const iso = (ms: number) => new Date(ms).toISOString();
const nextOf = (id: number) => Date.parse(checkRow(tmp.db, id)?.nextCheckAt ?? '');

function tracked(name: string, storeId = insertStore(tmp.db, { host: HOST })): number {
  const url = `https://${HOST}/products/${name}`;
  const id = insertListing(tmp.db, clock, { storeId, url, currency: 'CAD' });
  follow(tmp.db, insertWatch(tmp.db, clock), id);
  return id;
}

/** The sweep job's minute, for `ms` of true time from now. */
async function minutes(deps: SweepDeps, ms: number): Promise<void> {
  const end = trueNow() + ms;
  while (trueNow() + MIN <= end) {
    clock.ms = Math.floor(clock.ms / MIN) * MIN + MIN;
    await runSweep(deps, { concurrency: 1 });
  }
}

describe('L10: a listing read before the clock was set back', () => {
  /** Reads that always give the price, and the true time of each. */
  function always(): { read: ReadListingFn; at: number[] } {
    const at: number[] = [];
    return {
      at,
      read: async () => {
        at.push(trueNow());
        return resultOf({ price: 10_000 });
      },
    };
  }

  it.each([
    ['2 s', 2 * SEC, 1 * SEC],
    ['60 s', 60 * SEC, 10 * SEC],
    ['10 min', 10 * MIN, 4 * MIN],
    ['1 h', H, 20 * MIN],
    ['1 h, just before its next read', H, 30 * MIN - SEC],
    ['26 h', 26 * H, 20 * MIN],
  ])(
    '%s back: is due within an interval, and read every interval of true time',
    async (_, by, after) => {
      const id = tracked('a');
      const { read, at } = always();
      const deps = depsOf(tmp, clock, read);
      await runSweep(deps);
      clock.advance(after);
      setBack(by);
      await runSweep(deps);
      expect(nextOf(id)).toBeLessThanOrEqual(clock.ms + 30 * MIN);
      // Not sooner than its interval after the last read, by true time.
      expect(nextOf(id) + back).toBeGreaterThanOrEqual(T0 + 30 * MIN);
      await minutes(deps, 4 * H);
      expect(at.length).toBeGreaterThanOrEqual(7);
      for (let i = 1; i < at.length; i++) {
        const gap = (at[i] as number) - (at[i - 1] as number);
        expect(gap).toBeGreaterThanOrEqual(30 * MIN);
        // The first is counted from the set-back; the later ones wait for the sweep's minute.
        expect(gap).toBeLessThanOrEqual(i === 1 ? after + 31 * MIN : 32 * MIN);
      }
      expect(listingRow(tmp.db, id)?.consecutiveErrors).toBe(0);
    },
  );

  it('is bounded by the interval of now, also where the setting was lowered since', async () => {
    const id = tracked('a');
    let interval = 6 * H;
    const deps = depsOf(tmp, clock, always().read, [], { checkIntervalMs: () => interval });
    await runSweep(deps);
    expect(nextOf(id)).toBe(T0 + 6 * H);
    interval = 10 * MIN;
    clock.advance(MIN);
    setBack(H);
    await runSweep(deps);
    expect(nextOf(id)).toBe(clock.ms + 10 * MIN);
  });

  it.each([
    ['the same millisecond', 0],
    ['a millisecond later', 1],
  ])('not set back, %s: no time is changed, a lowered setting included', async (_, later) => {
    const id = tracked('a');
    let interval = 6 * H;
    const deps = depsOf(tmp, clock, always().read, [], { checkIntervalMs: () => interval });
    await runSweep(deps);
    interval = 10 * MIN;
    clock.advance(later);
    await runSweep(deps);
    expect(nextOf(id)).toBe(T0 + 6 * H);
  });

  it('in back-off after a failed read, or gone, keeps its time', async () => {
    const [failing, gone] = [tracked('failing'), tracked('gone', insertStore(tmp.db))];
    const script = new Script()
      .push(`https://${HOST}/products/failing`, { fail: 'no_price' })
      .push(`https://${HOST}/products/gone`, { price: 10_000 });
    const deps = depsOf(tmp, clock, script.read);
    await runSweep(deps);
    const { listing, listingCheck } = schema;
    const week = iso(T0 + 7 * 24 * H);
    tmp.db.orm
      .update(listing)
      .set({ goneAt: iso(T0) })
      .where(eq(listing.id, gone))
      .run();
    tmp.db.orm
      .update(listingCheck)
      .set({ nextCheckAt: week })
      .where(eq(listingCheck.listingId, gone))
      .run();
    const before = checkRow(tmp.db, failing);
    expect(before?.lastError).toBe('no_price');
    clock.advance(MIN);
    setBack(2 * H);
    await minutes(deps, 2 * H);
    expect(checkRow(tmp.db, failing)).toEqual(before);
    expect(checkRow(tmp.db, gone)?.nextCheckAt).toBe(week);
    expect(script.calls).toHaveLength(2);
  });

  it('a read put off for want of a place is due within the interval', async () => {
    // Put off with no known opening (the pool was full): five minutes later, no host's back-off.
    // That the host's search pages are closed says nothing of a check, which asks none; nor does
    // what another host asked for.
    const storeId = insertStore(tmp.db, { host: HOST });
    const [id, other] = [tracked('a', storeId), tracked('b', storeId)];
    for (const [host, pageKind] of [
      [HOST, 'search'],
      ['other.example.com', 'product'],
    ] as const) {
      sqlitePlaybookStore(tmp.db).write({
        host,
        pageKind,
        rung: 'http',
        lastOutcome: 'wall',
        wallVendor: null,
        expiresAt: null,
        backoffUntil: T0 + 6 * H,
        attempts: 5,
      });
    }
    sqlitePacingStore(tmp.db).write('other.example.com', T0 + H);
    const { listingCheck } = schema;
    tmp.db.orm
      .update(listingCheck)
      .set({ lastReadAt: iso(T0), nextCheckAt: iso(T0 + 45 * MIN) })
      .where(eq(listingCheck.listingId, id))
      .run();
    // Another listing was last read before the time it now is: its next read is left alone.
    tmp.db.orm
      .update(listingCheck)
      .set({ lastReadAt: iso(T0 - 2 * H), nextCheckAt: iso(T0 + 45 * MIN) })
      .where(eq(listingCheck.listingId, other))
      .run();
    clock.advance(41 * MIN);
    setBack(H);
    await runSweep(depsOf(tmp, clock, always().read));
    expect(nextOf(id)).toBe(clock.ms + 30 * MIN);
    expect(nextOf(other)).toBe(T0 + 45 * MIN);
  });
});

describe('L10, L11 and L17: a listing that waits for its host keeps its time', () => {
  /** What reached the shop, by true time. */
  let asked: { at: number; path: string }[];
  /** What the shop's product endpoint and its pages answer. */
  let endpoint: 'wall' | 'limited' | 'ok';
  let deps: SweepDeps;

  beforeEach(() => {
    asked = [];
    endpoint = 'ok';
    const wall = `<html><head><title>Access Denied</title></head><body><h1>Access Denied</h1><p>You don't have permission to access this server. Reference #18.2f</p></body></html>`;
    const page = `<html><head><title>Widget</title><script type="application/ld+json">${JSON.stringify(
      {
        '@context': 'https://schema.org',
        '@type': 'Product',
        name: 'Widget',
        offers: {
          '@type': 'Offer',
          price: '200.00',
          priceCurrency: 'CAD',
          availability: 'https://schema.org/InStock',
        },
      },
    )}</script></head><body><h1>Widget</h1><p>${'A very good widget. '.repeat(60)}</p></body></html>`;
    const product = JSON.stringify({
      title: 'Widget',
      variants: [{ id: 1, title: 'Default Title', price: 20_000, available: true }],
    });
    const network: HttpNetwork = {
      open: () => ({
        lookup: async () => ['93.184.215.14'],
        exchange: async (_address, _port, url) => {
          const { pathname } = new URL(url);
          asked.push({ at: trueNow(), path: pathname });
          const api = pathname.endsWith('.js');
          const [status, type, body] = !api
            ? [200, 'text/html', page]
            : endpoint === 'ok'
              ? [200, 'application/json', product]
              : endpoint === 'limited'
                ? [429, 'text/html', 'Too many requests']
                : [403, 'text/html', wall];
          const headers: [string, string][] = [
            ['content-type', type as string],
            ['set-cookie', 'cart_currency=CAD; path=/'],
            ...(status === 429 ? [['retry-after', '3000'] as [string, string]] : []),
          ];
          return {
            status: status as number,
            headers,
            location: undefined,
            contentLength: null,
            body: (async function* () {
              yield new TextEncoder().encode(body as string);
            })(),
          };
        },
      }),
    };
    deps = {
      db: tmp.db,
      now: clock.now,
      market: () => CA,
      logger: () => {},
      fetcher: createFetcher({
        network,
        jars: new CookieJars(),
        classify: classifyResponse,
        pacing: sqlitePacingStore(tmp.db),
        playbook: sqlitePlaybookStore(tmp.db),
        robotsMode: () => 'ignore',
        now: clock.now,
        random: () => 0.5,
        sleep: async (ms) => clock.advance(ms),
      }),
    };
  });

  const access = () => tmp.db.orm.select().from(schema.hostAccess).all();
  const pacing = () => tmp.db.orm.select().from(schema.hostPacing).all();

  it('a good read whose endpoint is walled: the back-off stands, though no error is counted', async () => {
    const id = tracked('a');
    endpoint = 'wall';
    // Each read meets the wall and takes the price from the page; the back-off grows past the
    // interval, and the listing waits it out.
    await minutes(deps, 3 * H);
    const until = Date.parse(access().find((r) => r.backoffUntil !== null)?.backoffUntil ?? '');
    expect(listingRow(tmp.db, id)?.consecutiveErrors).toBe(0);
    expect(nextOf(id)).toBe(until);
    expect(nextOf(id) - Date.parse(checkRow(tmp.db, id)?.lastReadAt ?? '')).toBeGreaterThan(H);
    const rows = { access: access(), pacing: pacing() };
    const count = asked.length;
    const opens = until - clock.ms;
    const from = trueNow();

    setBack(3 * H);
    await minutes(deps, opens - 2 * MIN);
    expect(asked).toHaveLength(count);
    expect(nextOf(id)).toBe(until);
    expect({ access: access(), pacing: pacing() }).toEqual(rows);
    // Read when the clock gets there: later than without the set-back, never sooner.
    await minutes(deps, 3 * H + 4 * MIN);
    expect(asked.length).toBeGreaterThan(count);
    expect(asked[count]?.at).toBeGreaterThanOrEqual(from + opens);
  });

  it('a listing put off to the end of a stated Retry-After is not brought before it', async () => {
    const storeId = insertStore(tmp.db, { host: HOST });
    const [a, b] = [tracked('a', storeId), tracked('b', storeId)];
    await runSweep(deps, { concurrency: 1 });
    clock.ms = T0 + 31 * MIN;
    endpoint = 'limited';
    const limitedAt = trueNow();
    await runSweep(deps, { concurrency: 1 });
    expect(listingRow(tmp.db, a)?.consecutiveErrors).toBe(1);
    expect(listingRow(tmp.db, b)?.consecutiveErrors).toBe(0);
    const opens = Date.parse(pacing()[0]?.nextStartAt ?? '');
    expect(opens).toBe(limitedAt + 50 * MIN);
    expect(nextOf(b)).toBe(opens);
    const count = asked.length;
    endpoint = 'ok';

    clock.advance(MIN);
    setBack(40 * MIN);
    await runSweep(deps, { concurrency: 1 });
    expect(nextOf(b)).toBe(opens);
    await minutes(deps, 3 * H);
    expect(asked.length).toBeGreaterThan(count);
    expect(asked[count]?.at).toBeGreaterThanOrEqual(limitedAt + 50 * MIN);
  });

  it('a stated Retry-After met by a read that still gave its price keeps the listing’s time', async () => {
    const id = tracked('a');
    const url = `https://${HOST}/products/a`;
    const pause = 55 * MIN;
    const read: ReadListingFn = async (_request, _readers, context) => {
      await context.get({ url: `${url}.js`, rung: 'api' });
      clock.advance(3); // the pause is counted a moment before the listing's own time
      return resultOf({ price: 10_000 });
    };
    const limited = depsOf(tmp, clock, read, [], {
      fetcher: {
        get: async (request) => {
          sqlitePacingStore(tmp.db).write(HOST, clock.ms + pause);
          clock.advance(2);
          return {
            outcome: { kind: 'rate_limited', rung: request.rung, retryAfterMs: pause },
            response: null,
            robots: null,
            closedUntil: null,
          };
        },
      },
    });
    await runSweep(limited);
    const next = nextOf(id);
    expect(next).toBe(T0 + pause + 2);
    clock.advance(MIN);
    setBack(H);
    await runSweep(limited);
    expect(nextOf(id)).toBe(next);
  });

  it('a wall that another listing met since its read does not leave a listing in the old hour', async () => {
    const storeId = insertStore(tmp.db, { host: HOST });
    const id = tracked('a', storeId);
    await runSweep(deps);
    expect(nextOf(id) - T0).toBeLessThanOrEqual(30 * MIN + 10 * SEC);
    clock.advance(5 * MIN);
    sqlitePlaybookStore(tmp.db).write({
      host: HOST,
      pageKind: 'api',
      rung: 'api',
      lastOutcome: 'wall',
      wallVendor: null,
      expiresAt: null,
      backoffUntil: clock.ms + 3 * H,
      attempts: 4,
    });
    setBack(H);
    await runSweep(deps);
    expect(nextOf(id)).toBe(clock.ms + 30 * MIN);
  });

  it.each([
    ['its pages', 'product', 0, true],
    ['its product endpoint', 'api', 0, true],
    // A time that is not the host's opening was not taken from it.
    ['its pages, half a minute before the listing’s time', 'product', 30 * SEC, false],
  ] as const)('closed for %s: a listing put off till then', async (_, pageKind, sooner, kept) => {
    const id = tracked('a');
    const next = T0 + 3 * H;
    sqlitePlaybookStore(tmp.db).write({
      host: HOST,
      pageKind,
      rung: pageKind === 'api' ? 'api' : 'http',
      lastOutcome: 'wall',
      wallVendor: null,
      expiresAt: null,
      backoffUntil: next - sooner,
      attempts: 4,
    });
    const { listingCheck } = schema;
    tmp.db.orm
      .update(listingCheck)
      .set({ lastReadAt: iso(T0), nextCheckAt: iso(next) })
      .where(eq(listingCheck.listingId, id))
      .run();
    clock.advance(MIN);
    setBack(H);
    await runSweep(deps);
    expect(nextOf(id)).toBe(kept ? next : clock.ms + 30 * MIN);
    expect(asked).toEqual([]);
  });

  it('L11: the hosts’ rows, the deliveries and the lookups are left as they are', async () => {
    const id = tracked('a');
    const watchId = insertWatch(tmp.db, clock);
    follow(tmp.db, watchId, id);
    await runSweep(deps);
    const lookupDueAt = iso(T0 + 20 * MIN);
    tmp.db.orm
      .update(schema.watch)
      .set({ lookupState: 'queued', lookupDueAt })
      .where(eq(schema.watch.id, watchId))
      .run();
    clock.advance(MIN);
    setBack(H);
    const rows = { access: access(), pacing: pacing(), watch: watchRow(tmp.db, watchId) };
    await runSweep(deps);
    expect(nextOf(id)).toBe(clock.ms + 30 * MIN);
    expect({ access: access(), pacing: pacing(), watch: watchRow(tmp.db, watchId) }).toEqual(rows);
  });
});

describe('L17: an alert over a set-back', () => {
  /** A price that stands, drops and stays down: the events of 10 hours of sweeps. */
  async function events(moves: readonly { readonly at: number; readonly back: number }[]) {
    tmp.dispose();
    tmp = new TempDb();
    clock = new Clock();
    back = 0;
    const id = tracked('a', insertStore(tmp.db));
    const deps = depsOf(tmp, clock, async () =>
      resultOf({ price: trueNow() < T0 + 5 * H ? 10_000 : 9_000 }),
    );
    await runSweep(deps);
    for (const move of [...moves, { at: 10 * H, back: 0 }]) {
      await minutes(deps, T0 + move.at - trueNow());
      setBack(move.back);
    }
    return eventsOf(tmp.db).map((e) => [e.kind, e.watchId === null ? null : id]);
  }

  it('one drop is one alert, wherever the clock is set back', async () => {
    const without = await events([]);
    expect(without).toHaveLength(1);
    for (const at of [4 * H, 5 * H - MIN, 5 * H + MIN, 5 * H + 31 * MIN, 6 * H]) {
      for (const by of [MIN, H]) expect(await events([{ at, back: by }])).toEqual(without);
    }
    expect(
      await events([
        { at: 5 * H, back: H },
        { at: 5.5 * H, back: H },
      ]),
    ).toEqual(without);
  }, 60_000);
});
