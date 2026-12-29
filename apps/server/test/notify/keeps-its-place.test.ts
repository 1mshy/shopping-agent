// One message does not hold its channel, and one channel does not hold the others (P2-S21). A
// message that failed used to stand first again a minute later, so what was recorded after it was
// never sent; and a dead channel's backlog could fill the batch. The outbox passes run once a
// minute, as the job does; the clock and the receivers are the test's.
import { schema } from '@agentic-dasher/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createChannelService, recordEvent, runOutboxPass } from '../../src/notify/index.ts';
import { DEFAULT_REQUEST_TIMEOUT_MS } from '../../src/notify/outbox.ts';
import { deliveriesOf, FakeClock, PROFILE, TempDb, testSecrets } from './harness.ts';

const SEC = 1_000;
const MIN = 60 * SEC;

type Answer =
  | 'accept'
  | '500'
  | 'silence'
  | 'refused'
  | 'no name'
  | { readonly retryAfter: string };
interface Sent {
  readonly channel: string;
  readonly text: string;
  readonly at: number;
}

let tmp: TempDb;
let clock: FakeClock;
let secrets: ReturnType<typeof testSecrets>;
let started: number;
let sent: Sent[];
let answer: (request: Sent) => Answer;

beforeEach(() => {
  tmp = new TempDb();
  clock = new FakeClock();
  secrets = testSecrets();
  started = clock.ms;
  sent = [];
  answer = () => 'accept';
});
afterEach(() => tmp.dispose());

const seconds = () => (clock.ms - started) / SEC;

/** A receiver behind the platform's fetch; one that stays silent costs the request's 30 s. */
const receivers = (async (url: string, init: RequestInit) => {
  const body = JSON.parse(String(init.body)) as { topic?: string; message?: string; text?: string };
  const request: Sent = {
    channel: body.topic ?? new URL(url).pathname.slice(1),
    text: (body.message ?? body.text ?? '').trim(),
    at: seconds(),
  };
  sent.push(request);
  const how = answer(request);
  if (how === 'silence') {
    clock.ms += DEFAULT_REQUEST_TIMEOUT_MS;
    throw new DOMException('too late', 'TimeoutError');
  }
  if (how === 'refused' || how === 'no name') {
    const code = how === 'refused' ? 'ECONNREFUSED' : 'ENOTFOUND';
    throw new TypeError('fetch failed', { cause: Object.assign(new Error(how), { code }) });
  }
  if (how === 'accept') return new Response('{}');
  if (how === '500') return new Response('no', { status: 500 });
  return new Response('wait', { status: 429, headers: { 'retry-after': how.retryAfter } });
}) as typeof fetch;

function channel(type: 'webhook' | 'ntfy', name: string, secret?: string): number {
  const config =
    type === 'webhook'
      ? { url: `http://127.0.0.1:9/${name}` }
      : { serverUrl: 'http://127.0.0.1:9', topic: name };
  return createChannelService({ db: tmp.db, secrets, now: clock.now }).create(PROFILE, {
    type,
    name,
    config,
    ...(secret === undefined ? {} : { secret }),
  }).id;
}

function record(text: string): number {
  return recordEvent(tmp.db, {
    profileId: PROFILE,
    now: clock.now,
    event: { kind: 'system', key: `system:${text}`, text },
  }).event.id;
}

const run = (batchSize?: number) =>
  runOutboxPass({
    db: tmp.db,
    secrets,
    now: clock.now,
    sleep: clock.sleep,
    fetch: receivers,
    ...(batchSize === undefined ? {} : { batchSize }),
  });

/** The job's rhythm: a pass at each minute, the next one at once when a pass took longer. */
async function passes(until: number, batchSize?: number): Promise<void> {
  while (seconds() < until) {
    const slot = Math.floor(seconds() / 60) + 1;
    await run(batchSize);
    clock.ms = Math.max(clock.ms, started + slot * MIN);
  }
}

const of = (channelId: number) => deliveriesOf(tmp.db).filter((d) => d.channelId === channelId);
const acceptedAt = (channelId: number) =>
  of(channelId).map((d) =>
    d.acceptedAt === null ? null : (Date.parse(d.acceptedAt) - started) / SEC,
  );

describe.each(['webhook', 'ntfy'] as const)('a message that keeps failing, by %s', (type) => {
  it.each(['500', 'silence'] as const)(
    'does not hold what was recorded after it (%s)',
    async (how) => {
      const phone = channel(type, 'phone');
      for (const text of ['first', 'second', 'third']) record(text);
      answer = (r) => (r.text === 'first' ? how : 'accept');
      await passes(5 * 60);
      const [first, ...others] = acceptedAt(phone);
      expect(first).toBeNull();
      expect(others).toHaveLength(2);
      for (const at of others) expect(at ?? Number.NaN).toBeLessThanOrEqual(120);
      // It is not given up: it has its turn at every pass once it is alone, or by its own waits where
      // the receiver may have taken it (unanswered.test.ts).
      const attempts = how === '500' ? 20 : 2;
      expect(of(phone)[0]).toMatchObject({ state: 'pending', outcome: 'retry', attempts });
    },
  );

  it.each(['500', 'silence'] as const)(
    'nor when the others fail for one pass as well (%s)',
    async (how) => {
      const phone = channel(type, 'phone');
      for (const text of ['first', 'second', 'third', 'fourth', 'fifth']) record(text);
      const inAPass = how === '500' ? 4 : 1;
      const tries = new Map<string, number>();
      answer = (r) => {
        const n = (tries.get(r.text) ?? 0) + 1;
        tries.set(r.text, n);
        return r.text === 'first' || n <= inAPass ? how : 'accept';
      };
      await passes(10 * 60);
      const [first, ...others] = acceptedAt(phone);
      expect(first).toBeNull();
      // Five turns of one failing message each, then all that are well in one pass.
      expect(others).toHaveLength(4);
      for (const at of others) expect(at ?? Number.NaN).toBeLessThanOrEqual(400);
    },
  );

  it('is not starved by new ones: it has its turn again after those that were waiting', async () => {
    const phone = channel(type, 'phone');
    record('old');
    // Every message fails in its first pass; the old one is well after 5 min.
    const first = new Map<string, number>();
    answer = (r) => {
      if (!first.has(r.text)) first.set(r.text, r.at);
      const age = r.at - (first.get(r.text) ?? 0);
      return age < (r.text === 'old' ? 300 : 50) ? '500' : 'accept';
    };
    for (let i = 0; i < 15; i++) {
      record(`new ${i}`);
      await passes((i + 1) * 60);
    }
    expect(acceptedAt(phone)[0] ?? Number.NaN).toBeLessThanOrEqual(600);
  });
});

describe('the place of a delivery in its channel’s queue', () => {
  it('stays what it was when another one failed, and the failed one goes last', async () => {
    const phone = channel('webhook', 'phone');
    record('first');
    clock.advance(1_000);
    record('second');
    clock.advance(1_000);
    answer = () => '500';
    const before = of(phone).map((d) => d.nextAttemptAt);
    await run();
    const after = of(phone);
    expect(after[1]).toMatchObject({ nextAttemptAt: before[1], attempts: 0, outcome: null });
    expect(after[0]).toMatchObject({ nextAttemptAt: new Date(clock.ms).toISOString() });
    expect(sent.map((s) => s.text)).toEqual(['first', 'first', 'first', 'first']);
  });

  it('is the order of recording at a receiver that is well, over several batches too', async () => {
    channel('webhook', 'phone');
    channel('ntfy', 'tablet');
    const texts = Array.from({ length: 9 }, (_, i) => `alert ${i}`);
    for (const text of texts) {
      record(text);
      if (text === 'alert 4') clock.advance(500);
    }
    await passes(6 * 60, 7);
    expect(sent.filter((s) => s.channel === 'phone').map((s) => s.text)).toEqual(texts);
    expect(sent.filter((s) => s.channel === 'tablet').map((s) => s.text)).toEqual(texts);
  });

  it.each(['refused', 'no name'] as const)(
    'is the order of recording after an outage in which nothing connected (%s)',
    async (how) => {
      // Three prices of one product: the one that arrives last is the one that is read as current.
      const phone = channel('ntfy', 'phone');
      const prices = ['100.00', '90.00', '80.00'];
      answer = (r) => (r.at < 300 ? how : 'accept');
      for (const [i, price] of prices.entries()) {
        record(price);
        await passes((i + 1) * 60);
      }
      expect(new Set(of(phone).map((d) => d.nextAttemptAt)).size).toBe(1);
      await passes(7 * 60);
      expect(sent.filter((s) => s.at >= 300).map((s) => s.text)).toEqual(prices);
      expect(acceptedAt(phone)).toEqual([300, 300, 300]);
    },
  );

  it('gives way to a time the channel gave: nothing goes to it before, and then all does', async () => {
    const phone = channel('webhook', 'phone');
    const tablet = channel('webhook', 'tablet');
    for (const text of ['first', 'second', 'third']) record(text);
    answer = (r) => (r.channel === 'phone' && r.at < 3_600 ? { retryAfter: '3600' } : 'accept');
    await run();
    const until = new Date(started + 3_600 * SEC).toISOString();
    expect(of(phone).map((d) => d.nextAttemptAt)).toEqual([until, until, until]);
    expect(of(tablet).every((d) => d.state === 'accepted')).toBe(true);
    clock.ms = started + 60 * SEC;
    await passes(3_720);
    const toPhone = sent.filter((s) => s.channel === 'phone');
    expect(toPhone.map((s) => [s.text, s.at])).toEqual([
      ['first', 0],
      ['first', 3_600],
      ['second', 3_600],
      ['third', 3_600],
    ]);
  });
});

describe('a dead channel with a backlog', () => {
  const BATCH = 4;
  it.each(
    (['500', 'silence', 'refused', 'unavailable'] as const).flatMap((how) =>
      [1, BATCH - 1, BATCH, 3 * BATCH].map((backlog) => ({ how, backlog })),
    ),
  )('does not keep another channel or the app waiting: $how, $backlog', async (c) => {
    const dead = channel('webhook', 'dead', 'whsec_abcdef');
    for (let i = 0; i < c.backlog; i++) record(`old ${i}`);
    const well = channel('ntfy', 'well');
    if (c.how === 'unavailable') {
      // Its secret no longer decrypts (the key changed).
      tmp.db.orm
        .update(schema.channel)
        .set({ secretEnc: testSecrets().encrypt('x') })
        .where(eq(schema.channel.id, dead))
        .run();
    }
    answer = (r) =>
      r.channel === 'dead' && c.how !== 'unavailable' ? (c.how as Answer) : 'accept';
    // The app has taken its own backlog and the dead channel failed for a while; then alerts come.
    await passes(10 * 60, BATCH);
    const pending = deliveriesOf(tmp.db).filter((d) => d.state === 'pending');
    expect(pending.map((d) => d.channelId)).toEqual(Array(c.backlog).fill(dead));
    for (const text of ['new 1', 'new 2']) {
      const from = seconds();
      const event = record(text);
      await passes(from + 60, BATCH);
      const rows = deliveriesOf(tmp.db).filter((d) => d.eventId === event);
      expect(rows).toHaveLength(3);
      for (const d of rows) {
        expect(d.state).toBe(d.channelId === dead ? 'pending' : 'accepted');
      }
      expect(rows.some((d) => d.channelId === well)).toBe(true);
    }
    expect(deliveriesOf(tmp.db).filter((d) => d.state === 'failed')).toEqual([]);
  });

  it('does not keep another channel of its own kind waiting: each channel has a turn', async () => {
    const dead = channel('webhook', 'dead');
    for (let i = 0; i < 3 * BATCH; i++) record(`old ${i}`);
    const well = channel('webhook', 'well');
    answer = (r) => (r.channel === 'dead' ? '500' : 'accept');
    await passes(10 * 60, BATCH);
    record('new');
    await run(BATCH);
    // In the first pass; the dead channel's waits move the one clock of this test meanwhile.
    expect(of(well)).toMatchObject([{ state: 'accepted', attempts: 1 }]);
    expect(of(dead).every((d) => d.state === 'pending')).toBe(true);
  });
});
