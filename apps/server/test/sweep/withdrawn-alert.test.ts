// An alert that waits on a push channel, and the person who no longer wants it (P2-S32, S§5.11): they
// marked its listing as a wrong match, stopped following it, or archived the watch. It is not sent any
// more, and as nobody was told, it keeps nothing back about the listings still followed. The real
// watch service, sweep and outbox on one clock; the receivers are functions.
import { schema } from '@agentic-dasher/db';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createChannelService,
  deliveryStatus,
  gatingDeliveries,
  lastAcceptedAlert,
  runOutboxPass,
} from '../../src/notify/index.ts';
import { checkListing } from '../../src/sweep/index.ts';
import { createWatchRoutes, createWatchService } from '../../src/watches/index.ts';
import { testSecrets } from '../notify/harness.ts';
import {
  CA,
  Clock,
  depsOf,
  eventsOf,
  follow,
  insertListing,
  insertStore,
  insertWatch,
  listingRow,
  MIN,
  PROFILE,
  Script,
  type Scripted,
  TempDb,
} from './harness.ts';

let tmp: TempDb;
let clock: Clock;
let script: Script;
let watchId: number;
/** The two listings of the watch. */
let a: number;
let b: number;
let hook: number;
/** What each channel accepted: the listing and the price. */
let told: string[];
let well: (channel: string) => boolean;
/** A channel that refuses for good. */
let refuses: string | null;
const secrets = testSecrets();

beforeEach(async () => {
  tmp = new TempDb();
  clock = new Clock();
  script = new Script();
  told = [];
  well = () => true;
  refuses = null;
  a = insertListing(tmp.db, clock, { storeId: insertStore(tmp.db) });
  b = insertListing(tmp.db, clock, { storeId: insertStore(tmp.db) });
  const targetPrice = { amountMinor: 9_500, currency: 'CAD' };
  watchId = insertWatch(tmp.db, clock, { rules: { targetPrice }, restock: true });
  follow(tmp.db, watchId, a);
  follow(tmp.db, watchId, b);
  hook = channel('hook');
  await read(a, 10_000);
  await read(b, 10_000);
});
afterEach(() => tmp.dispose());

const channels = () => createChannelService({ db: tmp.db, secrets, now: clock.now });
function channel(name: string): number {
  const config = { url: `http://127.0.0.1:9/${name}` };
  return channels().create(PROFILE, { type: 'webhook', name, config }).id;
}
const watches = () =>
  createWatchService({
    ...{ db: tmp.db, now: clock.now, market: () => CA },
    discover: async () => [],
  });
const press = (listing: number, action: 'track' | 'exclude' | 'wrong_match') =>
  watches().setListingRole(PROFILE, watchId, listing, action);

async function read(listing: number, step: number | Scripted): Promise<void> {
  clock.advance(5 * MIN);
  const url = listingRow(tmp.db, listing)?.urlCanonical as string;
  script.push(url, typeof step === 'number' ? { price: step } : step);
  await checkListing(depsOf(tmp, clock, script.read), listing, { force: true });
}

/** A pass, once whatever waits is due. */
async function pass(between: () => void = () => {}): Promise<void> {
  clock.advance(5 * MIN);
  await runOutboxPass({
    ...{ db: tmp.db, secrets, now: clock.now },
    sleep: async (ms) => {
      clock.advance(ms);
      between();
    },
    fetch: (async (to: string, init: RequestInit) => {
      const name = new URL(to).pathname.slice(1);
      if (name === refuses) return new Response('{}', { status: 400 });
      if (!well(name)) return new Response('{}', { status: 503 });
      const { alert, event } = JSON.parse(String(init.body));
      const which = alert.listingId === a ? 'a' : 'b';
      told.push(`${name} ${event.kind} ${which} ${alert.price.amountMinor}`);
      return new Response('{}', { status: 200 });
    }) as typeof fetch,
  });
}

const archive = () => watches().archive(PROFILE, watchId);
const acts = [
  ['marked wrong', () => press(a, 'wrong_match')],
  ['no longer followed', () => press(a, 'exclude')],
  ['of an archived watch', archive],
] as const;

describe.each(acts)('the waiting alert of a listing %s', (_, act) => {
  it('is not sent any more; the app keeps it and says that it was not delivered', async () => {
    well = () => false;
    await read(a, 9_000);
    await pass();
    act();
    well = () => true;
    for (let i = 0; i < 3; i++) await pass();
    expect(told).toEqual([]);
    const refresh = () => ({ runId: 1, joined: false });
    const app = createWatchRoutes({ db: tmp.db, watches: watches(), refresh });
    const list = await (await app.request('/notifications')).text();
    expect(list).toContain('CA$90.00');
    expect(watches().get(PROFILE, watchId).watch.lastAlerts.price_drop?.delivery).toBe(
      'undelivered',
    );
  });

  it('goes on to the other channel once one has accepted it', async () => {
    channel('phone');
    well = (name) => name === 'phone';
    await read(a, 9_000);
    await pass();
    act();
    well = () => true;
    await pass();
    expect(told).toEqual(['phone price_drop a 9000', 'hook price_drop a 9000']);
  });
});

it('choosing another variant of its page is to stop following it', async () => {
  well = () => false;
  await read(a, 9_000);
  await pass();
  const seen = ['A1', 'COMBO'].map((k) => ({ key: `sku:${k}`, label: k, selector: { sku: k } }));
  const variantsSeen = { observedAt: clock.iso(), chosen: 'sku:A1', seen };
  tmp.db.orm.update(schema.listing).set({ variantsSeen }).where(eq(schema.listing.id, a)).run();
  watches().switchVariant(PROFILE, watchId, a, 'sku:COMBO');
  well = () => true;
  await pass();
  await pass();
  expect(told).toEqual([]);
});

it('a pass that is trying it does not try it again', async () => {
  well = () => false;
  await read(a, 9_000);
  let pressed = false;
  await pass(() => {
    if (!pressed) press(a, 'wrong_match');
    pressed = true;
    well = () => true;
  });
  expect(pressed).toBe(true);
  expect(told).toEqual([]);
});

it('a deal at a listing still followed, held behind it, is told at the next read', async () => {
  well = () => false;
  await read(a, 9_000);
  await pass();
  await read(b, 9_300);
  press(a, 'wrong_match');
  well = () => true;
  await read(b, 9_300);
  await pass();
  await read(b, 9_300);
  await pass();
  expect(told).toEqual(['hook price_drop b 9300']);
});

it('it is not the last alert told, also while its channel is off and once it is on again', async () => {
  const rule = { profileId: PROFILE, watchId, kind: 'price_drop' } as const;
  well = () => false;
  await read(a, 9_000);
  press(a, 'wrong_match');
  await pass();
  const event = eventsOf(tmp.db)[0]?.id as number;
  // The app's own copy is no push: it is accepted as ever, and does not stand for one.
  const inApp = gatingDeliveries(tmp.db, event).find((d) => d.channelType === 'in_app');
  expect(inApp?.state).toBe('accepted');
  for (const on of [false, true]) {
    channels().setEnabled(PROFILE, hook, on);
    expect(lastAcceptedAlert(tmp.db, rule)).toBeNull();
    expect(deliveryStatus(gatingDeliveries(tmp.db, event))).toBe('undelivered');
  }
  well = () => true;
  await read(b, 9_300);
  await pass();
  expect(told).toEqual(['hook price_drop b 9300']);
});

/** Alerts at 90.00 of these listings in turn, 13 h apart, each refused by the phone; all wait on the hook. */
async function inTurn(...listings: number[]): Promise<void> {
  channel('phone');
  refuses = 'phone';
  well = () => false;
  for (const l of listings) {
    await read(l, 9_000);
    await pass();
    await read(l, 10_000);
    clock.advance(13 * 60 * MIN);
  }
  expect(eventsOf(tmp.db).map((e) => e.listingId)).toEqual(listings);
  well = () => true;
}

describe('of alerts at one price that replaced each other', () => {
  it('the newest that is still wanted is sent after all', async () => {
    await inTurn(b, a);
    press(a, 'wrong_match');
    await pass();
    await pass();
    expect(told).toEqual(['hook price_drop b 9000']);
  });

  it('a restock at that price recorded since does not stand for it', async () => {
    await inTurn(b);
    well = () => false;
    await read(a, 9_000);
    await pass();
    await read(b, { price: 10_000, availability: 'out' });
    await read(b, 9_000);
    const alerts = eventsOf(tmp.db).map((e) => [e.kind, e.listingId]);
    expect(alerts).toEqual([
      ['price_drop', b],
      ['price_drop', a],
      ['restock', b],
    ]);
    press(a, 'wrong_match');
    well = () => true;
    await pass();
    await pass();
    expect([...told].sort()).toEqual(['hook price_drop b 9000', 'hook restock b 9000']);
  });

  it('none is sent twice where a later one still waits', async () => {
    await inTurn(b, a, b);
    press(a, 'wrong_match');
    await pass();
    await pass();
    expect(told).toEqual(['hook price_drop b 9000']);
  });

  it('none comes back whose listing was marked wrong before', async () => {
    await inTurn(a, b);
    press(a, 'wrong_match');
    press(b, 'wrong_match');
    await pass();
    await pass();
    expect(told).toEqual([]);
  });

  it('nor one that was withdrawn before the later one was recorded', async () => {
    well = () => false;
    await read(a, 9_000);
    press(a, 'wrong_match');
    await read(b, 9_000);
    expect(eventsOf(tmp.db).map((e) => e.listingId)).toEqual([a, b]);
    press(b, 'wrong_match');
    well = () => true;
    await pass();
    await pass();
    expect(told).toEqual([]);
  });

  it('nor an older one of the listing itself that another channel had accepted', async () => {
    channel('phone');
    well = (name) => name === 'phone';
    for (const price of [9_000, 8_500]) {
      await read(a, price);
      await pass();
    }
    clock.advance(13 * 60 * MIN);
    well = () => false;
    await read(a, 9_000);
    expect(eventsOf(tmp.db)).toHaveLength(3);
    press(a, 'wrong_match');
    well = () => true;
    await pass();
    await pass();
    const first = ['phone price_drop a 9000', 'phone price_drop a 8500'];
    expect(told).toEqual([...first, 'hook price_drop a 8500']);
  });
});

/** Both listings came back while the watch was paused (another one has them read): one alert for both. */
async function backTogether(): Promise<void> {
  const out = { price: 10_000, availability: 'out' } as const;
  await read(a, out);
  await read(b, out);
  const reader = insertWatch(tmp.db, clock);
  follow(tmp.db, reader, a);
  follow(tmp.db, reader, b);
  const w = schema.watch;
  const paused = (pausedAt: string | null) =>
    tmp.db.orm.update(w).set({ pausedAt }).where(eq(w.id, watchId)).run();
  paused(clock.iso());
  await read(b, 10_000);
  await read(a, 9_900);
  paused(null);
  await read(b, 10_000);
  expect(eventsOf(tmp.db).map((e) => [e.kind, e.listingId])).toEqual([['restock', a]]);
}

it('a restock of a followed listing that it also stood for is told', async () => {
  well = () => false;
  await backTogether();
  await pass();
  press(a, 'wrong_match');
  well = () => true;
  for (let i = 0; i < 3; i++) {
    await read(b, 10_000);
    await pass();
  }
  expect(told).toEqual(['hook restock b 10000']);
});

it('one that a channel accepts while they press was told, and stands for both', async () => {
  channel('phone');
  await backTogether();
  // The phone's request is on its way when they press.
  well = (name) => {
    if (name === 'phone') press(a, 'wrong_match');
    return name === 'phone';
  };
  await pass();
  well = () => true;
  for (let i = 0; i < 3; i++) {
    await read(b, 10_000);
    await pass();
  }
  expect(told).toEqual(['phone restock a 9900']);
});

it('followed again, a deal that still stands is told once', async () => {
  well = () => false;
  await read(a, 9_000);
  await pass();
  press(a, 'exclude');
  press(a, 'track');
  well = () => true;
  for (let i = 0; i < 3; i++) {
    await read(a, 9_000);
    await pass();
  }
  expect(told).toEqual(['hook price_drop a 9000']);
});

it('the alert of another listing, or of another watch of the same one, is not touched', async () => {
  const rules = { targetPrice: { amountMinor: 9_500, currency: 'CAD' } };
  const second = insertWatch(tmp.db, clock, { rules });
  follow(tmp.db, second, a);
  well = () => false;
  await read(b, 9_300);
  await read(a, 9_000);
  await pass();
  press(a, 'wrong_match');
  well = () => true;
  await pass();
  await pass();
  expect([...told].sort()).toEqual(['hook price_drop a 9000', 'hook price_drop b 9300']);
  const e = schema.notificationEvent;
  const its = and(eq(e.watchId, second), eq(e.listingId, a));
  expect(tmp.db.orm.select().from(e).where(its).all()).toHaveLength(1);
});
