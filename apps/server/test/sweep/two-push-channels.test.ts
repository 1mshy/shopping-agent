// Two push channels, one of which stays bad (P2-S21b, S§5.8, S§5.11). An alert that ended without an
// answer on the phone still waited on the other channel, so it counted as on its way for as long as
// that one was refused: neither it nor a later deal was told, though the phone was well again. And
// where it is told again, the bad channel must not get every copy at once when it is back. The real
// sweep and the real outbox on one clock; the receivers are functions.
import { schema } from '@agentic-dasher/db';
import type { WatchDetail } from '@agentic-dasher/shared';
import { and, eq, lt } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  alertEventKey,
  createChannelService,
  gatingDeliveries,
  lastAcceptedAlert,
  PARKED_AT,
  recordEvent,
  replaceWaiting,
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
  observationsOf,
  PROFILE,
  Script,
  TempDb,
} from './harness.ts';

/** `reset`: the message may have been taken. `refused`: no connection was made. */
type Answer = 200 | 400 | 401 | 500 | 'reset' | 'refused';
interface Sent {
  readonly channel: string;
  readonly text: string;
  readonly answer: Answer;
}

let tmp: TempDb;
let clock: Clock;
let script: Script;
let url: string;
let listingId: number;
let watchId: number;
let sent: Sent[];
let answer: (channel: string, text: string) => Answer;
let secrets: ReturnType<typeof testSecrets>;

beforeEach(async () => {
  tmp = new TempDb();
  clock = new Clock();
  script = new Script();
  secrets = testSecrets();
  sent = [];
  answer = () => 200;
  listingId = insertListing(tmp.db, clock, { storeId: insertStore(tmp.db) });
  // A target, so that a price is a deal however long it has stood.
  const targetPrice = { amountMinor: 9_500, currency: 'CAD' };
  watchId = insertWatch(tmp.db, clock, { rules: { targetPrice } });
  follow(tmp.db, watchId, listingId);
  url = listingRow(tmp.db, listingId)?.urlCanonical as string;
  await read(10_000);
});
afterEach(() => tmp.dispose());

const channels = () => createChannelService({ db: tmp.db, secrets, now: clock.now });
function channel(name: string): number {
  const config = { url: `http://127.0.0.1:9/${name}` };
  return channels().create(PROFILE, { type: 'webhook', name, config }).id;
}
function offAndOn(channelId: number): void {
  channels().setEnabled(PROFILE, channelId, false);
  channels().setEnabled(PROFILE, channelId, true);
}

/** One read, half an hour after the last. */
async function read(price: number): Promise<void> {
  clock.advance(30 * MIN);
  script.push(url, { price });
  await checkListing(depsOf(tmp, clock, script.read), listingId, { force: true });
}

async function pass(between: () => Promise<void> = async () => {}): Promise<void> {
  await runOutboxPass({
    ...{ db: tmp.db, secrets, now: clock.now },
    sleep: async (ms) => {
      clock.advance(ms);
      await between();
    },
    fetch: (async (to: string, init: RequestInit) => {
      const name = new URL(to).pathname.slice(1);
      const { text } = JSON.parse(String(init.body)) as { text: string };
      const how = answer(name, text);
      sent.push({ channel: name, text, answer: how });
      if (typeof how === 'number') return new Response('{}', { status: how });
      const code = how === 'reset' ? 'ECONNRESET' : 'ECONNREFUSED';
      throw new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });
    }) as typeof fetch,
  });
}

/** That many reads at one price, a pass after each. */
async function reads(n: number, price: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    await read(price);
    await pass();
  }
}

function other(text: string): void {
  const event = { kind: 'system' as const, key: `system:${text}`, text };
  recordEvent(tmp.db, { profileId: PROFILE, now: clock.now, event });
}

/** The price alerts that the channel accepted, by the price each was for. */
const PRICES = /CA\$(\d+\.\d\d)/;
const isAlert = (s: Sent) => PRICES.test(s.text);
const told = (name: string) =>
  sent
    .filter((s) => s.channel === name && s.answer === 200 && isAlert(s))
    .map((s) => PRICES.exec(s.text)?.[1]);

const alerts = () => eventsOf(tmp.db).filter((e) => e.kind === 'price_drop');

/** The events whose message is still to be sent on the channel. */
function waitingOn(channelId: number): number[] {
  const d = schema.delivery;
  const due = and(eq(d.channelId, channelId), eq(d.state, 'pending'), lt(d.nextAttemptAt, '9999'));
  const rows = tmp.db.orm.select().from(d).where(due).orderBy(d.id).all();
  return rows.map((r) => r.eventId);
}

function endReasons(channelId: number): (string | null)[] {
  const d = schema.delivery;
  const rows = tmp.db.orm.select().from(d).where(eq(d.channelId, channelId)).orderBy(d.id).all();
  return rows.map((r) => r.endReason);
}

describe.each(['refused', 500] as const)(
  'beside a push channel that answers every try with %s',
  (bad) => {
    let phone: number;
    let hook: number;
    /** The alert at 90.00 has ended on the phone and waits on the other channel. */
    beforeEach(async () => {
      phone = channel('phone');
      hook = channel('hook');
      answer = (name) => (name === 'hook' ? bad : 'reset');
      await reads(50, 9_000);
      expect(endReasons(phone)).toEqual(['unanswered']);
      expect(waitingOn(hook)).toHaveLength(1);
      expect(alerts()).toHaveLength(1);
      answer = (name) => (name === 'hook' ? bad : 200);
    });

    it('an alert that ended on the phone is told there once the phone answers again', async () => {
      // Nothing says yet that the phone is well, so its own price is not repeated.
      await reads(4, 9_000);
      expect(told('phone')).toEqual([]);
      other('hello');
      await reads(2, 9_000);
      expect(told('phone')).toEqual(['90.00']);
      await reads(40, 9_000);
      expect(told('phone')).toEqual(['90.00']);
    });

    it('a new deal is told at once', async () => {
      await reads(2, 10_000);
      await reads(2, 9_300);
      expect(told('phone')).toEqual(['93.00']);
    });

    it('the other channel gets one message a price when it is back, however often it was told', async () => {
      // The phone takes the others and never answers this one: it ends and is told again.
      answer = (name, text) => (name === 'hook' ? bad : PRICES.test(text) ? 'reset' : 200);
      const waitingAlerts = () => waitingOn(hook).filter((id) => alerts().some((a) => a.id === id));
      for (let i = 0; i < 75; i++) {
        other(`other ${i}`);
        await reads(1, 9_000);
        expect(waitingAlerts()).toEqual([alerts().at(-1)?.id]);
      }
      expect(alerts().length).toBeGreaterThanOrEqual(4);
      for (let i = 0; i < 40; i++) {
        other(`more ${i}`);
        await reads(1, 9_300);
      }
      expect(waitingAlerts()).toHaveLength(2);
      answer = (name, text) => (name === 'phone' && PRICES.test(text) ? 'reset' : 200);
      const from = sent.length;
      await reads(1, 9_300);
      const got = sent.slice(from).filter((s) => s.channel === 'hook' && isAlert(s));
      expect(got).toHaveLength(2); // 90.00 and 93.00
    });
  },
);

it('one that is replaced while a pass is trying it is not tried again', async () => {
  const phone = channel('phone');
  const hook = channel('hook');
  answer = (name) => (name === 'hook' ? 500 : 'reset');
  await reads(50, 9_000);
  expect(endReasons(phone)).toEqual(['unanswered']);
  answer = (name, text) => (name === 'hook' && PRICES.test(text) ? 500 : 200);
  other('hello');
  await pass();
  const from = sent.length;
  let again = false;
  // Between the first try on the bad channel and its second, the sweep reads the price.
  await pass(async () => {
    if (!again) {
      again = true;
      answer = () => 200;
      await read(9_000);
    }
  });
  expect(alerts()).toHaveLength(2);
  await pass();
  const got = sent.slice(from).filter((s) => s.channel === 'hook' && isAlert(s));
  expect(got.map((s) => s.answer)).toEqual([500, 200]);
  expect(waitingOn(hook)).toEqual([]);
});

it('a channel switched off and on while a pass is trying it is not tried again by that pass', async () => {
  const hook = channel('hook');
  answer = () => 500;
  await read(9_000);
  let once = false;
  await pass(async () => {
    if (once) return;
    once = true;
    offAndOn(hook);
    answer = () => 200;
  });
  expect(once).toBe(true);
  expect(sent.map((s) => s.answer)).toEqual([500]);
  // What waited when it was switched off is not sent later either; the next deal is.
  await reads(2, 9_000);
  expect(told('hook')).toEqual([]);
  await reads(2, 8_500);
  expect(told('hook')).toEqual(['85.00']);
});

it('the watch page says "awaiting delivery" while another channel still waits, until none does', async () => {
  const phone = channel('phone');
  const hook = channel('hook');
  const watches = createWatchService({
    ...{ db: tmp.db, now: clock.now, market: () => CA },
    discover: async () => [],
  });
  const refresh = () => ({ runId: 1, joined: false });
  const app = createWatchRoutes({ db: tmp.db, watches, refresh });
  const page = async () => {
    const shown = (await (await app.request(`/watches/${watchId}`)).json()) as WatchDetail;
    return shown.watch.lastAlerts.price_drop?.delivery;
  };
  answer = (name) => (name === 'hook' ? 500 : 'reset');
  await reads(50, 9_000);
  expect(endReasons(phone)).toEqual(['unanswered']);
  expect(waitingOn(hook)).toEqual([alerts()[0]?.id]);
  expect(await page()).toBe('awaiting_delivery');
  channels().setEnabled(PROFILE, hook, false);
  expect(await page()).toBe('unanswered');
});

it('beside a bad channel that alone has the alert, a later deal that is not lower is held', async () => {
  const hook = channel('hook');
  answer = (name) => (name === 'hook' ? 500 : 200);
  await reads(2, 9_000);
  channel('phone');
  other('hello');
  await reads(26, 10_000); // past the 12 h
  await reads(4, 9_300);
  expect(sent.filter((s) => s.channel === 'phone' && s.answer === 200)).toHaveLength(1);
  expect(alerts()).toHaveLength(1);
  expect(waitingOn(hook)).toContain(alerts()[0]?.id);
  await reads(2, 8_500);
  expect(told('phone')).toEqual(['85.00']);
});

// P2-S32: the refusal is the end of the alert there, whatever the other channel still waits for.
describe.each([400, 401] as const)('the phone refuses for good (%s) beside a bad channel', (no) => {
  let hook: number;
  beforeEach(async () => {
    channel('phone');
    hook = channel('hook');
    answer = (name) => (name === 'hook' ? 500 : no);
    await reads(2, 9_000);
    expect(alerts()).toHaveLength(1);
  });

  it('for 12 h only a lower price is told, then any deal', async () => {
    answer = (name) => (name === 'hook' ? 500 : 200);
    await reads(4, 9_300);
    expect(alerts()).toHaveLength(1);
    await reads(22, 10_000);
    await reads(4, 9_300);
    expect(told('phone')).toEqual(['93.00']);
    expect(waitingOn(hook)).toEqual(alerts().map((e) => e.id));
  });

  it('while it lasts, the other channel keeps one message a price', async () => {
    await reads(80, 9_000);
    expect(alerts().length).toBeGreaterThan(2);
    expect(waitingOn(hook)).toEqual([alerts().at(-1)?.id]);
    answer = () => 200;
    await reads(3, 9_000);
    expect(told('hook')).toEqual(['90.00']);
  });
});

it('a message parked when its channel was switched off is not marked as replaced', async () => {
  const hook = channel('hook');
  answer = () => 'refused';
  await reads(1, 9_000);
  offAndOn(hook);
  const [first] = alerts();
  const d = schema.delivery;
  const its = and(eq(d.eventId, first?.id as number), eq(d.channelId, hook));
  const due = () => tmp.db.orm.select().from(d).where(its).get()?.nextAttemptAt;
  expect(due()).toBe(PARKED_AT);
  const { observationId, key } = eventsOf(tmp.db).find(
    (e) => e.id === first?.id,
  ) as typeof first & {
    observationId: number;
    key: string;
  };
  const event = {
    kind: 'price_drop' as const,
    key: `${key}:again`,
    watchId,
    listingId,
    observationId,
  };
  const again = recordEvent(tmp.db, { profileId: PROFILE, now: clock.now, event }).event.id;
  replaceWaiting(tmp.db, again);
  expect(waitingOn(hook)).toEqual([again]);
  // It still counts for nothing beside the app's own acceptance.
  expect(due()).toBe(PARKED_AT);
  expect(gatingDeliveries(tmp.db, first?.id as number).map((x) => x.channelId)).not.toContain(hook);
});

it('only the older alert of the same watch and rule is replaced', async () => {
  const phone = channel('phone');
  const hook = channel('hook');
  // The watch is told of a restock too; a second watch of the listing has a cooldown of 30 days.
  const w = schema.watch;
  tmp.db.orm.update(w).set({ restockEnabledAt: clock.iso() }).where(eq(w.id, watchId)).run();
  const rules = { targetPrice: { amountMinor: 9_500, currency: 'CAD' } };
  const slow = insertWatch(tmp.db, clock, { rules, cooldownS: 30 * 24 * 3_600 });
  follow(tmp.db, slow, listingId);
  await read(9_900);
  clock.advance(30 * MIN);
  script.push(url, { price: 9_000, availability: 'out' });
  await checkListing(depsOf(tmp, clock, script.read), listingId, { force: true });
  answer = (name) => (name === 'hook' ? 'refused' : 'reset');
  await reads(100, 9_000); // a run tries one of the three
  const first = eventsOf(tmp.db);
  expect(first.map((e) => [e.watchId, e.kind]).sort()).toEqual([
    [watchId, 'price_drop'],
    [watchId, 'restock'],
    [slow, 'price_drop'],
  ]);
  expect(endReasons(phone)).toEqual(['unanswered', 'unanswered', 'unanswered']);
  answer = (name) => (name === 'hook' ? 'refused' : 200);
  other('hello');
  await reads(2, 9_000);
  const again = alerts().at(-1)?.id as number;
  const kept = first.filter((e) => e.kind === 'restock' || e.watchId === slow).map((e) => e.id);
  const hello = eventsOf(tmp.db).find((e) => e.kind === 'system')?.id as number;
  expect(again).toBeGreaterThan(hello);
  expect(waitingOn(hook).sort((x, y) => x - y)).toEqual([...kept, hello, again]);
  // In the app each of them stands as before.
  const d = schema.delivery;
  const inApp = tmp.db.orm
    .select()
    .from(d)
    .all()
    .filter((r) => ![phone, hook].includes(r.channelId));
  expect(inApp.map((r) => r.state)).toEqual(inApp.map(() => 'accepted'));
});

it('the same amount in another currency is another price', async () => {
  const phone = channel('phone');
  await read(9_000);
  const [first] = alerts();
  const o = schema.priceObservation;
  const { id: _id, ...own } = observationsOf(tmp.db, listingId).at(-1) as typeof o.$inferSelect;
  const recorded = (currency: 'USD' | 'CAD') => {
    const observationId = tmp.db.orm
      .insert(o)
      .values({ ...own, currency })
      .returning()
      .get().id;
    const key = alertEventKey({ kind: 'price_drop', watchId, observationId });
    const event = { kind: 'price_drop' as const, key, watchId, listingId, observationId };
    const { id } = recordEvent(tmp.db, { profileId: PROFILE, now: clock.now, event }).event;
    replaceWaiting(tmp.db, id);
    return id;
  };
  const usd = recorded('USD');
  expect(waitingOn(phone)).toEqual([first?.id, usd]);
  const cad = recorded('CAD');
  expect(waitingOn(phone)).toEqual([usd, cad]);
  // The app's own copy is not a push: each alert keeps its own.
  const app = tmp.db.orm
    .select()
    .from(schema.channel)
    .where(eq(schema.channel.type, 'in_app'))
    .get();
  expect(waitingOn(app?.id as number)).toEqual([first?.id, usd, cad]);
});

it('an alert that was replaced on its only channel does not count as told by the app alone', async () => {
  const phone = channel('phone');
  answer = () => 'refused';
  await reads(2, 9_000);
  await reads(2, 8_500);
  expect(alerts()).toHaveLength(2);
  // The lower one ends without an answer while the first is still refused.
  const d = schema.delivery;
  const lower = and(eq(d.eventId, alerts()[1]?.id as number), eq(d.channelId, phone));
  const end = { state: 'failed', outcome: 'failed', nextAttemptAt: null } as const;
  tmp.db.orm
    .update(d)
    .set({ ...end, attempts: 12, unanswered: 12, endReason: 'unanswered' })
    .where(lower)
    .run();
  await reads(26, 9_000);
  expect(alerts()).toHaveLength(3);
  expect(waitingOn(phone)).toEqual([alerts()[2]?.id]);
  expect(lastAcceptedAlert(tmp.db, { profileId: PROFILE, watchId, kind: 'price_drop' })).toBeNull();
});

it('a repeated try is worded by what was read since the first', async () => {
  channel('phone');
  answer = () => 'reset';
  await reads(1, 9_000);
  expect(sent.map((s) => s.text)).toEqual([expect.stringContaining('CA$90.00')]);
  answer = () => 200;
  await reads(1, 10_000);
  const last = sent.at(-1)?.text as string;
  expect(last).toContain('This alert was for CA$90.00');
  expect(last.indexOf('CA$100.00')).toBeGreaterThanOrEqual(0);
  expect(last.indexOf('CA$100.00')).toBeLessThan(last.indexOf('CA$90.00'));
});
