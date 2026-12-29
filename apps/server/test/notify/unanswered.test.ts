// An alert whose receiver takes each message and never says so (P2-S21b). It was sent again after
// 2, 5 and 15 s and every minute, for ever: about 5,000 copies a day on the person's phone. Now a
// receiver has 30 s to answer, the repeats are minutes and then hours apart, and the twelfth is the
// last. Real outbox passes, one a minute as the job runs them (fewer in the two longest walks); the
// clock, the timers (the request's own limit too) and the receivers are the test's, and channels run
// side by side on them. Each test makes its own of all these (`world`), and they stop with it.
import { schema } from '@agentic-dasher/db';
import { eq } from 'drizzle-orm';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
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
  | { readonly after: number; readonly status: number; readonly comeIn?: number }
  | 'silence'
  | 'reset'
  | 'refused'
  | 'no connection' // none within the platform's limit of 10 s, and a little more
  | 'stop';
interface Sent {
  readonly channel: string;
  readonly text: string;
  readonly at: number;
}

const failure = (code: string) =>
  new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });

/**
 * One test's own database, clock, timers, receivers and list of what was sent; no variable of this
 * file holds any of it. A test that runs into its time limit is not ended by the runner: its loop
 * would go on, and on shared variables it moved the clock of the tests after it. Here it finds that
 * its test is over and stops.
 */
function world() {
  const tmp = new TempDb();
  const clock = new FakeClock('2026-11-17T09:30:00.000Z');
  const timers = new FakeTimers(clock);
  const secrets = testSecrets();
  const started = clock.ms;
  const sent: Sent[] = [];
  /** What the runs' records say of the deliveries that ended without being accepted. */
  const ended: (string | null)[] = [];
  let answer: (request: Sent) => Answer = () => ({ after: 0, status: 200 });
  let stop = new AbortController();
  let finished = false;
  const limits = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const limit = new AbortController();
    timers.setTimeout(() => limit.abort(new DOMException('too late', 'TimeoutError')), ms);
    return limit.signal;
  });
  onTestFinished(() => {
    finished = true;
    limits.mockRestore();
    tmp.dispose();
  });

  /** One turn of the event loop, and the end of a loop whose test is over. */
  async function turn(): Promise<void> {
    await flush(1);
    if (finished) throw new Error('this test is over');
  }

  /** What the receivers do from now on. */
  const answers = (how: (request: Sent) => Answer): void => {
    answer = how;
  };
  const seconds = () => (clock.ms - started) / SEC;

  const receivers = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as {
      topic?: string;
      message?: string;
      text?: string;
    };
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
      if (how === 'no connection') {
        timers.setTimeout(() => reject(failure('UND_ERR_CONNECT_TIMEOUT')), 10.5 * SEC);
        return;
      }
      if (how === 'stop') stop.abort(new Error('the server stops'));
      else if (how !== 'silence') {
        const { after, status, comeIn } = how;
        const headers = comeIn === undefined ? undefined : { 'Retry-After': String(comeIn) };
        timers.setTimeout(() => resolve(new Response('{}', { status, headers })), after * SEC);
      }
    });
  }) as typeof fetch;

  const sleep = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      timers.setTimeout(resolve, ms);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });

  const service = () => createChannelService({ db: tmp.db, secrets, now: clock.now });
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
      await turn();
    }
    clock.ms = Math.max(clock.ms, until);
  }

  /**
   * The job's rhythm: a run at each minute, the next at a later one when a run took longer. A walk of
   * days asks for one at every so many seconds, as a machine that is awake only now and then.
   */
  async function runs(until: number, every = MIN): Promise<void> {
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
      for (await turn(); !over; await turn()) {
        const next = Math.min(timers.nextAt() ?? deadline, deadline);
        clock.ms = Math.max(clock.ms, next);
        if (next === deadline) stop.abort(new Error('the run reached its deadline'));
        timers.fireDue();
      }
      for (const d of (await run).deliveries) if (d.result === 'failed') ended.push(d.detail);
      await reach((Math.floor(seconds() / every) + 1) * every);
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

  return {
    ...{ tmp, clock, timers, sent, ended, answers, seconds },
    ...{ service, channel, record, runs, of, acceptedAt },
  };
}

describe.each(['webhook', 'ntfy'] as const)(
  'a receiver that takes and never answers, by %s',
  (type) => {
    it.each(['silence', 'reset'] as const)(
      '%s: twelve times at the most, further and further apart, and then no more',
      async (how) => {
        const { tmp, sent, ended, answers, service, channel, record, runs, of } = world();
        const phone = channel(type, 'phone');
        const event = record('drop');
        answers(() => how);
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
        answers(() => ({ after: 0, status: 200 }));
        service().setEnabled(PROFILE, phone, false);
        service().setEnabled(PROFILE, phone, true);
        record('later');
        await runs(26 * HOUR);
        expect(sent.map((s) => s.text)).toEqual([...Array(12).fill('drop'), 'later']);
        expect(of(phone, event)).toMatchObject([end]);
      },
    );

    it.each([10.5, 25])('an answer after %s s is waited for: one copy', async (after) => {
      const { sent, answers, channel, record, runs, of } = world();
      const phone = channel(type, 'phone');
      record('drop');
      answers(() => ({ after, status: 200 }));
      await runs(HOUR);
      expect(sent).toHaveLength(1);
      expect(of(phone)).toMatchObject([{ state: 'accepted', attempts: 1, unanswered: null }]);
    });
  },
);

describe('what is counted', () => {
  it('not a request that this app ended, however often', async () => {
    const { sent, answers, channel, record, runs, of } = world();
    const phone = channel('ntfy', 'phone');
    record('drop');
    answers(() => (sent.length <= 30 ? 'stop' : { after: 0, status: 200 }));
    await runs(40 * MIN);
    expect(of(phone)).toMatchObject([{ state: 'accepted', attempts: 31, unanswered: null }]);
  });

  it('not a refused connection: that alert is sent when the receiver is back', async () => {
    const { answers, channel, record, runs, of, acceptedAt } = world();
    const phone = channel('ntfy', 'phone');
    record('drop');
    answers((r) => (r.at < 60 * HOUR ? 'refused' : { after: 0, status: 200 }));
    // Each minute in the first hour and the last; between them each 10 min: 1,872 refused tries.
    await runs(HOUR);
    await runs(59 * HOUR, 10 * MIN);
    await runs(60 * HOUR + 2 * MIN);
    expect(of(phone)).toMatchObject([{ state: 'accepted', unanswered: null }]);
    expect(acceptedAt(phone)).toEqual([60 * HOUR]);
  });

  it('not a refused connection, however many there were: no number of them ends an alert', async () => {
    const { tmp, sent, answers, channel, record, runs, of } = world();
    const phone = channel('ntfy', 'phone');
    record('drop');
    tmp.db.orm
      .update(schema.delivery)
      .set({ attempts: 100_000, outcome: 'retry' })
      .where(eq(schema.delivery.channelId, phone))
      .run();
    answers(() => 'refused');
    await runs(MIN);
    expect(sent).toHaveLength(4);
    expect(of(phone)).toMatchObject([{ state: 'pending', attempts: 100_004, unanswered: null }]);
  });

  it('is kept over a restart, and the twelfth try may still be the one that is taken', async () => {
    const { tmp, sent, answers, channel, record, runs, of } = world();
    const phone = channel('webhook', 'phone');
    record('drop');
    answers(() => (sent.length < MAX_UNANSWERED ? 'silence' : { after: 0, status: 200 }));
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
    const { tmp, answers, channel, record, runs, of } = world();
    const phone = channel('webhook', 'phone');
    record('drop');
    tmp.db.orm
      .update(schema.delivery)
      .set({ attempts: 5_000, outcome: 'retry' })
      .where(eq(schema.delivery.channelId, phone))
      .run();
    answers(() => 'silence');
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

it('one that ends is the last of its run: the others go in the next, in their order', async () => {
  const { tmp, sent, answers, channel, record, runs, of } = world();
  const phone = channel('webhook', 'phone');
  const old = record('old');
  record('second');
  record('third');
  tmp.db.orm
    .update(schema.delivery)
    .set({ attempts: 11, outcome: 'retry', unanswered: 11 })
    .where(eq(schema.delivery.eventId, old))
    .run();
  answers((r) => (r.text === 'old' ? 'silence' : { after: 0, status: 200 }));
  await runs(MIN);
  expect(sent.map((s) => s.text)).toEqual(['old']);
  expect(of(phone, old)).toMatchObject([{ state: 'failed', endReason: 'unanswered' }]);
  await runs(2 * MIN);
  expect(sent.map((s) => s.text)).toEqual(['old', 'second', 'third']);
});

describe('once the channel accepts a message again', () => {
  const well: Answer = { after: 0, status: 200 };

  it.each(['webhook', 'ntfy'] as const)(
    'what waited for want of an answer comes at once, in the order it was recorded (%s)',
    async (type) => {
      const { sent, answers, seconds, channel, record, runs, acceptedAt } = world();
      const phone = channel(type, 'phone');
      answers(() => 'silence');
      for (let i = 0; i < 12; i++) {
        record(`old ${i}`);
        await runs((i + 1) * 40 * MIN);
      }
      answers(() => well);
      const back = seconds();
      record('new');
      const from = sent.length;
      await runs(back + 3 * MIN);
      expect(Math.max(...acceptedAt(phone))).toBeLessThanOrEqual(back + 2 * MIN);
      const texts = sent.slice(from).map((s) => s.text);
      expect(texts).toHaveLength(13);
      const woken = texts.slice(texts.indexOf('new') + 1).map((s) => Number(s.slice(4)));
      expect(woken.length).toBeGreaterThan(8);
      expect(woken).toEqual([...woken].sort((a, b) => a - b));
    },
  );

  it('one that alone is never answered is woken only every 4 h: twelve tries, over 12 h or more', async () => {
    const { sent, answers, channel, record, runs, of } = world();
    const phone = channel('ntfy', 'phone');
    const bad = record('bad');
    answers((r) => (r.text === 'bad' ? 'silence' : well));
    // Another message, which is accepted, and a run each 5 min.
    for (let n = 1; n <= 24 * 12; n++) {
      record(`other ${n}`);
      await runs(n * 5 * MIN, 5 * MIN);
    }
    const tries = sent.filter((s) => s.text === 'bad').map((s) => s.at);
    expect(tries).toHaveLength(MAX_UNANSWERED);
    const span = (tries.at(-1) as number) - (tries[0] as number);
    expect(span).toBeGreaterThanOrEqual(12 * HOUR);
    expect(span).toBeLessThan(18 * HOUR); // woken more than once
    expect(of(phone, bad)).toMatchObject([{ state: 'failed', endReason: 'unanswered' }]);
  });

  it('another channel’s messages keep their wait, and so does one that was given a time', async () => {
    const { sent, answers, channel, record, runs, of, acceptedAt } = world();
    const silent = channel('webhook', 'silent');
    record('first');
    answers((r) => (r.channel === 'silent' ? 'silence' : well));
    await runs(10 * MIN);
    const other = channel('ntfy', 'other');
    const before = of(silent);
    record('second');
    await runs(11 * MIN);
    expect(acceptedAt(other)).toHaveLength(1);
    expect(of(silent)[0]).toEqual(before[0]);

    // The receiver now names a time, 9 h, for the first; the second it takes.
    answers((r) =>
      r.channel === 'silent' && r.text === 'first'
        ? { after: 0, status: 429, comeIn: 9 * HOUR }
        : well,
    );
    await runs(40 * MIN);
    const given = of(silent)[0];
    expect(given).toMatchObject({ state: 'pending', unanswered: 3 });
    const asked = () => sent.filter((s) => s.channel === 'silent' && s.text === 'first').length;
    expect(asked()).toBe(4);
    // More than 4 h later, so that it is not spared only for having been woken a short time ago.
    await runs(4.9 * HOUR);
    record('third');
    await runs(5 * HOUR);
    expect(of(silent).map((d) => d.state)).toEqual(['pending', 'accepted', 'accepted']);
    expect(of(silent)[0]).toEqual(given);
    expect(asked()).toBe(4);
  });

  it('one that never went without an answer keeps the time it was given, however short', async () => {
    const { sent, answers, channel, record, runs, of } = world();
    const phone = channel('webhook', 'phone');
    const early = record('early');
    const early503: Answer = { after: 0, status: 503, comeIn: HOUR };
    answers((r) => (r.text === 'early' ? early503 : 'silence'));
    await runs(2 * MIN);
    const mute = record('mute');
    await runs(12 * MIN);
    expect(of(phone, mute)).toMatchObject([{ state: 'pending', unanswered: 3 }]);
    answers((r) => (r.text === 'early' ? early503 : well));
    const later = record('later');
    await runs(15 * MIN);
    expect(of(phone, later)).toMatchObject([{ state: 'accepted' }]);
    expect(of(phone, mute)).toMatchObject([{ state: 'accepted' }]);
    expect(of(phone, early)).toMatchObject([{ state: 'pending', unanswered: null, wokenAt: null }]);
    expect(sent.filter((s) => s.text === 'early')).toHaveLength(1);
  });

  it('one that is taken up in the same run has its turn there, and its try is counted', async () => {
    const { tmp, clock, answers, channel, record, runs, of } = world();
    const phone = channel('webhook', 'phone');
    const [a, b] = [record('a'), record('b')];
    answers(() => 'silence');
    await runs(MIN); // a
    await runs(2 * MIN); // b
    const due = new Date(clock.ms).toISOString();
    tmp.db.orm
      .update(schema.delivery)
      .set({ nextAttemptAt: due })
      .where(eq(schema.delivery.channelId, phone))
      .run();
    answers((r) => (r.text === 'a' ? well : 'silence'));
    await runs(3 * MIN);
    expect(of(phone, a)).toMatchObject([{ state: 'accepted' }]);
    expect(of(phone, b)).toMatchObject([{ state: 'pending', unanswered: 2, wokenAt: null }]);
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
    const { timers, sent, answers, channel, record, runs, of, acceptedAt } = world();
    const slow = channel('webhook', 'slow');
    for (let i = 0; i < 40; i++) record(`old ${i}`);
    const well = channel('ntfy', 'well');
    answers((r) => (r.channel === 'slow' ? how : { after: 0, status: 200 }));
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

  it('one where no connection is made is not a slow one: it keeps its four tries', async () => {
    const { sent, answers, channel, record, runs } = world();
    channel('webhook', 'phone');
    for (let i = 0; i < 6; i++) record(`old ${i}`);
    record('late');
    // 54 s for the six, then a try at 54, 66.5, 82 and 107.5 s: the last after a slow one's share.
    answers((r) => (r.text === 'late' ? 'no connection' : { after: 9, status: 200 }));
    await runs(MIN);
    expect(sent.filter((s) => s.text === 'late').map((s) => s.at)).toEqual([54, 66.5, 82, 107.5]);
  });

  it('and one that answers within 10 s keeps the whole run, as before', async () => {
    const { answers, channel, record, runs, acceptedAt } = world();
    const slow = channel('webhook', 'slow');
    for (let i = 0; i < 25; i++) record(`old ${i}`);
    answers(() => ({ after: 9, status: 200 }));
    await runs(4 * MIN);
    expect(Math.max(...acceptedAt(slow))).toBe(25 * 9);
  });
});

it('the words of the watch page say how often, and never that it did not arrive', () => {
  expect(t.delivery.unanswered).toContain(`sent ${MAX_UNANSWERED} times`);
  expect(t.delivery.unanswered).toContain('may have arrived');
  expect(t.delivery.unanswered).not.toMatch(/not delivered|undelivered|failed|lost/i);
});
