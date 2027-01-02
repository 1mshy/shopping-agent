// The drill on a product that is broken on purpose: what a real run records of a wrong key and of a
// breaker that a failed probe moved, which the synthetic records of outage.test.ts cannot show.
import { expect, it, vi } from 'vitest';
import type * as HealthProbe from '../../../apps/server/src/llm/health-probe.ts';
import { EndpointKey } from '../../../packages/llm/src/index.ts';
import { type ArmRecord, drillStart, PLANS, runArm } from '../lib/outage.ts';
import { armChecks, requestCheck } from '../lib/outage-checks.ts';
import { control } from './synthetic.ts';

/** The outage slots at which the product below goes wrong: each in one thing. */
const CLEARS = 3;
const CLEARS_AND_COUNTS = 4;
const WRONG_KEY = 5;
const COUNTS = 6;
const OPENS = 7;
/** The one slot after the recovery, whose probe works. */
const COUNTS_AFTER = 8;

vi.mock('../../../apps/server/src/llm/health-probe.ts', async (original) => {
  const real = await original<typeof HealthProbe>();
  const healthProbe: typeof real.healthProbe = (options) => {
    const probe = real.healthProbe(options);
    const sent = new Map<number, number>();
    return async (row, key, signal) => {
      // The first probe is at slot 2, and there is one at every slot after it.
      const slot = (sent.get(row.id) ?? 1) + 1;
      sent.set(row.id, slot);
      const worked = await probe(
        row,
        slot === WRONG_KEY ? new EndpointKey('another-key') : key,
        signal,
      );
      const set = (to: string) =>
        options.db.orm.run(`UPDATE llm_endpoint SET ${to} WHERE id = ${row.id}`);
      const clear = 'consecutive_failures = 0, breaker_open_until = NULL';
      if (slot === CLEARS && row.role === 'planner') set(clear);
      if (slot === CLEARS_AND_COUNTS && row.role === 'judge') {
        // As the breaker counts one: the time shows it where the count, lower than before, does not.
        const at = new Date(options.now()).toISOString();
        set(clear);
        set(`consecutive_failures = consecutive_failures + 1, last_failure_at = '${at}'`);
      }
      if (slot === COUNTS_AFTER && row.role === 'judge') {
        set('consecutive_failures = consecutive_failures + 1');
      }
      if (slot === COUNTS && row.role === 'planner') {
        set('consecutive_failures = consecutive_failures + 1');
      }
      if (slot === OPENS && row.role === 'judge') {
        set(`breaker_open_until = '${new Date(options.now() + 300_000).toISOString()}'`);
      }
      return worked;
    };
  };
  return { ...real, healthProbe };
});

it('sees a wrong key, a count wrongly cleared or raised, and a window opened uncounted', async () => {
  // Three searches open the breakers before slot 1, so the probes run from slot 2.
  const searches = [{ beforeSlot: 1, count: 3 }];
  const plan = { ...PLANS.error_503, slots: 7, recoverySlots: 1, searches };
  const arm = await runArm(plan, { startAt: drillStart() });
  const [planner, judge] = arm.endpoints;
  const at = (of: (c: ArmRecord['jobCalls'][number]) => unknown) =>
    arm.jobCalls.flatMap((c) => {
      const what = of(c);
      return what === null ? [] : [[c.phase, c.slot, what]];
    });
  const some = (ids: readonly number[]) => (ids.length === 0 ? null : ids);
  expect(at((c) => (c.probed.length === 0 ? null : c.heard.map((h) => h.keyed)))).toEqual([
    ...[2, 3, 4].map((slot) => ['outage', slot, [true, true]]),
    ['outage', WRONG_KEY, [false, false]],
    ...[COUNTS, OPENS].map((slot) => ['outage', slot, [true, true]]),
    ['recovered', 1, [true, true]],
  ]);
  expect(at((c) => some(c.failed))).toEqual([
    ['outage', CLEARS_AND_COUNTS, [judge]],
    ['outage', COUNTS, [planner]],
  ]);
  expect(at((c) => some(c.opened))).toEqual([['outage', OPENS, [judge]]]);
  // And what the breakers were as a slot began is not what its run left them as.
  expect(at((c) => some(c.open))).toEqual([['outage', 1, arm.endpoints]]);
  expect(requestCheck([arm]).violations).toEqual([
    `error_503, outage slot ${CLEARS_AND_COUNTS}: the breaker of endpoint ${judge} counted a call that no person made`,
    `error_503, outage slot ${WRONG_KEY}: a call without the stored key`,
    `error_503, outage slot ${COUNTS}: the breaker of endpoint ${planner} counted a call that no person made`,
    `error_503, outage slot ${OPENS}: the breaker of endpoint ${judge} was opened by a call that no person made`,
  ]);
  const cleared = armChecks(control, arm).find((c) =>
    c.name.startsWith('breakers_are_cleared_only'),
  );
  const on = (id: number | undefined, slot: string) =>
    `endpoint ${id}, ${slot}, nobody searching: its count`;
  expect(cleared?.violations).toEqual([
    `${on(planner, `outage slot ${CLEARS}`)} went from 3 to 0 while the server was down`,
    `${on(judge, `outage slot ${CLEARS_AND_COUNTS}`)} went from 3 to 1 while the server was down`,
    `${on(judge, 'recovered slot 1')} is 1 after a probe with the server up`,
  ]);
}, 240_000);
