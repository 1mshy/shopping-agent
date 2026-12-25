// An alert whose receiver takes each message and never says so (P2-S21b). It was sent again after
// 2, 5 and 15 s and every minute, for ever: about 5,000 copies a day on the person's phone. Now a
// receiver has 30 s to answer, the repeats are minutes and then hours apart, and the twelfth is the
// last. Real outbox passes, one a minute as the job runs them; the clock, the timers (the request's
// own limit too) and the receivers are the test's, and channels run side by side on them.
import { schema } from '@agentic-dasher/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_UNANSWERED } from '../../../../packages/core/src/notify/retry.ts';
import { t } from '../../../web/src/strings.ts';
import { classifyFetchError } from '../../src/notify/adapters/http.ts';
import {
  createChannelService,
  deliveryStatus,
  gatingDeliveries,
  recordEvent,
  runOutboxPass,
} from '../../src/notify/index.ts';
import { FakeClock, FakeTimers, flush } from '../scheduler/harness.ts';
import { deliveriesOf, PROFILE, TempDb, testSecrets } from './harness.ts';

const SEC = 1_000;
const MIN = 60;
const HOUR = 60 * MIN;

/** What a receiver does with a message: how long it takes, and what the app then sees of it. */
type Answer =
  | { readonly after: number; readonly status: number }
  | 'silence'
  | 'reset'
  | 'refused'
  | 'stop';
interface Sent {
  readonly channel: string;
  readonly text: string;
  readonly at: number;
}

let tmp: TempDb;
let clock: FakeClock;
let timers: FakeTimers;
let secrets: ReturnType<typeof testSecrets>;
let started: number;
let sent: Sent[];
let answer: (request: Sent) => Answer;
let stop: AbortController;
/** What the runs' records say of the deliveries that ended without being accepted. */
let ended: (string | null)[];

beforeEach(() => {
  tmp = new TempDb();
  clock = new FakeClock('2026-11-17T09:30:00.000Z');
  timers = new FakeTimers(clock);
  secrets = testSecrets();
  started = clock.ms;
  sent = [];
  ended = [];
  answer = () => ({ after: 0, status: 200 });
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const limit = new AbortController();
    timers.setTimeout(() => limit.abort(new DOMException('too late', 'TimeoutError')), ms);
    return limit.signal;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  tmp.dispose();
});

const seconds = () => (clock.ms - started) / SEC;
const failure = (code: string) =>
  new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });

const receivers = (async (url: string, init: RequestInit) => {
  const body = JSON.parse(String(init.body)) as { topic?: string; message?: string; text?: string };
  const request: Sent = {
    channel: body.topic ?? new URL(url).pathname.slice(1),
    text: (body.message ?? body.text ?? '').trim(),
    at: seconds(),
  };
  sent.push(request);
  const how = answer(request);
  if (how === 'reset') throw failure('ECONNRESET');
  if (how === 'refused') throw failure('ECONNREFUSED');
  const signal = init.signal as AbortSignal;
  return await new Promise<Response>((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    if (how === 'stop') stop.abort(new Error('the server stops'));
    else if (how !== 'silence') {
      const { after, status } = how;
      timers.setTimeout(() => resolve(new Response('{}', { status })), after * SEC);
    }
  });
}) as typeof fetch;

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    timers.setTimeout(resolve, ms);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });

function channel(type: 'webhook' | 'ntfy', name: string): number {
  return service().create(PROFILE, {
    type,
    name,
    config:
      type === 'webhook'
        ? { url: `http://127.0.0.1:9/${name}` }
        : { serverUrl: 'http://127.0.0.1:9', topic: name },
  }).id;
}
const service = () => createChannelService({ db: tmp.db, secrets, now: clock.now });

function record(text: string): number {
  return recordEvent(tmp.db, {
    profileId: PROFILE,
    now: clock.now,
    event: { kind: 'system', key: `system:${text}`, text },
  }).event.id;
}

/** The time that is left until `target` seconds, with every timer due before it. */
async function reach(target: number): Promise<void> {
  const until = started + target * SEC;
  for (let next = timers.nextAt(); next !== undefined && next <= until; next = timers.nextAt()) {
    clock.ms = Math.max(clock.ms, next);
    timers.fireDue();
    await flush(1);
  }
  clock.ms = Math.max(clock.ms, until);
}

/** The job's rhythm: a run at each minute, the next at a later one when a run took longer. */
async function runs(until: number): Promise<void> {
  while (seconds() < until) {
    stop = new AbortController();
    const deadline = started + (seconds() + 5 * MIN) * SEC;
    let over = false;
    const run = runOutboxPass({
      db: tmp.db,
      secrets,
      now: clock.now,
      signal: stop.signal,
      sleep,
      fetch: receivers,
    }).finally(() => {
      over = true;
    });
    for (await flush(1); !over; await flush(1)) {
      const next = Math.min(timers.nextAt() ?? deadline, deadline);
      clock.ms = Math.max(clock.ms, next);
      if (next === deadline) stop.abort(new Error('the run reached its deadline'));
      timers.fireDue();
    }
    for (const d of (await run).deliveries) if (d.result === 'failed') ended.push(d.detail);
    await reach((Math.floor(seconds() / MIN) + 1) * MIN);
  }
}

const of = (channelId: number, event?: number) =>
  deliveriesOf(tmp.db).filter(
    (d) => d.channelId === channelId && (event === undefined || d.eventId === event),
  );
const acceptedAt = (channelId: number) =>
  of(channelId).map((d) =>
    d.acceptedAt === null ? Number.NaN : (Date.parse(d.acceptedAt) - started) / SEC,
  );

describe.each(['webhook', 'ntfy'] as const)(
  'a receiver that takes and never answers, by %s',
  (type) => {
    it.each(['silence', 'reset'] as const)(
      '%s: twelve times at the most, further and further apart, and then no more',
      async (how) => {
        const phone = channel(type, 'phone');
        const event = record('drop');
        answer = () => how;
        await runs(24 * HOUR);

        expect(sent).toHaveLength(MAX_UNANSWERED);
        const limit = how === 'silence' ? 30 : 0;
        const gaps = sent.slice(1).map((s, i) => s.at - (sent[i] as Sent).at - limit);
        for (const [i, minutes] of [1, 5, 15, 60, ...Array(7).fill(180)].entries()) {
          expect(gaps[i]).toBeGreaterThanOrEqual(minutes * MIN);
          expect(gaps[i]).toBeLessThan((minutes + 1) * MIN);
        }
        const end = {
          ...{ state: 'failed', outcome: 'failed', attempts: 12, unanswered: 12 },
          ...{ endReason: 'unanswered', nextAttemptAt: null, acceptedAt: null },
        };
        expect(of(phone)).toMatchObject([end]);
        expect(deliveryStatus(gatingDeliveries(tmp.db, event))).toBe('unanswered');
        expect(ended).toEqual([
          expect.stringContaining('sent 12 times without an answer, so it may have arrived'),
        ]);

        // Nothing wakes it: not time, not the channel off and on, not a receiver that is well again.
        answer = () => ({ after: 0, status: 200 });
        service().setEnabled(PROFILE, phone, false);
        service().setEnabled(PROFILE, phone, true);
        record('later');
        await runs(26 * HOUR);
        expect(sent.map((s) => s.text)).toEqual([...Array(12).fill('drop'), 'later']);
        expect(of(phone, event)).toMatchObject([end]);
      },
    );

    it.each([10.5, 25])('an answer after %s s is waited for: one copy', async (after) => {
      const phone = channel(type, 'phone');
      record('drop');
      answer = () => ({ after, status: 200 });
      await runs(HOUR);
      expect(sent).toHaveLength(1);
      expect(of(phone)).toMatchObject([{ state: 'accepted', attempts: 1, unanswered: null }]);
    });
  },
);

describe('what is counted', () => {
  it('not a request that this app ended, however often', async () => {
    const phone = channel('ntfy', 'phone');
    record('drop');
    answer = () => (sent.length <= 30 ? 'stop' : { after: 0, status: 200 });
    await runs(40 * MIN);
    expect(of(phone)).toMatchObject([{ state: 'accepted', attempts: 31, unanswered: null }]);
  });

  it('not a refused connection: that alert is sent when the receiver is back', async () => {
    const phone = channel('ntfy', 'phone');
    record('drop');
    answer = (r) => (r.at < 60 * HOUR ? 'refused' : { after: 0, status: 200 });
    await runs(60 * HOUR + 2 * MIN);
    expect(of(phone)).toMatchObject([{ state: 'accepted', unanswered: null }]);
    expect(acceptedAt(phone)).toEqual([60 * HOUR]);
  });

  it('is kept over a restart, and the twelfth try may still be the one that is taken', async () => {
    const phone = channel('webhook', 'phone');
    record('drop');
    answer = () => (sent.length < MAX_UNANSWERED ? 'silence' : { after: 0, status: 200 });
    await runs(2 * HOUR);
    const before = of(phone)[0]?.unanswered;
    expect(before).toBeGreaterThanOrEqual(4);
    tmp.restart();
    expect(of(phone)[0]?.unanswered).toBe(before);
    await runs(24 * HOUR);
    expect(sent).toHaveLength(12);
    expect(of(phone)).toMatchObject([
      { state: 'accepted', attempts: 12, unanswered: 11, endReason: null },
    ]);
  });

  it('is none for a delivery from before the count, whatever its attempts', async () => {
    const phone = channel('webhook', 'phone');
    record('drop');
    tmp.db.orm
      .update(schema.delivery)
      .set({ attempts: 5_000, outcome: 'retry' })
      .where(eq(schema.delivery.channelId, phone))
      .run();
    answer = () => 'silence';
    await runs(24 * HOUR);
    expect(of(phone)).toMatchObject([{ state: 'failed', attempts: 5_012, unanswered: 12 }]);
  });

  it.each([
    ['ECONNRESET', 'unanswered'],
    ['EPIPE', 'unanswered'],
    ['UND_ERR_SOCKET', 'unanswered'],
    ['UND_ERR_HEADERS_TIMEOUT', 'unanswered'],
    // Nothing was sent: no connection was made.
    ['UND_ERR_CONNECT_TIMEOUT', 'transport_error'],
    ['ETIMEDOUT', 'transport_error'],
    ['ECONNREFUSED', 'transport_error'],
    ['EADDRNOTAVAIL', 'transport_error'],
    ['ENETUNREACH', 'transport_error'],
    ['ENOTFOUND', 'transport_error'],
    ['CERT_HAS_EXPIRED', 'unclassified_error'],
  ])('%s: %s', (code, kind) => {
    expect(classifyFetchError(failure(code), false).attempt.kind).toBe(kind);
  });
});

describe('a slow channel does not hold the others', () => {
  // On main, where an answer after more than 10 s was not waited for, a new alert reached the well
  // channel within 120 s; with 30 s and no share of the run it would wait up to 5 min.
  it.each<[string, Answer]>([
    ['takes 25 s for each', { after: 25, status: 200 }],
    ['says 500 after 29 s', { after: 29, status: 500 }],
    ['never answers', 'silence'],
  ])('one that %s, with 40 waiting', async (_what, how) => {
    const slow = channel('webhook', 'slow');
    for (let i = 0; i < 40; i++) record(`old ${i}`);
    const well = channel('ntfy', 'well');
    answer = (r) => (r.channel === 'slow' ? how : { after: 0, status: 200 });
    const news = [10, 100, 200, 300, 400, 500, 600];
    for (const [i, at] of news.entries()) timers.setTimeout(() => record(`new ${i}`), at * SEC);
    await runs(30 * MIN);
    const waits = acceptedAt(well).map((at, i) => at - (news[i] as number));
    expect(waits).toHaveLength(news.length);
    for (const s of waits) expect(s).toBeLessThanOrEqual(120);
    // The slow one gets its own meanwhile, each once, where it takes them.
    if (how !== 'silence' && how !== 'stop' && typeof how === 'object' && how.status === 200) {
      expect(of(slow).every((d) => d.state === 'accepted')).toBe(true);
      expect(sent.filter((s) => s.channel === 'slow')).toHaveLength(47);
    }
  });

  it('and one that answers within 10 s keeps the whole run, as before', async () => {
    const slow = channel('webhook', 'slow');
    for (let i = 0; i < 25; i++) record(`old ${i}`);
    answer = () => ({ after: 9, status: 200 });
    await runs(4 * MIN);
    expect(Math.max(...acceptedAt(slow))).toBe(25 * 9);
  });
});

it('the words of the watch page say how often, and never that it did not arrive', () => {
  expect(t.delivery.unanswered).toContain(`sent ${MAX_UNANSWERED} times`);
  expect(t.delivery.unanswered).toContain('may have arrived');
  expect(t.delivery.unanswered).not.toMatch(/not delivered|undelivered|failed|lost/i);
});
