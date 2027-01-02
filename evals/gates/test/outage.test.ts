import { describe, expect, it, vi } from 'vitest';
import { type Check, verdictOf } from '../lib/checks.ts';
import { createClock } from '../lib/clock.ts';
import { MODEL, SCRIPTED_KEY, startModelServer } from '../lib/model-server.ts';
import {
  type ArmPlan,
  type ArmRecord,
  DROPPING_URL,
  drillStart,
  movedUp,
  PLANS,
  runArm,
} from '../lib/outage.ts';
import {
  armChecks,
  judgeOutage,
  outageText,
  outageVerdict,
  requestCheck,
} from '../lib/outage-checks.ts';
import {
  control,
  counted,
  delivery,
  judgedSearch,
  lostSearch,
  outageArms,
  PROBE,
  refused,
} from './synthetic.ts';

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
/** The sound arm's calls, the first slot after the recovery changed. */
const calls = (change: Partial<ArmRecord['jobCalls'][number]>): ArmRecord['jobCalls'] =>
  refused.jobCalls.map((c) => (c.phase === 'recovered' && c.slot === 1 ? { ...c, ...change } : c));
const CLEARED = 'breakers_are_cleared_only_by_a_call_that_works: fail';
/** An arm's looks at the breakers, the last one at endpoint 1's at one place changed. */
const looks = (
  place: string,
  change: Partial<ArmRecord['breakers'][number]>,
  of: ArmRecord = refused,
): Partial<ArmRecord> => {
  const at = of.breakers.findLastIndex(
    (b) => b.endpoint === 1 && `${b.phase} ${b.slot} ${b.over}` === place,
  );
  if (at < 0) throw new Error(`no look ${place}`);
  return { breakers: swap(of.breakers, at, change) };
};
const OPEN = Date.parse('2026-12-23T15:46:00.000Z');
const firstIn = (r: ArmRecord, phase: string) => r.reads.findIndex((o) => o.phase === phase);

describe('the outage checks', () => {
  it('pass on the records of a sound drill', () => {
    expect(failing(armChecks(control, refused))).toEqual([]);
    expect(outageVerdict(judgeOutage([control, ...outageArms()]))).toBe('pass');
  });

  const cases: readonly [string | string[], string, Partial<ArmRecord>][] = [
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
      { deliveries: swap(refused.deliveries, 1, { acceptedAt: '2026-12-23T15:28:00.001Z' }) },
    ],
    [
      'watches_are_no_later_than_with_the_model_up: fail',
      'an alert that says accepted, and not when',
      { deliveries: swap(refused.deliveries, 1, { acceptedAt: null }) },
    ],
    [
      'one_down_notice_for_the_outage: fail',
      'a notice at the last slot',
      { notices: swap(refused.notices, 0, { at: '2026-12-23T16:30:30.000Z' }) },
    ],
    [
      ['one_back_notice_for_the_outage: fail', 'every_back_notice_follows_a_probe: fail'],
      'a back notice a slot late',
      { notices: swap(refused.notices, 2, { at: '2026-12-23T17:00:21.000Z' }) },
    ],
    [
      ['every_back_notice_follows_a_probe: fail', CLEARED],
      'a "back" with no probe at all, as from a free record that answers',
      { jobCalls: control.jobCalls },
    ],
    [
      ['every_back_notice_follows_a_probe: fail', CLEARED],
      'a "back" of one endpoint after a probe of the other',
      { jobCalls: calls({ heard: [PROBE], probed: [2] }) },
    ],
    [
      'every_back_notice_follows_a_probe: fail',
      'a "back" after probes that the server never heard',
      { jobCalls: calls({ heard: [] }) },
    ],
    [CLEARED, 'a count set back to 0', looks('outage 6 jobs', { after: counted(0) })],
    [
      CLEARED,
      'a count set back to 0, and a failure counted after it',
      looks('outage 6 jobs', { after: counted(1) }),
    ],
    [
      CLEARED,
      'a count that a failed search set back',
      looks('outage 5 search', { after: counted(0) }),
    ],
    [
      CLEARED,
      'a failure counted after the probe that worked',
      looks('recovered 1 jobs', { after: counted(1) }),
    ],
    [
      CLEARED,
      'a probe that worked and cleared nothing',
      looks('recovered 1 jobs', { after: counted(2) }),
    ],
    [
      CLEARED,
      'an open window that is ended, its count left',
      looks('outage 6 jobs', { before: { ...counted(2), openUntil: OPEN } }),
    ],
    [
      CLEARED,
      'an open window that is made to end earlier',
      looks('outage 6 jobs', {
        before: { ...counted(2), openUntil: OPEN },
        after: { ...counted(2), openUntil: OPEN - 60_000 },
      }),
    ],
    [
      CLEARED,
      'a count set back at a slot after that of the probe',
      looks('recovered 2 jobs', { before: counted(2) }),
    ],
    [
      CLEARED,
      'a count set back after the recovery, at the number of an outage slot with a probe',
      {
        ...looks('recovered 2 jobs', { before: counted(2) }),
        jobCalls: refused.jobCalls.map((c) =>
          c.phase === 'outage' && c.slot === 2 ? { ...c, heard: [PROBE], probed: [1] } : c,
        ),
      },
    ],
    [
      CLEARED,
      'a failure counted for a search whose calls worked, from a count of 0',
      looks('recovered 2 search', { after: counted(1) }),
    ],
    [
      CLEARED,
      'a success recorded while the server was down, at a count of 0',
      looks('outage 2 jobs', { after: { ...counted(0), workedAt: OPEN } }),
    ],
    [
      CLEARED,
      "a failure of another endpoint's call counted here",
      looks('outage 5 search', { before: counted(0), after: counted(2) }),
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
    expect(failing(armChecks(control, { ...refused, ...change }))).toEqual([expected].flat());
  });

  it('say what was done to a breaker, and while who was asking', () => {
    const said = (change: Partial<ArmRecord>) =>
      armChecks(control, { ...refused, ...change }).flatMap((c) => c.violations);
    expect(said(looks('outage 6 jobs', { after: counted(0) }))).toEqual([
      'endpoint 1, outage slot 6, nobody searching: its count went from 2 to 0 while the server was down',
    ]);
    expect(said(looks('outage 5 search', { before: counted(3), after: counted(1) }))).toEqual([
      'endpoint 1, outage slot 5, over a search: its count went from 3 to 1 while the server was down',
    ]);
    expect(said(looks('recovered 1 jobs', { after: counted(1) }))).toEqual([
      'endpoint 1, recovered slot 1, nobody searching: its count is 1 after a probe with the server up',
    ]);
    expect(said(looks('recovered 2 search', { after: counted(1) }))).toEqual([
      'endpoint 1, recovered slot 2, over a search: its count is 1 after a search with the server up',
    ]);
    expect(said(looks('recovered 2 jobs', { before: counted(2) }))).toEqual([
      'endpoint 1, recovered slot 2, nobody searching: its count went from 2 to 0 with no search and no probe of it',
    ]);
    const worked = { ...counted(0), workedAt: OPEN };
    expect(said(looks('outage 2 jobs', { after: worked }))).toEqual([
      'endpoint 1, outage slot 2, nobody searching: a call was recorded as worked while the server was down',
    ]);
    const rose = { before: counted(0), after: counted(2) };
    expect(said(looks('outage 5 search', rose))).toEqual([
      'endpoint 1, outage slot 5, over a search: its count rose by 2, and the search made 1 call(s) to it',
    ]);
    expect(said(looks('outage 5 search', { ...rose, calls: 2 }))).toEqual([]);
    const open = { ...counted(2), openUntil: OPEN };
    expect(said(looks('outage 6 jobs', { before: open }))).toEqual([
      'endpoint 1, outage slot 6, nobody searching: its window was cleared or ends earlier while the server was down',
    ]);
  });

  it('let a breaker count, open and open again in a search, and be cleared by one that works', () => {
    const passes = (change: Partial<ArmRecord>) =>
      expect(failing(armChecks(control, { ...refused, ...change }))).toEqual([]);
    const open = (failures: number, at: number) => ({ ...counted(failures), openUntil: at });
    passes(looks('outage 5 search', { before: counted(2), after: open(3, OPEN) }));
    // The trial call after the window failed: the count goes on, and the window is a new one.
    const again = open(4, OPEN + 900_000);
    passes(looks('outage 5 search', { before: open(3, OPEN), after: again }));
    passes(looks('recovered 1 jobs', { before: again, after: { ...again, ...counted(0) } }));
    passes({
      breakers: refused.breakers.map((b) =>
        b.phase === 'recovered' && b.over === 'search' ? { ...b, before: counted(2) } : b,
      ),
    });
  });

  it("read the control arm's looks too, and count them in no arm's n", () => {
    const shown = (c: ArmRecord) =>
      armChecks(c, refused).find((x) => x.name.startsWith('breakers_are_cleared'));
    const sound = shown(control);
    expect(sound?.violations).toEqual([]);
    expect(sound?.n).toBe(refused.breakers.filter((b) => b.before.failures > 0).length);
    expect(sound?.note).toBe('endpoint 1: 6, endpoint 2: 6');
    const searched = { ...control, ...looks('outage 5 search', { after: counted(1) }, control) };
    expect(shown(searched)).toMatchObject({
      n: sound?.n,
      violations: [
        'control, endpoint 1, outage slot 5, over a search: its count is 1 after a search with the server up',
      ],
    });
    const worked = { ...counted(0), workedAt: OPEN };
    const told = { ...control, ...looks('outage 5 jobs', { after: worked }, control) };
    expect(shown(told)?.violations).toEqual([
      'control, endpoint 1, outage slot 5, nobody searching: a call was recorded as worked with no search and no probe of it',
    ]);
  });

  it('show an endpoint whose breaker never stood at a failure', () => {
    const breakers = refused.breakers.map((b) =>
      b.endpoint === 2 ? { ...b, before: counted(0), after: counted(0) } : b,
    );
    const shown = armChecks(control, { ...refused, breakers }).find((c) =>
      c.name.startsWith('breakers_are_cleared'),
    );
    expect(shown).toMatchObject({ n: 6, violations: [], note: 'endpoint 1: 6, endpoint 2: none' });
  });

  it('see what moved a breaker in any look over the jobs of a slot, and not over a search', () => {
    const at = (slot: number, over: 'jobs' | 'search', endpoint: number, to: object) => ({
      phase: 'outage' as const,
      slot,
      over,
      calls: 0,
      endpoint,
      before: counted(1),
      after: { ...counted(1), ...to },
    });
    const all = [
      at(4, 'jobs', 2, { failures: 2 }),
      // Between the slot before and this one's searches, in them, and after them.
      at(5, 'jobs', 1, { failures: 2 }),
      at(5, 'jobs', 2, { openUntil: OPEN }),
      at(5, 'search', 2, { failures: 2, failedAt: OPEN }),
      at(5, 'jobs', 1, { failures: 2 }),
      at(5, 'jobs', 2, {}),
      { ...at(5, 'jobs', 2, { failures: 2 }), phase: 'recovered' as const },
    ];
    expect(movedUp(all, 'outage', 5)).toEqual({ failed: [1], opened: [2] });
    expect(movedUp([at(5, 'jobs', 1, { failedAt: OPEN })], 'outage', 5).failed).toEqual([1]);
    expect(movedUp([at(5, 'jobs', 1, { failures: 0 })], 'outage', 5).failed).toEqual([]);
  });

  it('do not pass an arm in which no breaker ever stood at a failure', () => {
    const none = refused.breakers.map((b) => ({ ...b, before: counted(0), after: counted(0) }));
    expect(failing(armChecks(control, { ...refused, breakers: none }))).toEqual([
      'breakers_are_cleared_only_by_a_call_that_works: not_measured',
    ]);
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
    for (const missing of ['refused', 'refused_after_searches', 'hang', 'error_503']) {
      const records = [control, ...outageArms().filter((a) => a.plan.arm !== missing)];
      const report = judgeOutage(records);
      expect(outageVerdict(report)).toBe('not_measured');
      expect(outageText(records, report)).toContain('every_outage_arm_ran: not measured (n = 3 ');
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
      /^Beside gate 2, the model outage drill in real time, one arm of four \(refused\): pass/,
    );
    // Nor does any line of it say that every arm ran.
    expect(outageText(records, report)).not.toContain('every_outage_arm_ran');
    expect(outageText(records, report)).toContain(
      "one_outage_arm_ran_in_real_time: pass (n = 1 of the gate's 4 outage arms: refused)",
    );
    const whole = [control, ...outageArms()];
    expect(outageText(whole, judgeOutage(whole))).toMatch(/^Gate 2, the model outage drill: pass/);
    expect(outageText(whole, judgeOutage(whole))).toContain('every_outage_arm_ran: pass (n = 4 ');
    // A real clock in the control alone makes no real-time drill, and nothing ran is no pass.
    expect(outageVerdict(judgeOutage([real(control), refused]))).toBe('not_measured');
    expect(outageVerdict(judgeOutage([real(control)]))).toBe('not_measured');
  });

  it('fail on a second down notice, a "back" during the outage, and none at all', () => {
    const [first, second, ...back] = refused.notices;
    if (first === undefined || second === undefined) throw new Error('two notices');
    const during = (notices: ArmRecord['notices']) => {
      const watch = refused.deliveries.filter((d) => d.of !== 'system');
      const events = [...new Set(notices.map((n) => n.event))];
      return failing(
        armChecks(control, {
          ...refused,
          notices,
          deliveries: [...events.map(() => delivery('system')), ...watch],
        }),
      );
    };
    const down = ['one_down_notice_for_the_outage: fail'];
    expect(during([first, second, { ...first, event: 2 }, ...back])).toEqual(down);
    // Each endpoint told once, in two notices.
    expect(during([first, { ...second, event: 2 }, ...back])).toEqual(down);
    expect(during([first, second, { ...first, event: 2, word: 'up' }, ...back])).toEqual([
      ...down,
      'every_back_notice_follows_a_probe: fail',
    ]);
    expect(during([first, ...back])).toEqual(down);
    // One before the outage, when nothing was down.
    expect(during([{ ...first, event: 0, phase: 'before' }, first, second, ...back])).toEqual(down);
    expect(during([first, second])).toEqual([
      'one_back_notice_for_the_outage: fail',
      'every_back_notice_follows_a_probe: not_measured',
    ]);
    const again = back.map((n) => ({ ...n, event: 4 }));
    const [one, other] = back;
    if (one === undefined || other === undefined) throw new Error('two that are back');
    for (const more of [
      [...back, ...again],
      [one, { ...other, event: 4 }],
    ]) {
      expect(during([first, second, ...more])).toEqual(['one_back_notice_for_the_outage: fail']);
    }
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

  describe('of what the jobs ask the model', () => {
    type Call = ArmRecord['jobCalls'][number];
    const at = (
      phase: Call['phase'],
      slot: number,
      heard: number,
      probed: number[],
      more: Partial<Call> = {},
    ): Call => ({
      phase,
      slot,
      heard: Array.from({ length: heard }, () => PROBE),
      probed,
      open: [],
      failed: [],
      opened: [],
      ...more,
    });
    /** One probe heard, its request changed in one thing. */
    const asked = (body: object, keyed = true): Call =>
      at('outage', 4, 1, [1], { heard: [{ keyed, body: { ...PROBE.body, ...body } }] });
    const hang: ArmRecord = { ...refused, plan: PLANS.hang };
    const broken: ArmRecord = { ...refused, plan: PLANS.error_503 };
    const verdict = (r: ArmRecord, ...jobCalls: Call[]) =>
      verdictOf(requestCheck([{ ...r, jobCalls }]));

    it('take its record, and a probe an endpoint and slot after a down', () => {
      expect(verdictOf(requestCheck([control]))).toBe('pass');
      expect(verdictOf(requestCheck([refused]))).toBe('pass');
      // Both endpoints were told down at slot 2 of the outage.
      const all = [3, 4, 5, 6, 7, 8].map((slot) => at('outage', slot, 2, [1, 2]));
      expect(verdict(broken, ...all, at('recovered', 1, 2, [2, 1]))).toBe('pass');
      expect(verdict(broken, at('outage', 5, 1, [2]))).toBe('pass');
      // A breaker the searches opened before a slot that sends none, or whose probe is the other's.
      expect(verdict(broken, at('outage', 5, 0, [], { open: [1, 2] }))).toBe('pass');
      expect(verdict(broken, at('outage', 5, 1, [2], { open: [1] }))).toBe('pass');
      // A silent server that is back is probed like any other.
      expect(verdict(hang, at('recovered', 1, 2, [1, 2]))).toBe('pass');
      const quiet = { ...control, modelRequests: [] };
      expect(verdictOf(requestCheck([quiet]))).toBe('not_measured');
    });

    it.each<[string, ArmRecord, Call]>([
      ['a call in the control arm', control, at('outage', 3, 1, [1])],
      [
        'a call in the control arm, even after a false "down"',
        { ...control, notices: refused.notices },
        at('outage', 3, 1, [1]),
      ],
      ['a call during a hang', hang, at('outage', 5, 2, [1, 2])],
      ['a probe at the slot that found the outage', broken, at('outage', 2, 1, [1])],
      ['a probe before the outage', broken, at('before', 0, 1, [1])],
      ['a probe after the "back"', refused, at('recovered', 2, 1, [1])],
      ['two probes of one endpoint', broken, at('outage', 4, 2, [1, 1])],
      ['a call that is no recorded probe', broken, at('outage', 4, 3, [1, 2])],
      ['a probe that was recorded and never heard', broken, at('outage', 4, 1, [1, 2])],
      ['a slot with nothing but an unrecorded call', broken, at('outage', 4, 1, [])],
      ['a slot with nothing but an unheard probe', broken, at('outage', 4, 0, [1])],
      ['a probe while its breaker is open', broken, at('outage', 5, 1, [2], { open: [2] })],
      ['a failed probe the breaker counted', broken, at('outage', 4, 1, [2], { failed: [2] })],
      ['a failure counted with no call at all', broken, at('outage', 4, 0, [], { failed: [2] })],
      ['a window opened for a failed probe', broken, at('outage', 4, 1, [2], { opened: [2] })],
      ['a window opened with no call at all', broken, at('outage', 4, 0, [], { opened: [2] })],
      ['a probe with another key', broken, asked({}, false)],
      ['a probe of another model', broken, asked({ model: 'no-such-model' })],
      ['a probe with tools', broken, asked({ tools: [] })],
      ['a probe that may think', broken, asked({ thinking: { type: 'adaptive' } })],
      ['a probe that does not say', broken, asked({ thinking: undefined })],
      ['a probe given 17 output tokens', broken, asked({ max_tokens: 17 })],
      ['a probe given no limit', broken, asked({ max_tokens: undefined })],
      [
        'a second call that is no sound probe',
        broken,
        at('outage', 4, 2, [1, 2], { heard: [PROBE, { ...PROBE, keyed: false }] }),
      ],
    ])('fail on %s', (_what, arm, call) => {
      expect(verdict(arm, call)).toBe('fail');
      // Whichever arm it is in, the gate fails with it, and with nothing else.
      const add = (r: ArmRecord): ArmRecord => ({
        ...r,
        plan: r.plan.arm === arm.plan.arm ? { ...r.plan, down: arm.plan.down } : r.plan,
        jobCalls: r.jobCalls.map((c) =>
          r.plan.arm === arm.plan.arm && c.phase === call.phase && c.slot === call.slot ? call : c,
        ),
      });
      const report = judgeOutage([control, ...outageArms()].map(add));
      expect(report.requests.violations).toHaveLength(1);
      expect(outageVerdict(report)).toBe('fail');
      expect(outageVerdict({ ...report, requests: requestCheck([control, refused]) })).toBe('pass');
    });

    it.each<[string, ArmRecord, Partial<Call>, string]>([
      ['a counted failure in a hang', hang, { failed: [2] }, 'counted a call'],
      ['an opened window in a hang', hang, { opened: [2] }, 'was opened by a call'],
      ['a counted failure with the model up', control, { failed: [2] }, 'counted a call'],
    ])(
      'name %s for what it is, and not for a call that was not sent',
      (_what, arm, more, cause) => {
        const check = (calls: Call) => requestCheck([{ ...arm, jobCalls: [calls] }]).violations;
        expect(check(at('outage', 3, 0, [], more))).toEqual([
          `${arm.plan.arm}, outage slot 3: the breaker of endpoint 2 ${cause} that no person made`,
        ]);
        // A call that was sent is named first.
        const sent = arm === hang ? 'a server that does not answer' : 'with the model up';
        expect(check(at('outage', 3, 1, [2], more))).toEqual([expect.stringContaining(sent)]);
        expect(check(at('outage', 3, 0, [2], more))).toEqual([expect.stringContaining(sent)]);
        expect(check(at('outage', 3, 1, [], more))).toEqual([expect.stringContaining(sent)]);
      },
    );

    it('look at what the jobs ask, and not at what a search does', () => {
      const other = { mode: 'up', request: 'GET /v1/other', count: 1 } as const;
      const asking = (phase: string) => ({ ...control, modelRequests: [{ ...other, phase }] });
      expect(verdictOf(requestCheck([asking('search')]))).toBe('not_measured');
      expect(verdictOf(requestCheck([asking('jobs')]))).toBe('fail');
    });

    it('take the word of the endpoint that is probed, not of its neighbour', () => {
      const one = { ...broken, notices: refused.notices.filter((n) => n.endpoint === 1) };
      expect(verdict(one, at('outage', 5, 1, [1]))).toBe('pass');
      expect(verdict(one, at('outage', 5, 1, [2]))).toBe('fail');
    });

    it.each(['POST /v1/other', 'GET /v1/models', 'GET /v1/other'])(
      'fail on a request of any other kind: %s',
      (request) => {
        const other = { phase: 'jobs', mode: 'up', request, count: 1 } as const;
        expect(verdictOf(requestCheck([{ ...control, modelRequests: [other] }]))).toBe('fail');
      },
    );
  });

  it('are given a 503 arm whose breakers are opened again after its "down"', () => {
    const { searches, noticeAtSlot } = PLANS.error_503;
    const opened = searches.filter((s) => s.count > 0 && s.beforeSlot > (noticeAtSlot ?? 0));
    expect(opened).toEqual([{ beforeSlot: 5, count: 4 }]);
  });

  it('hold the 503 arm to one down, no "back" while every call fails, and one after', () => {
    const [first, second, ...back] = refused.notices;
    if (first === undefined || second === undefined) throw new Error('two notices');
    const verdict = (notices: ArmRecord['notices']) =>
      outageVerdict(
        judgeOutage([
          control,
          ...outageArms().map((r) => (r.plan.arm === 'error_503' ? { ...r, notices } : r)),
        ]),
      );
    expect(verdict(refused.notices)).toBe('pass');
    expect(verdict([first, second, { ...first, word: 'up' }, first, ...back])).toBe('fail');
    expect(verdict([first, second])).toBe('fail');
  });
});

describe('the scripted server', () => {
  it.each([
    ['up', [200, 200, 401, 401, 404, 404]],
    ['error_503', [200, 503, 401, 401, 404, 503]],
  ] as const)(
    'answers by key, by model, and a 503 its record still: %s',
    async (mode, statuses) => {
      const server = await startModelServer();
      await server.set(mode);
      const ask = async (path: string, model: string | null, key = SCRIPTED_KEY) => {
        const init = model === null ? {} : { method: 'POST', body: JSON.stringify({ model }) };
        const res = await fetch(`${server.baseUrl}${path}`, {
          ...init,
          headers: { 'x-api-key': key },
        });
        await res.text();
        return res.status;
      };
      try {
        expect([
          await ask(`/models/${MODEL}`, null),
          await ask('/messages', MODEL),
          await ask(`/models/${MODEL}`, null, 'another-key'),
          await ask('/messages', MODEL, 'another-key'),
          await ask('/models/no-such-model', null),
          await ask('/messages', 'no-such-model'),
        ]).toEqual(statuses);
        const [, first, , other] = server.requests;
        expect([first?.keyed, first?.body, other?.keyed]).toEqual([true, { model: MODEL }, false]);
      } finally {
        await server.close();
      }
    },
  );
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
  it('finds a refused outage and a 503 through the real server, and the control finds none', async () => {
    // Five slots: the second read of the lower price, which alerts, comes within the outage.
    const short = (plan: ArmPlan, beforeSlot: number) => ({
      ...plan,
      slots: 5,
      recoverySlots: 1,
      searches: [{ beforeSlot, count: 1 }],
    });
    // The control searches as the alert waits for the outbox's next minute, and the other arms do
    // not: the clock must reach that minute in each, or the drill itself makes the alert late.
    // The 503's first three searches open the breakers before slot 1 and the fourth meets them open;
    // the probes run from slot 2. One more search before slot 4 opens them again: a trial call after the window, which fails.
    const searches = [
      { beforeSlot: 1, count: 4 },
      { beforeSlot: 4, count: 1 },
    ];
    const broken = { ...short(PLANS.error_503, 1), searches };
    const plans = [short(PLANS.control, 5), short(PLANS.refused, 2), broken];
    const startAt = drillStart();
    const records = await Promise.all(plans.map((p) => runArm(p, { startAt })));
    const report = judgeOutage(records);
    // Two arms of the four: every check of them passes, and only the arms left out are missing.
    const text = outageText(records, report);
    expect(failing(report.arms.flatMap((a) => a.checks)), text).toEqual([]);
    expect([verdictOf(report.requests), outageVerdict(report)]).toEqual(['pass', 'not_measured']);
    // Two notices an outage, each of both endpoints.
    expect(records.map((r) => r.notices.length)).toEqual([0, 4, 4]);
    expect(records.map((r) => new Set(r.notices.map((n) => n.event)).size)).toEqual([0, 2, 2]);
    // None with the model up; one an endpoint after the closed port opens again; in the 503 one an
    // endpoint at every slot after the "down" but the one that finds the breakers open, none of which
    // worked, and the one that did.
    const at = (r: ArmRecord, of: (c: ArmRecord['jobCalls'][number]) => boolean) =>
      r.jobCalls.filter(of).map((c) => `${c.phase} ${c.slot}`);
    const every = ['before 0', ...[1, 2, 3, 4, 5].map((k) => `outage ${k}`), 'recovered 1'];
    for (const r of records) expect(at(r, () => true)).toEqual(every);
    expect(records.map((r) => at(r, (c) => c.probed.length === 2 && c.heard.length === 2))).toEqual(
      [[], ['recovered 1'], ['outage 2', 'outage 3', 'outage 5', 'recovered 1']],
    );
    expect(at(records[2] as ArmRecord, (c) => c.open.length === 2)).toEqual([
      'outage 1',
      'outage 4',
    ]);
    expect(records.flatMap((r) => r.jobCalls.flatMap((c) => [c.failed, c.opened]).flat())).toEqual(
      [],
    );
    // Each look at the planner's breaker in the 503: a failure a search, the window's trial call too,
    // none for a probe that failed, and all of them cleared by the one that worked.
    const seen = records[2]?.breakers.filter((b) => b.endpoint === records[2]?.endpoints[0]) ?? [];
    expect(
      seen.map((b) => `${b.phase} ${b.slot} ${b.over} ${b.before.failures} ${b.after.failures}`),
    ).toEqual([
      'before 0 jobs 0 0',
      'outage 1 jobs 0 0',
      'outage 1 search 0 1',
      'outage 1 search 1 2',
      'outage 1 search 2 3',
      'outage 1 search 3 3',
      'outage 1 jobs 3 3',
      'outage 2 jobs 3 3',
      'outage 3 jobs 3 3',
      'outage 4 jobs 3 3',
      'outage 4 search 3 4',
      'outage 4 jobs 4 4',
      'outage 5 jobs 4 4',
      'recovered 1 jobs 4 0',
      'recovered 1 search 0 0',
    ]);
    // The calls of each search to the planner and the judge, one however often it was tried: none while
    // the breakers are open, and none to the judge where its verdict is cached. And whose last call is
    // held to have worked after it, or after the looks at a slot over the jobs.
    const told = (r: ArmRecord | undefined, over: 'jobs' | 'search') => {
      const mine = r?.breakers.filter((b) => b.over === over) ?? [];
      return mine.flatMap((b, i) => {
        const next = mine[i + 1];
        if (next === undefined || b.endpoint !== r?.endpoints[0]) return [];
        const worked = [b, next].map((l) => (l.after.workedAt > 0 ? 'worked' : '-'));
        return [`${b.phase} ${b.slot}: ${b.calls} ${next.calls} ${worked.join(' ')}`];
      });
    };
    expect(records.map((r) => told(r, 'search'))).toEqual([
      ['outage 5: 1 1 worked worked', 'recovered 1: 1 0 worked worked'],
      ['outage 2: 1 1 - -', 'recovered 1: 1 1 worked worked'],
      [
        'outage 1: 1 1 - -',
        'outage 1: 1 1 - -',
        'outage 1: 1 1 - -',
        'outage 1: 0 0 - -',
        'outage 4: 1 1 - -',
        'recovered 1: 1 1 worked worked',
      ],
    ]);
    // The probe that worked, before anyone searches.
    expect(told(records[2], 'jobs').at(-1)).toBe('recovered 1: 0 0 worked worked');
    const [heard] = records[2]?.jobCalls.find((c) => c.slot === 2)?.heard ?? [];
    expect(heard).toMatchObject({ keyed: true, body: { model: MODEL, max_tokens: 16 } });
  }, 240_000);
});
