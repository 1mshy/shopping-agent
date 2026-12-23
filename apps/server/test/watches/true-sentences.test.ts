// What the app says of a price, a check and an alert is so (P2-V1), each sentence on the state it is
// shown for: real rows in a temporary SQLite file, scripted reads, the server's own answers, and the
// web app's own words for them. Nothing here changes when an alert fires. No network: the requests
// of the push channels are recorded and never sent.
import { schema } from '@agentic-dasher/db';
import {
  type ListingHistory,
  MINOR_UNIT_CURRENCIES,
  type NotificationsPage,
  type WatchDetail,
} from '@agentic-dasher/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// The web app's own words and money, for these tests only: what it makes of what the server answers.
import { checkNowText, lowestShown } from '../../../web/src/listing-view.ts';
import { formatMoney as webMoney } from '../../../web/src/money.ts';
import { t } from '../../../web/src/strings.ts';
import { createChannelService, formatMoney, runOutboxPass } from '../../src/notify/index.ts';
import { buildMessage, loadAlertRecords } from '../../src/notify/message.ts';
import { eventFromRow } from '../../src/notify/store.ts';
import { createRuntime, type Runtime } from '../../src/runtime.ts';
import { createSecretBox } from '../../src/secrets/index.ts';
import { checkListing } from '../../src/sweep/index.ts';
import { createWatchRoutes, createWatchService } from '../../src/watches/index.ts';
import { advanceBy, FakeClock, FakeTimers, flush, runsOf } from '../scheduler/harness.ts';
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
  PROFILE,
  readOf,
  Script,
  type Scripted,
  T0,
  TempDb,
} from '../sweep/harness.ts';

const HOUR = 60;
const DAY = 24 * HOUR;
const secrets = createSecretBox(new Uint8Array(32).fill(7));
const cad = (amountMinor: number) => ({ amountMinor, currency: 'CAD' });
const rules = (targetPrice: unknown, dropBasisPoints: number | null = null) => ({
  targetPrice,
  dropBasisPoints,
  restock: false,
});

let tmp: TempDb;
let clock: Clock;
let app: ReturnType<typeof createWatchRoutes>;

beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
  app = createWatchRoutes({
    db: tmp.db,
    watches: createWatchService({ db: tmp.db, now: clock.now, market: () => CA }),
    refresh: () => ({ runId: 1, joined: false }),
    now: clock.now,
    marketCountry: () => 'CA',
  });
});
afterEach(() => tmp.dispose());

async function get<T>(path: string): Promise<T> {
  const res = await app.request(path);
  expect(res.status).toBe(200);
  return (await res.json()) as T;
}
const feed = async () => (await get<NotificationsPage>('/notifications')).items;

type Tier = 'known' | 'unverified' | 'caution' | 'blocked';
function listing(host: string, tier: Tier = 'known', condition: 'new' | 'unknown' = 'new') {
  const storeId = insertStore(tmp.db, { host });
  tmp.db.orm
    .update(schema.store)
    .set({ trustTier: tier })
    .where(eq(schema.store.id, storeId))
    .run();
  return insertListing(tmp.db, clock, {
    storeId,
    url: `https://${host}/products/widget`,
    condition,
  });
}

type Read = Parameters<typeof readOf>[0];
/** One check of the listing `minutes` later, which reads this. */
async function read(listingId: number, minutes: number, seen: Read) {
  clock.advance(minutes * MIN);
  const r = readOf(seen);
  const result = { kind: 'read' as const, read: r, methods: [], candidates: r.candidates };
  return checkListing(
    depsOf(tmp, clock, async () => result),
    listingId,
    { force: true },
  );
}

type Sent = { url: string; body: Record<string, unknown> };
/** One pass of the outbox: the requests of its push channels, recorded and answered 200. */
async function deliver(): Promise<Sent[]> {
  const sent: Sent[] = [];
  await runOutboxPass({
    db: tmp.db,
    secrets,
    now: clock.now,
    fetch: (async (url: unknown, init?: { body?: unknown }) => {
      sent.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response('{}', { status: 200 });
    }) as typeof fetch,
  });
  return sent;
}

/** Reads these prices in turn, each `minutes` after the last, and delivers after each. */
async function follows(listingId: number, steps: readonly (readonly [number, number])[]) {
  const sent: Sent[] = [];
  for (const [minutes, sticker] of steps) {
    await read(listingId, minutes, { sticker });
    sent.push(...(await deliver()));
  }
  return sent;
}

function pushChannels() {
  const channels = createChannelService({ db: tmp.db, secrets, now: clock.now });
  channels.create(PROFILE, {
    type: 'ntfy',
    name: 'Phone',
    config: { serverUrl: 'http://127.0.0.1:9', topic: 'scratch' },
  });
  channels.create(PROFILE, {
    type: 'webhook',
    name: 'Hook',
    config: { url: 'http://127.0.0.1:9/hook' },
  });
}

describe('an alert says that a price is there, never that it dropped', () => {
  /** The five ways a price alert fires, and how many it records: the rules are as they were. */
  const cases: [string, number, () => Promise<Sent[]>][] = [
    [
      'the target is above the price, which never moved',
      1,
      async () => {
        const id = listing('lights.example.ca');
        follow(tmp.db, insertWatch(tmp.db, clock, { rules: rules(cad(9_000)) }), id);
        return follows(id, [
          [1, 8_000],
          [30, 8_000],
        ]);
      },
    ],
    [
      'a real drop',
      1,
      async () => {
        const id = listing('lights.example.ca');
        follow(tmp.db, insertWatch(tmp.db, clock, { rules: rules(null, 1_000) }), id);
        return follows(id, [
          [1, 10_000],
          [30, 10_000],
          [30, 10_000],
          [30, 8_000],
          [30, 8_000],
        ]);
      },
    ],
    [
      'the price rose, still under the target, after the cooldown',
      2,
      async () => {
        const id = listing('lights.example.ca');
        follow(tmp.db, insertWatch(tmp.db, clock, { rules: rules(cad(9_000)) }), id);
        return follows(id, [
          [1, 8_000],
          [11 * HOUR, 8_500],
          [2 * HOUR, 8_500],
        ]);
      },
    ],
    [
      'a reference the person typed above a price that never moved',
      1,
      async () => {
        const id = listing('lights.example.ca');
        const watch = insertWatch(tmp.db, clock, { rules: rules(null, 1_000) });
        follow(tmp.db, watch, id);
        const first = await follows(id, [[1, 8_000]]);
        const typed = await app.request(`/watches/${watch}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ referencePrice: cad(10_000) }),
        });
        expect(typed.status).toBe(200);
        const then = await follows(id, [
          [30, 8_000],
          [30, 8_000],
        ]);
        return [...first, ...then];
      },
    ],
    [
      'two stores, neither of whose prices moved',
      2,
      async () => {
        const watch = insertWatch(tmp.db, clock, { rules: rules(cad(9_000)) });
        const [a, b] = [listing('a.example.ca'), listing('b.example.ca')];
        follow(tmp.db, watch, a);
        follow(tmp.db, watch, b);
        return [...(await follows(a, [[1, 8_000]])), ...(await follows(b, [[1, 7_900]]))];
      },
    ],
  ];

  it.each(cases)('%s: %i', async (_name, alerts, run) => {
    pushChannels();
    const sent = await run();
    expect(eventsOf(tmp.db).map((e) => e.kind)).toEqual(Array(alerts).fill('price_drop'));
    const items = await feed();
    expect(items.map((i) => i.title)).toEqual(Array(alerts).fill('Price alert: Widget'));
    // Each alert went to both push channels, under the same title.
    expect(sent.map((s) => s.body.title)).toEqual(Array(2 * alerts).fill('Price alert: Widget'));
    // The store's title and the link are its words; none of ours says that a price dropped.
    expect(
      JSON.stringify([items.map((i) => [i.title, i.body]), sent.map((s) => s.body.title)]),
    ).not.toMatch(/drop/i);
  });

  it('the webhook’s machine-readable part is as it was: its kind and its price in minor units', async () => {
    pushChannels();
    const sent = await (cases[0] as (typeof cases)[number])[2]();
    const hook = sent.find((s) => s.url.endsWith('/hook'))?.body;
    expect(hook?.event).toMatchObject({ kind: 'price_drop' });
    expect(hook?.alert).toMatchObject({ price: { amountMinor: 8_000, currency: 'CAD' } });
    expect(hook?.text).toBe(
      'Now CA$80.00 at lights.example.ca\nRead at 2026-11-20 09:01 UTC\nhttps://lights.example.ca/products/widget',
    );
  });

  it('the watch list and page name it without a drop', () => {
    expect(t.lastDropAlert).toBe('Last price alert');
  });
});

describe('the feed says what an alert read, not what the price is now', () => {
  it('ten days and one rise later, no price is called the one now', async () => {
    const id = listing('lights.example.ca');
    follow(tmp.db, insertWatch(tmp.db, clock, { rules: rules(cad(9_000)) }), id);
    await follows(id, [
      [1, 8_000],
      [10 * DAY, 12_000],
    ]);
    const [item] = await feed();
    expect(item?.body).toBe(
      'CA$80.00 at lights.example.ca when read for this alert\nRead at 2026-11-20 09:01 UTC',
    );
    // The link stands beside the words, once.
    expect(item?.url).toBe('https://lights.example.ca/products/widget');
  });

  it('says the same of a restock, with and without a price', async () => {
    const id = listing('lights.example.ca');
    const watch = insertWatch(tmp.db, clock, { restock: true, rules: { restock: true } });
    follow(tmp.db, watch, id);
    await read(id, 1, { sticker: 8_000, availability: 'out' });
    await read(id, 30, { sticker: 8_000 });
    expect(eventsOf(tmp.db).map((e) => e.kind)).toEqual(['restock']);
    expect((await feed())[0]?.body).toBe(
      'In stock at lights.example.ca for CA$80.00 when read for this alert\nRead at 2026-11-20 09:31 UTC',
    );
    const event = eventFromRow(eventsOf(tmp.db)[0] as Parameters<typeof eventFromRow>[0]);
    if (event.kind !== 'restock') throw new Error(event.kind);
    const unpriced = { ...loadAlertRecords(tmp.db, event), effective: null, sticker: null };
    expect(buildMessage(event, unpriced).body).toBe(
      'In stock at lights.example.ca when read for this alert; no price was read.\nRead at 2026-11-20 09:31 UTC',
    );
  });
});

describe('the lowest price beside the latest one', () => {
  const huf = (amount: number) => ({ sticker: amount, currency: 'HUF' as const });
  const high = huf(149_000);
  const low = huf(124_050);
  const IN = 'Lowest price in stock';
  /** The six rows of the unit, and the one whose newest read is out of stock. */
  const rows: [string, readonly (readonly [number, Read])[], [string, number] | null][] = [
    [
      '1490 twice, then 1240.50',
      [
        [1, high],
        [30, high],
        [30, low],
      ],
      [IN, 124_050],
    ],
    [
      'a new low read twice',
      [
        [1, high],
        [30, low],
        [30, low],
      ],
      [IN, 124_050],
    ],
    [
      'the low came first',
      [
        [1, low],
        [30, high],
      ],
      [IN, 124_050],
    ],
    [
      'a steady price',
      [
        [1, high],
        [30, high],
      ],
      [IN, 149_000],
    ],
    ['one read', [[1, high]], null],
    [
      'forty-one days, then a new low',
      [...Array.from({ length: 41 }, (_, i) => [i === 0 ? 1 : DAY, high] as const), [DAY, low]],
      [IN, 124_050],
    ],
    [
      'the newest read is lower and out of stock',
      [
        [1, high],
        [30, high],
        [30, { ...low, availability: 'out' }],
      ],
      [IN, 149_000],
    ],
    [
      'a store that never states its stock',
      [high, high, low].map((r) => [30, { ...r, availability: 'unknown' }] as const),
      ['Lowest price, stock not stated', 124_050],
    ],
  ];
  it.each(rows)('%s', async (_name, steps, shown) => {
    const id = listing('days.example.hu');
    follow(tmp.db, insertWatch(tmp.db, clock), id);
    for (const [minutes, seen] of steps) await read(id, minutes, seen);
    const { verdict } = await get<{ verdict: Parameters<typeof lowestShown>[0] }>(
      `/listings/${id}`,
    );
    const { points } = await get<ListingHistory>(`/listings/${id}/history`);
    expect(lowestShown(verdict, points)).toEqual(
      shown === null
        ? null
        : { label: shown[0], price: { amountMinor: shown[1], currency: 'HUF' } },
    );
  });
});

describe('the reference price and the words for how it came', () => {
  type Row = readonly [tier: Tier, prices: readonly number[], condition?: 'unknown'];
  const rows: [string, readonly Row[], number | null][] = [
    ['one store that is not verified, read once', [['unverified', [80]]], 80],
    ['the same store, its price fell', [['unverified', [100, 100, 100, 80, 80]]], 100],
    ['one known store', [['known', [80]]], 80],
    [
      'three stores of three tiers',
      [
        ['known', [100]],
        ['unverified', [80]],
        ['caution', [60]],
      ],
      80,
    ],
    [
      'two stores that are not verified',
      [
        ['unverified', [80]],
        ['unverified', [90]],
      ],
      85,
    ],
    [
      'a blocked store beside a known one',
      [
        ['blocked', [50]],
        ['known', [100]],
      ],
      100,
    ],
    ['a store that states no condition', [['known', [80], 'unknown']], null],
  ];
  it.each(rows)('%s', async (_name, stores, reference) => {
    const watch = insertWatch(tmp.db, clock);
    const ids = stores.map(([tier, , condition], i) => {
      const id = listing(`s${i}.example.ca`, tier, condition ?? 'new');
      follow(tmp.db, watch, id);
      return id;
    });
    for (const [i, [, prices, condition]] of stores.entries()) {
      for (const price of prices) {
        await read(ids[i] as number, 30, { sticker: price * 100, condition: condition ?? 'new' });
      }
    }
    const { watch: shown } = await get<WatchDetail>(`/watches/${watch}`);
    expect(shown.reference).toEqual(
      reference === null ? null : { price: cad(reference * 100), kind: 'median_verified' },
    );
    // In five of the six no store is verified by anyone, or not all are, or there is one alone.
    expect(t.referenceKind.median_verified).toBe(
      'a middle price worked out from recent reads of this product',
    );
  });

  it.each(['exclude', 'wrong-match'])('is worked out again at once after %s', async (action) => {
    const watch = insertWatch(tmp.db, clock);
    const [a, b] = [listing('a.example.ca'), listing('b.example.ca')];
    follow(tmp.db, watch, a);
    follow(tmp.db, watch, b);
    await read(a, 1, { sticker: 10_000 });
    await read(b, 1, { sticker: 6_000 });
    const reference = async () => (await get<WatchDetail>(`/watches/${watch}`)).watch.reference;
    expect((await reference())?.price).toEqual(cad(8_000));
    const events = eventsOf(tmp.db).length;
    const act = (id: number, verb: string) =>
      app.request(`/watches/${watch}/listings/${id}/${verb}`, { method: 'POST' });
    expect((await act(b, action)).status).toBe(200);
    expect((await reference())?.price).toEqual(cad(10_000));
    // The last one gone, there is no reference; followed again, it counts again.
    expect((await act(a, action)).status).toBe(200);
    expect(await reference()).toBeNull();
    expect((await act(a, 'track')).status).toBe(200);
    expect((await reference())?.price).toEqual(cad(10_000));
    expect(eventsOf(tmp.db)).toHaveLength(events);
  });

  it('a reference the person set stays when a listing is excluded', async () => {
    const watch = insertWatch(tmp.db, clock);
    const id = listing('a.example.ca');
    follow(tmp.db, watch, id);
    await read(id, 1, { sticker: 10_000 });
    await app.request(`/watches/${watch}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ referencePrice: cad(12_000) }),
    });
    await app.request(`/watches/${watch}/listings/${id}/exclude`, { method: 'POST' });
    expect((await get<WatchDetail>(`/watches/${watch}`)).watch.reference).toEqual({
      price: cad(12_000),
      kind: 'user_confirmed',
    });
  });
});

describe('what "Check now" answers is so for that watch', () => {
  let rt: Runtime | undefined;
  afterEach(async () => {
    await rt?.stop();
    rt = undefined;
  });
  const lc = schema.listingCheck;
  const at = (iso: string) => `[${iso.slice(11, 19)}]`;

  /** A running scheduler over one followed listing, and `POST /refresh` for its watch. */
  async function running(options: {
    steps?: Scripted[];
    paused?: boolean;
    market?: null;
    follows?: false;
    /** Holds every read until it is let go. */
    hold?: Promise<void>;
  }) {
    const fake = new FakeClock(new Date(T0).toISOString());
    const timers = new FakeTimers(fake);
    const id = insertListing(tmp.db, clock, { storeId: insertStore(tmp.db) });
    const watch = insertWatch(tmp.db, clock, { paused: options.paused === true });
    if (options.follows !== false) follow(tmp.db, watch, id);
    const script = new Script().push(
      listingRow(tmp.db, id)?.urlCanonical as string,
      ...(options.steps ?? []),
    );
    const market = () => (options.market === null ? null : CA);
    const live = createRuntime({
      db: tmp.db,
      dataDir: tmp.dir,
      secrets,
      market,
      robotsMode: () => 'ignore',
      now: fake.now,
      network: {
        open() {
          throw new Error('no network');
        },
      },
      scheduler: { timers, probe: async () => true },
      sweep: {
        readListing: async (request, readers, context) => {
          const result = await script.read(request, readers, context);
          await options.hold;
          return result;
        },
        endpointReaders: [],
        logger: () => {},
      },
      onError: () => {},
    });
    rt = live;
    const routes = createWatchRoutes({
      db: tmp.db,
      watches: createWatchService({ db: tmp.db, now: fake.now, market }),
      refresh: () => {
        const { runId, joined } = live.refresh();
        return { runId, joined };
      },
      now: fake.now,
      marketCountry: () => 'CA',
    });
    const post = async (body: unknown) => {
      const res = await routes.request('/refresh', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };
    const press = async () => {
      const { status, json } = await post({ watchId: watch });
      expect(status).toBe(202);
      await flush();
      await advanceBy(fake, [timers], 5_000);
      return checkNowText(json.watch, at);
    };
    live.start();
    await advanceBy(fake, [timers], 10_000);
    return { fake, timers, id, watch, script, post, press };
  }
  /** Three presses in a row: each answer, and how many reads they made. */
  async function threePresses(live: Awaited<ReturnType<typeof running>>) {
    const before = live.script.calls.length;
    const said = [await live.press(), await live.press(), await live.press()];
    return { said, reads: live.script.calls.length - before };
  }
  const thrice = (text: string) => [text, text, text];
  const dueNow = (live: Awaited<ReturnType<typeof running>>) =>
    tmp.db.orm
      .update(lc)
      .set({ nextCheckAt: live.fake.iso })
      .where(eq(lc.listingId, live.id))
      .run();

  it('read a moment ago: nothing is due, and when the next check is', async () => {
    const live = await running({ steps: [{ price: 8_000 }] });
    expect(await threePresses(live)).toEqual({
      said: thrice('Nothing is due yet: the next check is at [09:30:00].'),
      reads: 0,
    });
    expect(checkRow(tmp.db, live.id)?.nextCheckAt?.slice(11, 19)).toBe('09:30:00');
  });

  it('due: the check started; after it nothing is due', async () => {
    const live = await running({ steps: [{ price: 8_000 }, { price: 8_100 }] });
    dueNow(live);
    const { said, reads } = await threePresses(live);
    expect(said[0]).toBe('Check started; the page refreshes in a moment.');
    expect(said[1]).toMatch(/^Nothing is due yet: the next check is at \[09:30:\d\d\]\.$/);
    expect(said[2]).toBe(said[1]);
    expect(reads).toBe(1);
  });

  it('paused: nothing is checked, due or not', async () => {
    const live = await running({ paused: true });
    dueNow(live);
    expect(await threePresses(live)).toEqual({
      said: thrice('This watch is paused: nothing is checked until you resume it.'),
      reads: 0,
    });
  });

  it('no market: nothing can be checked, though the listing is due', async () => {
    const live = await running({ market: null });
    expect(await threePresses(live)).toEqual({
      said: thrice('Set your country in Settings first: nothing can be checked without it.'),
      reads: 0,
    });
    expect(runsOf(tmp.db, 'sweep').length).toBeGreaterThan(0);
  });

  it.each(['network_error', 'rate_limited'] as const)(
    'the last read ended in %s: when it is tried again',
    async (fail) => {
      const live = await running({ steps: [{ fail }] });
      const next = checkRow(tmp.db, live.id)?.nextCheckAt as string;
      expect(await threePresses(live)).toEqual({
        said: thrice(`Nothing is due yet: the next check is at ${at(next)}.`),
        reads: 0,
      });
    },
  );

  it('being read now: says so, never the end of the lease as the next check', async () => {
    let letGo = () => {};
    const hold = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    const live = await running({ steps: [{ price: 8_000 }], hold });
    // The claim moved the listing's next check to the end of its lease.
    expect(checkRow(tmp.db, live.id)?.nextCheckAt?.slice(11, 19)).toBe('09:01:45');
    expect((await threePresses(live)).said).toEqual(
      thrice('This watch is being checked now; the page refreshes in a moment.'),
    );
    letGo();
    await flush();
    expect(await live.press()).toMatch(/^Nothing is due yet: the next check is at \[09:30:/);
  });

  it('a listing of its own next check stays that, while another listing is being read', async () => {
    let letGo = () => {};
    const hold = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    const live = await running({ steps: [{ price: 8_000 }], hold });
    const other = insertListing(tmp.db, clock, { storeId: insertStore(tmp.db) });
    const watch = insertWatch(tmp.db, clock);
    follow(tmp.db, watch, other);
    // Due in 100 seconds by its own schedule: sooner than any lease of the sweep running now ends.
    const next = new Date(T0 + 100_000).toISOString();
    tmp.db.orm.update(lc).set({ nextCheckAt: next }).where(eq(lc.listingId, other)).run();
    const { json } = await live.post({ watchId: watch });
    expect(json).toMatchObject({ joined: true, watch: { state: 'not_due', nextCheckAt: next } });
    letGo();
    await flush();
  });

  it('a lease a dead process left is the next check: no sweep is running', async () => {
    const live = await running({ steps: [{ price: 8_000 }] });
    const lease = new Date(live.fake.now() + 60_000).toISOString();
    tmp.db.orm.update(lc).set({ nextCheckAt: lease }).where(eq(lc.listingId, live.id)).run();
    expect(await live.press()).toBe(`Nothing is due yet: the next check is at ${at(lease)}.`);
  });

  it('answers for the listings the watch follows, by the one that is next', async () => {
    const live = await running({ steps: [{ price: 8_000 }] });
    const add = (role: 'tracked' | 'excluded', nextCheckAt: string) => {
      const id = insertListing(tmp.db, clock, { storeId: insertStore(tmp.db) });
      follow(tmp.db, live.watch, id);
      const link = schema.watchListing;
      tmp.db.orm.update(link).set({ role }).where(eq(link.listingId, id)).run();
      tmp.db.orm.update(lc).set({ nextCheckAt }).where(eq(lc.listingId, id)).run();
    };
    add('tracked', '2026-11-20T09:20:00.000Z');
    // Due, but no longer followed: a sweep does not read it for this watch.
    add('excluded', '2026-11-20T09:00:00.000Z');
    expect(await live.press()).toBe('Nothing is due yet: the next check is at [09:20:00].');
  });

  it('a watch that follows nothing has nothing to check', async () => {
    const live = await running({ follows: false });
    expect(await live.press()).toBe(
      'This watch follows no listing yet, so there is nothing to check.',
    );
  });

  it('without a watch the answer is as it was; a watch that is not there, or archived, is refused', async () => {
    const live = await running({ steps: [{ price: 8_000 }] });
    const plain = await live.post({});
    expect(Object.keys(plain.json).sort()).toEqual(['joined', 'runId']);
    const runs = runsOf(tmp.db, 'sweep').length;
    expect((await live.post({ watchId: 9_999 })).status).toBe(404);
    expect((await live.post({ watchId: 'x' })).status).toBe(400);
    const archived = insertWatch(tmp.db, clock, { archived: true });
    expect((await live.post({ watchId: archived })).status).toBe(409);
    // A refused request starts nothing.
    expect(runsOf(tmp.db, 'sweep')).toHaveLength(runs);
  });
});

describe('an amount in an alert is written as the web app writes it', () => {
  it('in English, for every currency an amount can have', () => {
    for (const currency of MINOR_UNIT_CURRENCIES) {
      for (const amountMinor of [0, 5, 12_345, 123_456_789, Number.MAX_SAFE_INTEGER, -150]) {
        expect(formatMoney({ amountMinor, currency })).toBe(webMoney(amountMinor, currency, 'en'));
      }
    }
    expect(formatMoney({ amountMinor: 124_050, currency: 'HUF' })).toBe('HUF\u00a01,240.50');
    expect(formatMoney({ amountMinor: 8_000, currency: 'CAD' })).toBe('CA$80.00');
  });

  it('a browser in another language groups the digits its own way: the difference that remains', () => {
    expect(webMoney(124_050, 'HUF', 'de-DE')).toBe('HUF\u00a01.240,50');
  });
});
