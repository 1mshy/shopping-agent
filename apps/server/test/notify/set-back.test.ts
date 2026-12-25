// A message being sent while the machine's clock is set back and put right again (P2-S13b, round 2).
// The outbox job was then ended as past its deadline, its request was aborted, and the delivery was
// `failed` for good: the alert was never sent again.
import { setTimeout as wait } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  alertEventKey,
  createChannelService,
  outboxJob,
  recordEvent,
} from '../../src/notify/index.ts';
import { createScheduler } from '../../src/scheduler/index.ts';
import {
  advanceBy,
  FakeClock,
  FakeTimers,
  MOST_READS_AT_ONCE,
  moveClock,
} from '../scheduler/harness.ts';
import {
  deliveriesOf,
  FakeServer,
  PROFILE,
  seedAlertRecords,
  TempDb,
  testSecrets,
} from './harness.ts';

const SEC = 1_000;
const HOUR = 3_600 * SEC;

let tmp: TempDb;
beforeEach(() => {
  tmp = new TempDb();
});
afterEach(() => tmp.dispose());

it.each([
  ['is not moved', 0, 0],
  ['goes an hour back', -HOUR, 0],
  ['goes an hour back and is put right', -HOUR, HOUR],
])(
  'an alert being sent while the clock %s is delivered, at the second attempt',
  async (_, back, right) => {
    const clock = new FakeClock('2026-11-17T09:30:00.000Z', MOST_READS_AT_ONCE);
    const timers = new FakeTimers(clock);
    const secrets = testSecrets();
    const { watchId, listingId, observationIds } = seedAlertRecords(tmp.db, { observations: 1 });
    const observationId = observationIds[0] as number;
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    // The first answer waits for the test, and asks to be tried again.
    const server = await new FakeServer([{ status: 503, before: () => answered }]).start();
    const errors: unknown[] = [];
    const scheduler = createScheduler({
      db: tmp.db,
      now: clock.now,
      monotonic: clock.monotonic,
      timers,
      onError: (error) => errors.push(error),
    });
    try {
      createChannelService({ db: tmp.db, secrets, now: clock.now }).create(PROFILE, {
        type: 'webhook',
        name: 'W',
        config: { url: server.url },
      });
      recordEvent(tmp.db, {
        profileId: PROFILE,
        now: clock.now,
        event: {
          kind: 'price_drop',
          key: alertEventKey({ kind: 'price_drop', watchId, observationId }),
          watchId,
          listingId,
          observationId,
        },
      });
      const sleep = async (_ms: number, signal: AbortSignal) => signal.throwIfAborted();
      scheduler.register(outboxJob({ db: tmp.db, secrets, now: clock.now, sleep }));
      scheduler.start();
      await expect.poll(() => server.received.length).toBe(1);
      moveClock(clock, [timers], back);
      await advanceBy(clock, [timers], 6 * SEC);
      moveClock(clock, [timers], right);
      await advanceBy(clock, [timers], 6 * SEC);
      answer();
      // The next attempts are the outbox's own: a minute's slots, until one is accepted.
      for (let i = 0; i < 20 && deliveriesOf(tmp.db).at(-1)?.state !== 'accepted'; i++) {
        await wait(20);
        await advanceBy(clock, [timers], 30 * SEC);
      }
      expect(deliveriesOf(tmp.db).at(-1)).toMatchObject({ state: 'accepted', attempts: 2 });
      expect(server.accepted()).toHaveLength(1);
      expect(errors).toEqual([]);
    } finally {
      const stopping = scheduler.stop();
      await advanceBy(clock, [timers], 10 * SEC);
      await stopping;
      await server.stop();
    }
  },
);
