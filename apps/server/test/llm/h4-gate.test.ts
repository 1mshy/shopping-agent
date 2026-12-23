// P2-H4, diagnosis only (not for merge): the real scheduler and the real health job while no name
// resolves. The endpoint is a loopback one whose breaker is open for the whole hour.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { schema } from '@agentic-dasher/db';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { llmHealthJob } from '../../src/llm/index.ts';
import { createScheduler } from '../../src/scheduler/index.ts';
import { advanceBy, at, FakeClock, FakeTimers, runsOf } from '../scheduler/harness.ts';
import { localEndpoint, rig, signal } from './harness.ts';

it('no DNS answer: the job is skipped and a down endpoint is not announced', async () => {
  const r = rig();
  const clock = new FakeClock(at('09:44:00'));
  const timers = new FakeTimers(clock);
  await r.service.create(localEndpoint(), signal());
  r.db.orm
    .update(schema.llmEndpoint)
    .set({
      consecutiveFailures: 3,
      lastFailureAt: at('09:43:00'),
      breakerOpenUntil: at('12:00:00'),
    })
    .run();
  const asked = r.fetch.seen.length;
  let dns = false;
  const scheduler = createScheduler({
    db: r.db,
    now: clock.now,
    timers,
    probe: () => Promise.resolve(dns),
  });
  scheduler.register(
    llmHealthJob({ db: r.db, secrets: r.secrets, now: clock.now, fetch: r.fetch }),
  );
  const notices = () =>
    r.db.orm
      .select()
      .from(schema.notificationEvent)
      .where(eq(schema.notificationEvent.kind, 'system'))
      .all();
  scheduler.start();
  await advanceBy(clock, [timers], 60 * 60_000);
  const statuses = runsOf(r.db, 'llm-health').map((x) => x.status);
  const without = notices().length;
  dns = true;
  await advanceBy(clock, [timers], 3 * 60_000);
  const text = [
    `an hour without DNS: runs ${JSON.stringify(Object.groupBy(statuses, (s) => s))}`,
    `notices in that hour: ${without}; requests to the endpoint: ${r.fetch.seen.length - asked}`,
    `three minutes after DNS answers again: ${notices()
      .map((n) => n.text)
      .join(' | ')}`,
  ];
  const out = process.env.H4_OUT ?? '/tmp/h4';
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'gate.txt'), `${text.join('\n')}\n`);
  expect(without).toBe(0);
  const stopping = scheduler.stop();
  await advanceBy(clock, [timers], 10_000);
  await stopping;
  r.dispose();
});
