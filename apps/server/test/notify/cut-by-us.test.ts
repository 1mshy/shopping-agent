// A push that this app cuts off itself while it is on its way (P2-S20): the outbox run is ended by
// its deadline, because the machine slept or its clock was put forward or the queue was long, or
// the server stops. It ended `failed` and was never sent again. Real scheduler and outbox; the
// clock, the timers (the request's own 30 s limit too) and, but for one test, the receivers are
// the test's. Each test makes its own of all these (`world`), and they stop with it.
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  alertEventKey,
  createChannelService,
  outboxJob,
  PARKED_AT,
  recordEvent,
  runOutboxPass,
} from '../../src/notify/index.ts';
import { createScheduler } from '../../src/scheduler/index.ts';
import { FakeClock, FakeTimers, flush, moveClock, runsOf } from '../scheduler/harness.ts';
import {
  deliveriesOf,
  FakeServer,
  PROFILE,
  seedAlertRecords,
  TempDb,
  testSecrets,
} from './harness.ts';

const SEC = 1_000;
const MIN = 60 * SEC;

interface Sent {
  readonly channel: 'webhook' | 'ntfy' | 'other';
  /** Which alert, by the order of recording; only a webhook says (its key). */
  readonly alert: number;
  /** The how-manieth request for this channel. */
  readonly n: number;
  readonly key: string | null;
  /** Seconds awake since the start. */
  readonly at: number;
}
type Answer = 'accept' | 'never' | { readonly afterMs: number };

/**
 * One test's own database, clock, timers, server and lists; no variable of this file holds any of it.
 * A test that runs into its time limit is not ended by the runner: its loop would go on, and on shared
 * variables it moved the clock of the tests after it. Here it finds that its test is over and stops.
 */
function world() {
  const tmp = new TempDb();
  const clock = new FakeClock('2026-11-17T09:30:10.000Z');
  const timers = new FakeTimers(clock);
  const secrets = testSecrets();
  let asleep = 0;
  const started = clock.ms;
  const errors: unknown[] = [];
  const sent: Sent[] = [];
  const events: number[] = [];
  const records = seedAlertRecords(tmp.db, { observations: 40 });
  let scheduler: ReturnType<typeof createScheduler> | undefined;
  let over = false;
  // The request's own limit runs on the test's timers, as every other timer here.
  const limits = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const limit = new AbortController();
    timers.setTimeout(() => limit.abort(new DOMException('too late', 'TimeoutError')), ms);
    return limit.signal;
  });
  const stopServer = async () => scheduler?.stop();
  onTestFinished(async () => {
    over = true;
    const stopping = stopServer();
    await pass(10 * SEC, true);
    await stopping;
    limits.mockRestore();
    tmp.dispose();
  });

  /** Seconds awake since the start of the test. */
  const awake = () => (clock.ms - started - asleep) / SEC;

  /**
   * Time passes awake: every timer when it is due, one after another as Node runs them. Not once the
   * test is over, but for the `ending` itself.
   */
  async function pass(ms: number, ending = false): Promise<void> {
    const target = clock.ms + ms;
    for (;;) {
      await flush(2);
      if (over && !ending) throw new Error('this test is over');
      const next = timers.nextAt();
      if (next === undefined || next > target) break;
      clock.ms = Math.max(clock.ms, next);
      timers.fireDue();
    }
    clock.ms = target;
    await flush(2);
  }

  /** macOS asleep: the time of day and the timers' clock both go on, so all is due at the wake. */
  function sleepMac(ms: number): void {
    clock.ms += ms;
    asleep += ms;
  }
  /** A clock put forward, and a sleep on Linux: the time of day alone moves. */
  function stepForward(ms: number): void {
    moveClock(clock, [timers], ms);
    asleep += ms;
  }

  function channel(type: 'webhook' | 'ntfy', where: string): number {
    const service = createChannelService({ db: tmp.db, secrets, now: clock.now });
    return type === 'webhook'
      ? service.create(PROFILE, {
          type,
          name: where,
          config: { url: `http://127.0.0.1:9/${where}` },
        }).id
      : service.create(PROFILE, {
          type,
          name: where,
          config: { serverUrl: 'http://127.0.0.1:9', topic: where },
        }).id;
  }

  function recordAlert(): void {
    const observationId = records.observationIds[events.length] as number;
    const { watchId, listingId } = records;
    const key = alertEventKey({ kind: 'price_drop', watchId, observationId });
    events.push(
      recordEvent(tmp.db, {
        profileId: PROFILE,
        now: clock.now,
        event: { kind: 'price_drop', key, watchId, listingId, observationId },
      }).event.id,
    );
  }

  const delivery = (alert: number, channelId: number) =>
    deliveriesOf(tmp.db).find((d) => d.eventId === events[alert] && d.channelId === channelId);

  /** Receivers that answer as told; a request that gets no answer ends when its signal does. */
  function receivers(answer: (request: Sent) => Answer): typeof fetch {
    return (async (url: string, init: RequestInit) => {
      const key = (init.headers as Record<string, string>)['idempotency-key'] ?? null;
      const name = url.endsWith('/other') ? 'other' : key === null ? 'ntfy' : 'webhook';
      const request: Sent = {
        channel: name,
        alert: records.observationIds.indexOf(Number(key?.split(':')[4])),
        n: sent.filter((s) => s.channel === name).length + 1,
        key,
        at: awake(),
      };
      sent.push(request);
      const how = answer(request);
      if (how === 'accept') return new Response('{}');
      const signal = init.signal as AbortSignal;
      return await new Promise<Response>((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        if (how !== 'never') timers.setTimeout(() => resolve(new Response('{}')), how.afterMs);
      });
    }) as typeof fetch;
  }

  function sleepOnTimers(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      const handle = timers.setTimeout(resolve, ms);
      signal.addEventListener(
        'abort',
        () => {
          timers.clearTimeout(handle);
          reject(signal.reason);
        },
        { once: true },
      );
    });
  }

  async function startServer(fetchHere: typeof fetch): Promise<void> {
    scheduler = createScheduler({
      db: tmp.db,
      now: clock.now,
      monotonic: clock.monotonic,
      timers,
      onError: (error) => errors.push(error),
    });
    scheduler.register(
      outboxJob({ db: tmp.db, secrets, now: clock.now, sleep: sleepOnTimers, fetch: fetchHere }),
    );
    scheduler.start();
    await pass(SEC);
  }

  /** Awake, second by second, until `done` or the seconds are over; the seconds it took. */
  async function until(done: () => boolean, seconds: number): Promise<number> {
    let n = 0;
    while (!done() && n < seconds) {
      await pass(SEC);
      n += 1;
    }
    return n;
  }

  return {
    ...{ tmp, clock, secrets, errors, sent, events, awake, pass, sleepMac, stepForward },
    ...{ channel, recordAlert, delivery, receivers, sleepOnTimers, startServer, stopServer, until },
  };
}
type World = ReturnType<typeof world>;

describe('a push on its way when the machine sleeps or its clock is put forward', () => {
  const cases = [
    ...[6, 8, 9.5].flatMap((minutes) => [
      { what: `a sleep of ${minutes} min`, behind: 0, go: 'sleepMac', ms: minutes * MIN } as const,
      {
        what: `a clock put forward by ${minutes} min`,
        behind: 0,
        go: 'stepForward',
        ms: minutes * MIN,
      } as const,
    ]),
    // The case that PR 180 left open: the run begins while the clock is behind.
    {
      what: 'a clock 8 min behind put right',
      behind: 8 * MIN,
      go: 'stepForward',
      ms: 8 * MIN,
    } as const,
  ];

  it.each(cases)('$what: it is sent again within 90 s awake, under the same key', async (c) => {
    const w = world();
    const { errors, sent, pass, stepForward, channel, recordAlert } = w;
    const { delivery, receivers, startServer, until } = w;
    const hook = channel('webhook', 'hook');
    const phone = channel('ntfy', 'phone');
    // The receivers take the first message, and their answer never comes.
    await startServer(receivers((r) => (r.n === 1 ? 'never' : 'accept')));
    stepForward(-c.behind);
    recordAlert();
    await until(() => sent.length === 2, 120);
    await pass(1.5 * SEC);
    w[c.go](c.ms);
    const all = () => [hook, phone].map((id) => delivery(0, id));
    const took = await until(() => all().every((d) => d?.state === 'accepted'), 300);

    expect(all()).toMatchObject([
      { state: 'accepted', attempts: 2 },
      { state: 'accepted', attempts: 2 },
    ]);
    // The outbox runs each minute, and the scheduler looks again after 30 s at most.
    expect(took).toBeLessThanOrEqual(90);
    // Twice, since the receiver had it: only the webhook's key lets one be dropped.
    const hooks = sent.filter((s) => s.channel === 'webhook');
    expect(hooks).toHaveLength(2);
    expect(new Set(hooks.map((s) => s.key)).size).toBe(1);
    expect(sent.filter((s) => s.channel === 'ntfy')).toHaveLength(2);
    expect(errors).toEqual([]);
  });

  it('two naps of 2.5 min with 3 s awake between them: it is sent after the second', async () => {
    const { errors, sent, pass, sleepMac, channel, recordAlert, ...w } = world();
    const { delivery, receivers, startServer, until } = w;
    const hook = channel('webhook', 'hook');
    let away = true;
    await startServer(receivers(() => (away ? 'never' : 'accept')));
    recordAlert();
    await until(() => sent.length === 1, 60);
    await pass(1.5 * SEC);
    sleepMac(2.5 * MIN);
    await pass(3 * SEC);
    sleepMac(2.5 * MIN);
    await pass(3 * SEC);
    away = false;
    const took = await until(() => delivery(0, hook)?.state === 'accepted', 600);
    // Each nap ran a request past its own limit, not the run past its deadline: two tries without an
    // answer, and 5 min after the second (unanswered.test.ts).
    expect(delivery(0, hook)).toMatchObject({ state: 'accepted', attempts: 3, unanswered: 2 });
    expect(took).toBeLessThanOrEqual(30 + 5 * 60 + 60);
    expect(errors).toEqual([]);
  });

  it('a queue that a slow receiver does not finish in 5 min loses none, with no sleep at all', async () => {
    const { tmp, sent, events, channel, recordAlert, ...w } = world();
    const { receivers, startServer, until } = w;
    const hook = channel('webhook', 'hook');
    await startServer(receivers(() => ({ afterMs: 9 * SEC })));
    for (let i = 0; i < 40; i++) recordAlert();
    // The table is read once a second, not once a second for each of the 40: that was most of this
    // test's time, and past its 5 s on a busy machine.
    const states = () => {
      const rows = deliveriesOf(tmp.db).filter((d) => d.channelId === hook);
      const byEvent = new Map(rows.map((d) => [d.eventId, d.state]));
      return events.map((id) => byEvent.get(id));
    };
    await until(() => states().every((s) => s === 'accepted'), 600);
    expect(states()).toEqual(events.map(() => 'accepted'));
    expect(runsOf(tmp.db, 'notify-outbox').filter((r) => r.status === 'timed_out')).toHaveLength(1);
    // The one that was on its way at the deadline is the one sent twice.
    expect(sent).toHaveLength(41);
    // About eight minutes of the test's clock, second by second: 1.3 s alone, over 5 s on CI twice.
  }, 30_000);
});

describe('a push on its way when the server is stopped', () => {
  it('is pending with the true reason, and sent again after the next start', async () => {
    const { tmp, clock, secrets, pass, recordAlert, delivery, startServer, stopServer } = world();
    // The platform's fetch and a real socket: the abort has to be known by what fetch throws.
    const server = await new FakeServer([
      { status: 200, before: () => new Promise<void>(() => {}) },
    ]).start();
    // The clock is the test's and the socket is not: no second passes while a request is open.
    let open = 0;
    const counted = (async (url: string, init: RequestInit) => {
      open += 1;
      try {
        const answer = await fetch(url, init);
        return new Response(await answer.text(), { status: answer.status });
      } finally {
        open -= 1;
      }
    }) as typeof fetch;
    try {
      const hook = createChannelService({ db: tmp.db, secrets, now: clock.now }).create(PROFILE, {
        type: 'webhook',
        name: 'hook',
        config: { url: server.url },
      }).id;
      await startServer(counted);
      recordAlert();
      await pass(50 * SEC);
      await expect.poll(() => server.received.length).toBe(1);
      await stopServer();

      expect(delivery(0, hook)).toMatchObject({ state: 'pending', outcome: 'retry', attempts: 1 });
      const detail = runsOf(tmp.db, 'notify-outbox').at(-1)?.detail;
      expect(detail).toMatchObject({
        failed: 0,
        retry: 1,
        problems: [
          {
            result: 'retry',
            errorClass: 'stopped',
            detail: 'stopped by this app before the channel answered',
          },
        ],
      });

      await startServer(counted);
      for (let i = 0; i < 100 && delivery(0, hook)?.state !== 'accepted'; i++) {
        await pass(SEC);
        await expect.poll(() => open).toBe(0);
      }
      expect(delivery(0, hook)).toMatchObject({ state: 'accepted', attempts: 2 });
      expect(new Set(server.received.map((r) => r.headers['idempotency-key'])).size).toBe(1);
      expect(server.received).toHaveLength(2);
    } finally {
      await server.stop();
    }
  });
});

it('a request that ran out of its own 30 s is not called stopped by this app', async () => {
  const { tmp, clock, secrets, pass, channel, recordAlert, receivers, sleepOnTimers } = world();
  const hook = channel('webhook', 'hook');
  recordAlert();
  const running = runOutboxPass({
    db: tmp.db,
    secrets,
    now: clock.now,
    sleep: sleepOnTimers,
    fetch: receivers(() => 'never'),
  });
  await pass(2 * MIN);
  expect((await running).deliveries.find((d) => d.channelId === hook)).toMatchObject({
    result: 'retry',
    attempts: 1,
    errorClass: 'unanswered',
    detail: 'no answer came before the deadline',
  });
});

describe('a refusal is an answer, also when the run is cut in the same moment', () => {
  const refusal = (status: number) => () =>
    Promise.resolve(
      // Its text is cut off with the run.
      new Response(new ReadableStream({ pull: (c) => c.error(new Error('cut')) }), { status }),
    );
  const certificate = (code: string) => () =>
    Promise.reject(
      new TypeError('fetch failed', { cause: Object.assign(new Error('certificate'), { code }) }),
    );
  const refusals = [
    { what: '401', answer: refusal(401), errorClass: 'auth' },
    { what: '403', answer: refusal(403), errorClass: 'auth' },
    { what: '404', answer: refusal(404), errorClass: 'payload' },
    { what: '400', answer: refusal(400), errorClass: 'payload' },
    {
      what: 'an expired certificate',
      answer: certificate('CERT_HAS_EXPIRED'),
      errorClass: 'unclassified',
    },
    {
      what: "another host's certificate",
      answer: certificate('ERR_TLS_CERT_ALTNAME_INVALID'),
      errorClass: 'unclassified',
    },
  ];

  it.each(
    refusals.flatMap((r) => [
      { ...r, when: 'alone', cut: false },
      { ...r, when: 'just before the cut', cut: true },
    ]),
  )('$what, $when: failed at the first answer, never asked again', async (c) => {
    const { tmp, clock, secrets, sent, channel, recordAlert, ...w } = world();
    const { delivery, receivers, sleepOnTimers } = w;
    const hook = channel('webhook', 'hook');
    recordAlert();
    const run = new AbortController();
    let requests = 0;
    const pass = () =>
      runOutboxPass({
        db: tmp.db,
        secrets,
        now: clock.now,
        signal: run.signal,
        sleep: sleepOnTimers,
        fetch: (() => {
          requests += 1;
          const answered = c.answer();
          if (c.cut) run.abort(Object.assign(new Error('deadline'), { name: 'DeadlineReached' }));
          return answered;
        }) as typeof fetch,
      });
    const result = await pass();
    expect(result.deliveries.find((d) => d.channelId === hook)).toMatchObject({
      result: 'failed',
      errorClass: c.errorClass,
    });
    expect(delivery(0, hook)).toMatchObject({ state: 'failed', attempts: 1, nextAttemptAt: null });

    clock.ms += 24 * 60 * MIN;
    await runOutboxPass({
      db: tmp.db,
      secrets,
      now: clock.now,
      sleep: sleepOnTimers,
      fetch: receivers(() => 'accept'),
    });
    expect(requests).toBe(1);
    expect(sent).toEqual([]);
  });
});

describe('what stands already when the run is cut', () => {
  const cutOff = () => new ReadableStream({ pull: (c) => c.error(new Error('cut')) });

  /** One pass; `during` runs while the request is on its way, and may answer it; then the cut. */
  async function cutPass(
    { tmp, clock, secrets, sleepOnTimers }: World,
    during: () => Response | undefined,
  ) {
    const run = new AbortController();
    const reason = Object.assign(new Error('deadline'), { name: 'DeadlineReached' });
    await runOutboxPass({
      db: tmp.db,
      secrets,
      now: clock.now,
      signal: run.signal,
      sleep: sleepOnTimers,
      fetch: (async () => {
        const answer = during();
        run.abort(reason);
        if (answer === undefined) throw reason;
        return answer;
      }) as typeof fetch,
    });
  }
  const laterPass = ({ tmp, clock, secrets, sleepOnTimers, receivers }: World) =>
    runOutboxPass({
      db: tmp.db,
      secrets,
      now: clock.now,
      sleep: sleepOnTimers,
      fetch: receivers(() => 'accept'),
    });

  it('a 200 whose text is cut off is accepted, and not sent again', async () => {
    const w = world();
    const { clock, sent, channel, recordAlert, delivery } = w;
    const hook = channel('webhook', 'hook');
    recordAlert();
    await cutPass(w, () => new Response(cutOff(), { status: 200 }));
    expect(delivery(0, hook)).toMatchObject({ state: 'accepted', attempts: 1 });
    clock.ms += 24 * 60 * MIN;
    await laterPass(w);
    expect(sent).toEqual([]);
  });

  it('a 503 whose text is cut off keeps the time its receiver asked for', async () => {
    const w = world();
    const { clock, channel, recordAlert, delivery } = w;
    const hook = channel('webhook', 'hook');
    recordAlert();
    const asked = new Date(clock.ms + 60 * MIN).toISOString();
    await cutPass(
      w,
      () => new Response(cutOff(), { status: 503, headers: { 'retry-after': '3600' } }),
    );
    expect(delivery(0, hook)).toMatchObject({ state: 'pending', nextAttemptAt: asked });
  });

  it('a channel switched off while its push is on its way gets nothing later', async () => {
    const w = world();
    const { tmp, clock, secrets, sent, channel, recordAlert, delivery } = w;
    const hook = channel('webhook', 'hook');
    recordAlert();
    const service = createChannelService({ db: tmp.db, secrets, now: clock.now });
    await cutPass(w, () => void service.setEnabled(PROFILE, hook, false));
    expect(delivery(0, hook)).toMatchObject({ state: 'pending', nextAttemptAt: PARKED_AT });
    service.setEnabled(PROFILE, hook, true);
    clock.ms += 24 * 60 * MIN;
    await laterPass(w);
    expect(sent).toEqual([]);
  });

  it('a later run that has taken the delivery over keeps it', async () => {
    const w = world();
    const { tmp, clock, secrets, pass, channel, recordAlert, delivery } = w;
    const { receivers, sleepOnTimers } = w;
    const hook = channel('webhook', 'hook');
    recordAlert();
    let later: Promise<unknown> = Promise.resolve();
    let held: string | null | undefined;
    await cutPass(w, () => {
      clock.ms += 11 * MIN; // past the lease of 10 min
      later = runOutboxPass({
        db: tmp.db,
        secrets,
        now: clock.now,
        sleep: sleepOnTimers,
        fetch: receivers(() => ({ afterMs: 5 * SEC })),
      });
      held = delivery(0, hook)?.nextAttemptAt;
      return undefined;
    });
    expect(held).toBe(new Date(clock.ms + 10 * MIN).toISOString());
    expect(delivery(0, hook)).toMatchObject({ state: 'pending', nextAttemptAt: held });
    await pass(6 * SEC);
    await later;
    expect(delivery(0, hook)).toMatchObject({ state: 'accepted', attempts: 1 });
  });

  it('a cut in the fourth attempt is tried again like one in the first, the next one keeps its place', async () => {
    const w = world();
    const { tmp, clock, secrets, pass, channel, recordAlert, delivery, sleepOnTimers } = w;
    const hook = channel('webhook', 'hook');
    recordAlert();
    recordAlert();
    const place = delivery(1, hook)?.nextAttemptAt;
    const run = new AbortController();
    const reason = Object.assign(new Error('deadline'), { name: 'DeadlineReached' });
    let n = 0;
    const running = runOutboxPass({
      db: tmp.db,
      secrets,
      now: clock.now,
      signal: run.signal,
      sleep: sleepOnTimers,
      fetch: (async () => {
        n += 1;
        if (n < 4) return new Response('', { status: 503 });
        run.abort(reason);
        throw reason;
      }) as typeof fetch,
    });
    await pass(30 * SEC);
    await running;
    expect(n).toBe(4);
    expect(delivery(0, hook)).toMatchObject({ state: 'pending', outcome: 'retry', attempts: 4 });
    expect(delivery(1, hook)).toMatchObject({ attempts: 0, nextAttemptAt: place });
    await laterPass(w);
    expect(delivery(0, hook)).toMatchObject({ state: 'accepted', attempts: 5 });
  });
});

describe('a receiver that never answers, while a sleep of 6 min cuts every run', () => {
  /**
   * Three alerts, a fourth at 4.5 min and a fifth at 8.5 min awake; the receiver answers all from
   * 12.5 min on. `never` says which requests it leaves unanswered until then.
   */
  async function history(w: World, cut: boolean, never: (request: Sent) => boolean) {
    const { sent, events, awake, pass, sleepMac, channel, recordAlert, delivery } = w;
    const hook = channel('webhook', 'hook');
    const other = channel('webhook', 'other');
    let silent = true;
    let open = false;
    await w.startServer(
      w.receivers((r) => {
        if (r.channel === 'other' || !silent || !never(r)) return 'accept';
        open = true;
        return 'never';
      }),
    );
    const recordedAt: number[] = [];
    const acceptedAt = new Map<string, number>();
    const record = () => {
      recordedAt.push(awake());
      recordAlert();
    };
    for (let i = 0; i < 3; i++) record();
    for (let second = 0; second < 16 * 60; second++) {
      if (second === 4.5 * 60 || second === 8.5 * 60) record();
      if (second === 12.5 * 60) silent = false;
      await pass(SEC);
      for (const [i] of events.entries()) {
        for (const id of [hook, other]) {
          const key = `${i}:${id}`;
          if (delivery(i, id)?.state === 'accepted' && !acceptedAt.has(key)) {
            acceptedAt.set(key, awake());
          }
        }
      }
      if (cut && silent && open) {
        sleepMac(6 * MIN);
        await flush(2);
      }
      open = false;
    }
    const asked = sent.filter((s) => s.channel === 'webhook');
    const unanswered = asked.filter((s) => s.at < 12.5 * 60).map((s) => s.at);
    return {
      requests: unanswered.length,
      shortestGap: Math.min(...unanswered.slice(1).map((at, i) => at - (unanswered[i] as number))),
      // Seconds awake from the recording of each alert.
      firstTried: recordedAt.map((from, i) => (asked.find((s) => s.alert === i)?.at ?? NaN) - from),
      accepted: recordedAt.map((from, i) => (acceptedAt.get(`${i}:${hook}`) ?? NaN) - from),
      acceptedAt: recordedAt.map((_, i) => acceptedAt.get(`${i}:${hook}`)),
      otherAccepted: recordedAt.map((from, i) => (acceptedAt.get(`${i}:${other}`) ?? NaN) - from),
    };
  }

  // What main gives, the other channel being untouched by all this.
  const OTHER_CHANNEL = [49, 49, 49, 19, 19];

  it('is asked once a run and never faster than without the sleeps; nothing is lost', async () => {
    const w = world();
    const { errors } = w;
    const h = await history(w, true, () => true);
    expect(h.requests).toBeLessThanOrEqual(13);
    // Transport failures without a sleep: up to four a run, 10 s and more apart (outbox.test.ts).
    expect(h.shortestGap).toBeGreaterThanOrEqual(60);
    // All of them arrive in the first run after it answers again.
    expect(new Set(h.acceptedAt)).toEqual(new Set([770]));
    // A newer alert waits for the stuck ones before it, a run (60 s) each: four at the most here.
    expect(h.firstTried.slice(3).map((s) => s - 19)).toEqual([180, 240]);
    expect(h.otherAccepted).toEqual(OTHER_CHANNEL);
    expect(errors).toEqual([]);
  });

  it('behind one alert it never answers, the others wait one run at the most', async () => {
    const h = await history(world(), true, (r) => r.alert === 0);
    expect(h.accepted.slice(1)).toEqual([109, 109, 19 + 60, 19 + 60]);
    expect(h.acceptedAt[0]).toBe(770);
    expect(h.otherAccepted).toEqual(OTHER_CHANNEL);
  });

  it('cut once only, the newer alerts wait for nothing', async () => {
    const h = await history(world(), true, (r) => r.n === 1);
    expect(h.accepted).toEqual([109, 109, 109, 19, 19]);
    expect(h.otherAccepted).toEqual(OTHER_CHANNEL);
  });

  it('without the sleeps it is asked no more often, and nothing is lost', async () => {
    const w = world();
    const h = await history(w, false, () => true);
    expect(h.requests).toBeLessThanOrEqual(13);
    expect(h.shortestGap).toBeGreaterThanOrEqual(60);
    // The receiver is well at the end; each has its next try within its wait, 15 min by then.
    const all = () => deliveriesOf(w.tmp.db).every((d) => d.state === 'accepted');
    expect(await w.until(all, 20 * 60)).toBeLessThanOrEqual(15 * 60);
    expect(all()).toBe(true);
  });
});
