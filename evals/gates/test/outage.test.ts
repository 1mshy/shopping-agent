import { describe, expect, it, vi } from 'vitest';
import { type Check, verdictOf } from '../lib/checks.ts';
import { createClock } from '../lib/clock.ts';
import {
  type ArmPlan,
  type ArmRecord,
  DROPPING_URL,
  drillStart,
  PLANS,
  runArm,
} from '../lib/outage.ts';
import {
  armChecks,
  beside503,
  judgeOutage,
  outageText,
  outageVerdict,
  requestCheck,
} from '../lib/outage-checks.ts';
import { control, delivery, judgedSearch, lostSearch, outageArms, refused } from './synthetic.ts';

const failing = (checks: readonly Check[]) =>
  checks.filter((c) => verdictOf(c) !== 'pass').map((c) => `${c.name}: ${verdictOf(c)}`);
const search = (change: Partial<ArmRecord['searches'][number]>): Partial<ArmRecord> => ({
  searches: [
    { ...lostSearch('before slot 5, no. 1'), ...change },
    judgedSearch('after', 'recovered'),
  ],
});
const [exact, undecided] = lostSearch('').rows;
if (exact === undefined || undecided === undefined) throw new Error('two rows');
const swap = <T>(items: readonly T[], at: number, change: Partial<T>): T[] =>
  items.map((item, i) => (i === at ? { ...item, ...change } : item));
const firstIn = (r: ArmRecord, phase: string) => r.reads.findIndex((o) => o.phase === phase);

describe('the outage checks', () => {
  it('pass on the records of a sound drill', () => {
    expect(failing(armChecks(control, refused))).toEqual([]);
    expect(outageVerdict(judgeOutage([control, ...outageArms()]))).toBe('pass');
  });

  const cases: readonly [string, string, Partial<ArmRecord>][] = [
    ['searches_return_ranked_results: fail', 'a failed search', search({ status: 'failed' })],
    ['searches_return_ranked_results: fail', 'an unranked result', search({ kind: 'unranked' })],
    ['searches_return_ranked_results: fail', 'a slow search', search({ wallMs: 41_001 })],
    [
      'searches_return_ranked_results: fail',
      'no price at all',
      search({ rows: [exact, undecided].map((r) => ({ ...r, priceMinor: null })) }),
    ],
    [
      'both_model_steps_were_lost: fail',
      'rules only with no lost step',
      search({ modelSteps: [] }),
    ],
    [
      'both_model_steps_were_lost: fail',
      'a judge that is not lost',
      search({ modelSteps: [{ step: 'interpret', ended: 'failed' }] }),
    ],
    [
      'both_model_steps_were_lost: fail',
      'an interpret step that is not lost',
      search({ modelSteps: [{ step: 'judge', ended: 'failed' }] }),
    ],
    ['both_model_steps_were_lost: fail', 'not rules only', search({ rulesOnly: false })],
    [
      'both_model_steps_were_lost: fail',
      'a row of the model',
      search({ rows: [{ ...exact, decidedBy: 'model' }, undecided] }),
    ],
    [
      'undecided_rows_are_labelled_unconfirmed: fail',
      'another label',
      search({ rows: [exact, { ...undecided, label: 'Unconfirmed' }] }),
    ],
    ['undecided_rows_are_labelled_unconfirmed: fail', 'no such row', search({ rows: [exact] })],
    [
      'the_model_decides_that_row_while_it_answers: fail',
      'a model that is not back',
      { searches: [lostSearch('a'), { ...lostSearch('after'), phase: 'recovered' }] },
    ],
    [
      'the_model_decides_that_row_while_it_answers: fail',
      'a step lost after the recovery',
      {
        searches: [
          lostSearch('a'),
          {
            ...judgedSearch('after', 'recovered'),
            modelSteps: [{ step: 'interpret', ended: 'failed' }],
          },
        ],
      },
    ],
    [
      'watches_are_as_with_the_model_up: fail',
      'a read missing',
      { reads: refused.reads.slice(0, -1) },
    ],
    [
      'watches_are_as_with_the_model_up: fail',
      'a read of another price',
      { reads: swap(refused.reads, 1, { sticker: 1 }) },
    ],
    [
      'watches_are_no_later_than_with_the_model_up: fail',
      'reads an hour late',
      { reads: refused.reads.map((r) => ({ ...r, at: '2026-12-23T16:00:00.000Z' })) },
    ],
    [
      'watches_are_no_later_than_with_the_model_up: fail',
      'an alert more than a tick late',
      { alerts: swap(refused.alerts, 0, { at: '2026-12-23T15:28:00.001Z' }) },
    ],
    [
      'watches_are_no_later_than_with_the_model_up: fail',
      'a delivery more than a tick late',
      { deliveries: swap(refused.deliveries, 2, { acceptedAt: '2026-12-23T15:28:00.001Z' }) },
    ],
    [
      'watches_are_no_later_than_with_the_model_up: fail',
      'an alert that says accepted, and not when',
      { deliveries: swap(refused.deliveries, 2, { acceptedAt: null }) },
    ],
    [
      'one_down_notice_per_endpoint: fail',
      'a notice at the last slot',
      { notices: swap(refused.notices, 0, { at: '2026-12-23T16:30:30.000Z' }) },
    ],
    [
      'one_back_notice_per_endpoint: fail',
      'a back notice a slot late',
      { notices: swap(refused.notices, 2, { at: '2026-12-23T17:00:21.000Z' }) },
    ],
    [
      'the_health_job_ran_at_every_slot: fail',
      'a slot without a run',
      { health: refused.health.filter((_, i) => i !== 7) },
    ],
    [
      'the_health_job_ran_at_every_slot: fail',
      'a run that timed out',
      { health: swap(refused.health, 2, { status: 'timed_out' }) },
    ],
    [
      'the_health_job_ran_at_every_slot: fail',
      'one endpoint unchecked',
      { health: swap(refused.health, 2, { detail: { checked: 1 } }) },
    ],
    [
      'every_notice_and_alert_is_accepted_in_app_only: fail',
      'a delivery that waits',
      { deliveries: swap(refused.deliveries, 0, { state: 'pending' }) },
    ],
    [
      'every_notice_and_alert_is_accepted_in_app_only: fail',
      'another channel',
      { deliveries: swap(refused.deliveries, 0, { channel: 'ntfy' }) },
    ],
    [
      'every_notice_and_alert_is_accepted_in_app_only: fail',
      'a notice without a delivery',
      { deliveries: refused.deliveries.slice(1) },
    ],
    ['no_job_failed: fail', 'an error of the runtime', { errors: ['sweep: broke'] }],
    [
      'no_job_failed: fail',
      'a failed run',
      { failedJobRuns: [{ job: 'sweep', startedAt: '', status: 'failed', detail: null }] },
    ],
  ];
  it.each(cases)('%s, on %s', (expected, _on, change) => {
    expect(failing(armChecks(control, { ...refused, ...change }))).toEqual([expected]);
  });

  it('fail on an alert of the control with no accepted time, and say whose it is', () => {
    const blind = { ...control, deliveries: swap(control.deliveries, 0, { acceptedAt: null }) };
    const checks = armChecks(blind, refused);
    expect(failing(checks)).toEqual(['watches_are_no_later_than_with_the_model_up: fail']);
    expect(checks.flatMap((c) => c.violations)).toEqual([
      "deliveries no. 1: the control's has no accepted time to compare",
    ]);
  });

  it('do not pass with an arm of the outage missing', () => {
    for (const missing of ['refused', 'refused_after_searches', 'hang']) {
      const records = [control, ...outageArms().filter((a) => a.plan.arm !== missing)];
      const report = judgeOutage(records);
      expect(outageVerdict(report)).toBe('not_measured');
      expect(outageText(records, report)).toContain('every_outage_arm_ran: not measured (n = 2 ');
    }
    // One arm twice is still one.
    const twice = judgeOutage([control, refused, refused, refused]);
    expect(outageVerdict(twice)).toBe('not_measured');
  });

  it('call the drill in real time one arm, and not the gate', () => {
    const real = (r: ArmRecord): ArmRecord => ({ ...r, clock: { ...r.clock, mode: 'real' } });
    const records = [control, refused].map(real);
    const report = judgeOutage(records);
    expect(outageVerdict(report)).toBe('pass');
    expect(outageText(records, report)).toMatch(
      /^Beside gate 2, the model outage drill in real time, one arm of three \(refused\): pass/,
    );
    // Nor does any line of it say that every arm ran.
    expect(outageText(records, report)).not.toContain('every_outage_arm_ran');
    expect(outageText(records, report)).toContain(
      "one_outage_arm_ran_in_real_time: pass (n = 1 of the gate's 3 outage arms: refused)",
    );
    const whole = [control, ...outageArms()];
    expect(outageText(whole, judgeOutage(whole))).toMatch(/^Gate 2, the model outage drill: pass/);
    expect(outageText(whole, judgeOutage(whole))).toContain('every_outage_arm_ran: pass (n = 3 ');
    // A real clock in the control alone makes no real-time drill, and nothing ran is no pass.
    expect(outageVerdict(judgeOutage([real(control), refused]))).toBe('not_measured');
    expect(outageVerdict(judgeOutage([real(control)]))).toBe('not_measured');
  });

  it('fail on a second down notice, a "back" during the outage, and none at all', () => {
    const [first, second, ...back] = refused.notices;
    if (first === undefined || second === undefined) throw new Error('two notices');
    const during = (notices: ArmRecord['notices']) => {
      const deliveries = [...notices, ...refused.alerts].map(() => ({
        ...delivery('system'),
      }));
      const watch = refused.deliveries.filter((d) => d.of !== 'system');
      return failing(
        armChecks(control, {
          ...refused,
          notices,
          deliveries: [...deliveries.slice(watch.length), ...watch],
        }),
      );
    };
    const down = ['one_down_notice_per_endpoint: fail'];
    expect(during([first, second, first, ...back])).toEqual(down);
    expect(during([first, second, { ...first, word: 'up' }, ...back])).toEqual(down);
    expect(during([first, ...back])).toEqual(down);
    // One before the outage, when nothing was down.
    expect(during([{ ...first, phase: 'before' }, first, second, ...back])).toEqual(down);
    expect(during([first, second])).toEqual(['one_back_notice_per_endpoint: fail']);
    expect(during([first, second, ...back, ...back])).toEqual([
      'one_back_notice_per_endpoint: fail',
    ]);
  });

  it('fail when the drop is alerted twice, or never, in both arms alike', () => {
    const [alert] = control.alerts;
    if (alert === undefined) throw new Error('an alert');
    for (const alerts of [[], [alert, alert]]) {
      const deliveries = (r: ArmRecord) => [
        ...r.deliveries.filter((d) => d.of === 'system'),
        ...alerts.map(() => delivery('price_drop')),
      ];
      const both = [control, refused].map((r) => ({ ...r, alerts, deliveries: deliveries(r) }));
      const [c, a] = both as unknown as [ArmRecord, ArmRecord];
      expect(failing(armChecks(c, a))).toEqual([
        'the_drop_during_the_outage_is_alerted_once: fail',
      ]);
    }
  });

  it("hold the label to the words written here, not to the app's own string", async () => {
    vi.resetModules();
    vi.doMock('../../../apps/web/src/strings.ts', async (original) => {
      const real = await original<{ t: { search: object } }>();
      const search = { ...real.t.search, unconfirmedRulesOnly: 'Exact match, confirmed' };
      return { ...real, t: { ...real.t, search } };
    });
    try {
      const again = await import('../lib/outage-checks.ts');
      const reworded = search({ rows: [exact, { ...undecided, label: 'Exact match, confirmed' }] });
      expect(failing(again.armChecks(control, { ...refused, ...reworded }))).toEqual([
        'undecided_rows_are_labelled_unconfirmed: fail',
      ]);
    } finally {
      vi.doUnmock('../../../apps/web/src/strings.ts');
      vi.resetModules();
    }
  });

  it('call a clause with nothing to look at not measured, and so the gate', () => {
    const quiet = { ...refused, searches: refused.searches.filter((s) => s.phase !== 'outage') };
    expect(failing(armChecks(control, quiet))).toEqual([
      'searches_return_ranked_results: not_measured',
      'both_model_steps_were_lost: not_measured',
      'undecided_rows_are_labelled_unconfirmed: not_measured',
    ]);
    expect(outageVerdict(judgeOutage([control, quiet]))).toBe('not_measured');
    // The price fell and no read of the outage saw it, in both arms.
    const at = firstIn(refused, 'outage');
    const unread = [control, refused].map((r) => ({
      ...r,
      reads: swap(r.reads, at, { sticker: 10_000 }),
    }));
    const [c, a] = unread as unknown as [ArmRecord, ArmRecord];
    expect(refused.reads[at]?.url).toBe(DROPPING_URL);
    expect(failing(armChecks(c, a))).toEqual([
      'the_drop_during_the_outage_is_alerted_once: not_measured',
    ]);
    expect(outageVerdict(judgeOutage([control]))).toBe('not_measured');
    expect(() => judgeOutage([refused])).toThrow('no control arm');
  });

  it('count what the jobs ask only where a server can hear it', () => {
    expect(verdictOf(requestCheck([refused]))).toBe('not_measured');
    const asked = { phase: 'jobs', mode: 'up', request: 'POST /v1/messages', count: 1 } as const;
    expect(verdictOf(requestCheck([control]))).toBe('pass');
    expect(verdictOf(requestCheck([{ ...control, modelRequests: [asked] }]))).toBe('fail');
  });

  it('report the 503 arm beside the gate: its false "is back" changes no verdict', () => {
    const [first] = refused.notices;
    if (first === undefined) throw new Error('a notice');
    const broken: ArmRecord = {
      ...refused,
      plan: PLANS.error_503,
      notices: [first, { ...first, word: 'up' }, first],
    };
    expect(beside503(broken)).toMatchObject({ downs: 2, falseBacks: 1 });
    // Not even what its jobs asked for is a check of the gate.
    const asked = { phase: 'jobs', mode: 'error_503', request: 'POST /v1/messages', count: 1 };
    const arms = outageArms();
    const records = [control, ...arms, { ...broken, modelRequests: [asked] } as ArmRecord];
    const report = judgeOutage(records);
    expect(report.arms.map((a) => a.arm)).toEqual(arms.map((a) => a.plan.arm));
    expect(outageVerdict(report)).toBe('pass');
    expect(outageText(records, report)).toContain('2 "is down" and 1 "is back" notices');
  });
});

describe('the drill clock', () => {
  it('jumps by its offset, wakes after a jump, and never goes back', async () => {
    let real = 1_000;
    const clock = createClock(5_000, () => real);
    expect([clock.now(), clock.offsetMs()]).toEqual([5_000, 4_000]);
    const woken: number[] = [];
    await clock.reach(9_000, () => woken.push(clock.now()));
    clock.jump(6_000);
    real += 10;
    expect([woken, clock.now()]).toEqual([[9_000], 9_010]);
    expect(createClock(500, () => real).now()).toBe(real);
  });

  it('waits in real mode, its offset constant', async () => {
    const clock = createClock(Date.now() + 60_000);
    const offset = clock.offsetMs();
    clock.mode = 'real';
    const at = clock.now() + 40;
    await clock.reach(at, () => {
      throw new Error('a real wait wakes nothing');
    });
    expect(clock.now()).toBeGreaterThanOrEqual(at);
    expect(clock.offsetMs()).toBe(offset);
  });

  it('starts every arm at one noon, an hour ahead or more', () => {
    const noon = Date.parse('2026-12-22T12:00:00.000Z');
    expect(drillStart(noon - 3_600_000)).toBe(noon);
    expect(drillStart(noon - 3_599_999)).toBe(noon + 86_400_000);
  });
});

describe('the drill itself, short', () => {
  it('finds a refused outage through the real server, and the control finds none', async () => {
    // Five slots: the second read of the lower price, which alerts, comes within the outage.
    const short = (plan: ArmPlan, beforeSlot: number) => ({
      ...plan,
      slots: 5,
      recoverySlots: 1,
      searches: [{ beforeSlot, count: 1 }],
    });
    // The control searches as the alert waits for the outbox's next minute, and the other arm does
    // not: the clock must reach that minute in both, or the drill itself makes the alert late.
    const plans = [short(PLANS.control, 5), short(PLANS.refused, 2)];
    const startAt = drillStart();
    const records = await Promise.all(plans.map((p) => runArm(p, { startAt })));
    const report = judgeOutage(records);
    // One arm of the three: every check of it passes, and only the arms left out are missing.
    const text = outageText(records, report);
    expect(failing(report.arms.flatMap((a) => a.checks)), text).toEqual([]);
    expect([verdictOf(report.requests), outageVerdict(report)]).toEqual(['pass', 'not_measured']);
    expect(records.map((r) => r.notices.length)).toEqual([0, 4]);
  }, 240_000);
});
