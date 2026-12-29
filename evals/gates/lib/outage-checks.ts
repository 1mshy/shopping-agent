// What the outage drill's records are held to, as functions of the records alone, so that a test can
// break one field and see its check fail. The words of the gate (design plan, Phase 2, "Model outage
// drill"): searches return rules-ranked results labelled "unconfirmed", watches unaffected, the
// system notification fires once.
import { type Check, check, checkLines, gateOf, verdictText } from './checks.ts';
import { type ArmName, type ArmRecord, DROPPING_URL, type Phase, UNDECIDED_URL } from './outage.ts';

/**
 * What the board must say of a row the rules left undecided while no model judged (S§5.6). Written
 * here and not taken from the app's strings: a label reworded into something false must fail.
 */
export const UNCONFIRMED =
  'Unconfirmed: the rules could not tell whether this is the product, and no model judged it';
/** A tick of the sweep: how much later than the control's a read, an alert or a delivery may be. */
export const LATE_MS = 60_000;
/** A search's own 40 s deadline (S§5.6) and a second for what the drill's timer holds beside it. */
export const SEARCH_LIMIT_MS = 41_000;
/** The dropped listing after its drop (outage.ts). */
const DROPPED_MINOR = 9_000;
const UNDECIDED_HOST = new URL(UNDECIDED_URL).host;

const of = <T extends { readonly phase: Phase }>(items: readonly T[], phase: Phase) =>
  items.filter((i) => i.phase === phase);
const firstOf = (...broken: readonly (string | false | null)[]): string | null =>
  broken.find((b): b is string => typeof b === 'string') ?? null;

const GATE_ARMS: ReadonlySet<ArmName> = new Set(['refused', 'refused_after_searches', 'hang']);

/** The checks of one outage arm, against the control arm of the same run. */
export function armChecks(control: ArmRecord, arm: ArmRecord): Check[] {
  const down = of(arm.searches, 'outage');
  const at = (s: { when: string }) => `search ${s.when}`;
  const watchPath = (r: ArmRecord) => ({
    reads: r.reads.map((o) => `${o.url} ${o.sticker} ${o.currency} ${o.availability} (${o.phase})`),
    alerts: r.alerts.map((a) => `${a.kind} ${a.url} (${a.phase})`),
    deliveries: r.deliveries
      .filter((d) => d.of !== 'system')
      .map((d) => `${d.of} ${d.channel} ${d.state} after ${d.attempts}`),
  });
  const [mine, theirs] = [watchPath(arm), watchPath(control)];
  /** What the watch path did and when, in the order it did it. */
  const timesOf = (r: ArmRecord) => ({
    reads: r.reads.map((o) => o.at),
    alerts: r.alerts.map((a) => a.at),
    deliveries: r.deliveries.filter((d) => d.of !== 'system').map((d) => d.acceptedAt),
  });
  const [myTimes, theirTimes] = [timesOf(arm), timesOf(control)];
  /** The health slot of its phase that a notice came at: the runs begun by then. */
  const slotOf = (n: ArmRecord['notices'][number]) =>
    of(arm.health, n.phase).filter((h) => h.startedAt <= n.at).length;
  const drops = of(arm.alerts, 'outage').filter(
    (a) => a.kind === 'price_drop' && a.url === DROPPING_URL,
  );

  return [
    check(
      'searches_return_ranked_results',
      'searches while the model was down',
      down.map((s) => ({
        where: at(s),
        broke: firstOf(
          s.status !== 'completed' && `ended ${s.status}`,
          s.kind !== 'ranked' && `its result is ${s.kind ?? 'none'}`,
          !s.rows.some((r) => r.priceMinor !== null) && 'no row with a price',
          s.wallMs > SEARCH_LIMIT_MS && `took ${s.wallMs} ms`,
        ),
      })),
    ),
    check(
      'both_model_steps_were_lost',
      'searches while the model was down',
      down.map((s) => {
        const lost = (step: string) => s.modelSteps.some((m) => m.step === step);
        return {
          where: at(s),
          broke: firstOf(
            !lost('interpret') && 'the interpret step is not recorded as lost',
            !lost('judge') && 'the judge step is not recorded as lost',
            s.rulesOnly !== true && 'it does not say that only the rules ranked it',
            s.rows.some((r) => r.decidedBy === 'model') && 'a row was decided by the model',
          ),
        };
      }),
    ),
    check(
      'undecided_rows_are_labelled_unconfirmed',
      'searches with an undecided row',
      down.map((s) => {
        const undecided = s.rows.filter((r) => r.relation === 'unknown');
        const wrong = undecided.find((r) => r.label !== UNCONFIRMED);
        return {
          where: at(s),
          broke: firstOf(
            !undecided.some((r) => r.host === UNDECIDED_HOST) &&
              'the page that only a model can decide is not among its undecided rows',
            wrong !== undefined && `${wrong.host} is labelled ${JSON.stringify(wrong.label)}`,
          ),
        };
      }),
      'the undecided rows only: a row the rules decide keeps its own label (S§5.6 "Rules only")',
    ),
    check(
      'the_model_decides_that_row_while_it_answers',
      'searches with the model up (the control, and this arm after recovery)',
      [...control.searches, ...of(arm.searches, 'recovered')].map((s) => ({
        where: at(s),
        broke: firstOf(
          s.modelSteps.length > 0 && 'a model step was lost with the model up',
          s.rows.find((r) => r.host === UNDECIDED_HOST)?.decidedBy !== 'model' &&
            'the model did not decide the row',
        ),
      })),
    ),
    check(
      'watches_are_as_with_the_model_up',
      "of the watch path's reads, alerts and deliveries",
      (['reads', 'alerts', 'deliveries'] as const).flatMap((what) => {
        const length = Math.max(mine[what].length, theirs[what].length);
        return Array.from({ length }, (_, i) => ({
          where: `${what} no. ${i + 1}`,
          broke:
            mine[what][i] === theirs[what][i]
              ? null
              : `${mine[what][i] ?? 'nothing'}, and with the model up ${theirs[what][i] ?? 'nothing'}`,
        }));
      }),
    ),
    check(
      'watches_are_no_later_than_with_the_model_up',
      "times of the watch path's reads, alerts and deliveries",
      (['reads', 'alerts', 'deliveries'] as const).flatMap((what) =>
        myTimes[what].flatMap((mineAt, i) => {
          const theirsAt = theirTimes[what][i];
          // One that is missing on either side is the check's above.
          if (theirsAt === undefined) return [];
          const where = `${what} no. ${i + 1}`;
          if (theirsAt === null || mineAt === null) {
            const whose = mineAt === null ? 'it' : "the control's";
            return [{ where, broke: `${whose} has no accepted time to compare` }];
          }
          const late = Date.parse(mineAt) - Date.parse(theirsAt);
          return [
            { where, broke: late > LATE_MS ? `${late} ms later than with the model up` : null },
          ];
        }),
      ),
      `at most ${LATE_MS} ms later, a tick of the sweep`,
    ),
    check(
      'the_drop_during_the_outage_is_alerted_once',
      'watched listings read at a lower price during the outage',
      of(arm.reads, 'outage').some((r) => r.url === DROPPING_URL && r.sticker === DROPPED_MINOR)
        ? [
            {
              where: DROPPING_URL,
              broke: drops.length === 1 ? null : `${drops.length} price-drop alerts`,
            },
          ]
        : [],
    ),
    check(
      'the_health_job_ran_at_every_slot',
      'health slots of the outage',
      Array.from({ length: arm.plan.slots }, (_, i) => {
        const runs = of(arm.health, 'outage');
        return {
          where: `slot ${i + 1}`,
          broke: firstOf(
            runs.length !== arm.plan.slots && `${runs.length} runs over ${arm.plan.slots} slots`,
            runs[i] !== undefined && runs[i].status !== 'completed' && `ended ${runs[i].status}`,
            runs[i] !== undefined &&
              runs[i].detail?.checked !== arm.endpoints.length &&
              'it did not check every endpoint',
          ),
        };
      }),
    ),
    check(
      'one_down_notice_per_endpoint',
      'endpoints that went down',
      arm.endpoints.map((id) => {
        // One from before the outage counts too: nothing was down then.
        const mine = arm.notices.filter((n) => n.endpoint === id && n.phase !== 'recovered');
        const words = mine.map((n) => n.word);
        const slot = mine[0] === undefined ? 0 : slotOf(mine[0]);
        return {
          where: `endpoint ${id}`,
          broke: firstOf(
            words.join() !== 'down' && `its notices were: ${words.join(', ') || 'none'}`,
            slot !== arm.plan.noticeAtSlot &&
              `it came at slot ${slot}, and slot ${arm.plan.noticeAtSlot} can see the outage`,
          ),
        };
      }),
      `${of(arm.notices, 'outage').length} notices for the one outage: one for each endpoint`,
    ),
    check(
      'one_back_notice_per_endpoint',
      'endpoints that came back',
      arm.endpoints.map((id) => {
        const mine = of(arm.notices, 'recovered').filter((n) => n.endpoint === id);
        const words = mine.map((n) => n.word);
        const slot = mine[0] === undefined ? 0 : slotOf(mine[0]);
        return {
          where: `endpoint ${id}`,
          broke: firstOf(
            words.join() !== 'up' && `its notices were: ${words.join(', ') || 'none'}`,
            slot !== 1 && `it came at slot ${slot} after the recovery`,
          ),
        };
      }),
    ),
    check('every_notice_and_alert_is_accepted_in_app_only', 'deliveries', [
      ...arm.deliveries.map((d, i) => ({
        where: `delivery ${i + 1} (${d.of})`,
        broke: firstOf(
          d.channel !== 'in_app' && `went to ${d.channel}`,
          d.state !== 'accepted' && `is ${d.state}`,
        ),
      })),
      ...(arm.deliveries.length === arm.notices.length + arm.alerts.length
        ? []
        : [
            {
              where: 'all',
              broke: `${arm.deliveries.length} deliveries for ${arm.notices.length + arm.alerts.length} events`,
            },
          ]),
    ]),
    check('no_job_failed', 'job runs', [
      ...Array.from({ length: arm.jobRuns - arm.failedJobRuns.length }, () => ({
        where: '',
        broke: null,
      })),
      ...arm.failedJobRuns.map((r) => ({
        where: `${r.job} at ${r.startedAt}`,
        broke: `ended ${r.status}`,
      })),
      ...arm.errors.map((broke) => ({ where: 'the runtime reported', broke })),
    ]),
  ];
}

/**
 * Only a server that can be reached sees who asks: the control's, and a silent one. The 503 arm's
 * could too, and is left out: nothing of that arm is part of the gate.
 */
export function requestCheck(arms: readonly ArmRecord[]): Check {
  const seen = arms
    .filter((a) => a.plan.arm === 'control' || GATE_ARMS.has(a.plan.arm))
    .filter((a) => a.plan.down !== 'closed')
    .flatMap((a) => a.modelRequests.map((r) => ({ ...r, arm: a.plan.arm })))
    .filter((r) => r.phase === 'jobs');
  return check(
    'jobs_ask_the_model_for_nothing_but_its_record',
    "kinds of request from the server's jobs, at a server that can hear them",
    seen.map((r) => ({
      where: r.arm,
      broke: r.request.startsWith('GET /v1/models/') ? null : `${r.request} (${r.count} times)`,
    })),
  );
}

/** The 503 arm, reported beside the gate and never part of it. */
export interface Beside503 {
  readonly notices: readonly string[];
  /** "Is back" notices sent while the server still answered every call with 503. */
  readonly falseBacks: number;
  readonly downs: number;
}
export function beside503(arm: ArmRecord): Beside503 {
  const during = of(arm.notices, 'outage');
  return {
    notices: arm.notices.map((n) => `${n.at} endpoint ${n.endpoint} ${n.word} (${n.phase})`),
    falseBacks: during.filter((n) => n.word === 'up').length,
    downs: during.filter((n) => n.word === 'down').length,
  };
}

export interface OutageReport {
  readonly arms: readonly { readonly arm: ArmName; readonly checks: readonly Check[] }[];
  readonly requests: Check;
  /** Which arms there are: all of the gate's, or the one that is waited out in real time. */
  readonly ran: Check;
  readonly realTime: boolean;
  readonly beside: Beside503 | null;
}

export function judgeOutage(records: readonly ArmRecord[]): OutageReport {
  const control = records.find((r) => r.plan.arm === 'control');
  if (control === undefined) throw new Error('the outage drill has no control arm');
  const broken = records.find((r) => r.plan.arm === 'error_503');
  const realTime = records.every((r) => r.clock.mode === 'real');
  const ran = new Set(records.map((r) => r.plan.arm).filter((a) => GATE_ARMS.has(a)));
  const which = [...ran].join(', ') || 'none';
  const { size } = GATE_ARMS;
  return {
    ran: {
      ...(realTime
        ? {
            name: 'one_outage_arm_ran_in_real_time',
            of: `of the gate's ${size} outage arms: ${which}`,
            needs: 1,
          }
        : {
            name: 'every_outage_arm_ran',
            of: `of ${size} outage arms, ${size} needed: ${which}`,
            needs: size,
          }),
      n: ran.size,
      violations: [],
    },
    realTime,
    arms: records
      .filter((r) => GATE_ARMS.has(r.plan.arm))
      .map((r) => ({ arm: r.plan.arm, checks: armChecks(control, r) })),
    requests: requestCheck(records),
    beside: broken === undefined ? null : beside503(broken),
  };
}

export const outageVerdict = (r: OutageReport) =>
  gateOf([r.ran, ...r.arms.flatMap((a) => a.checks), r.requests]);

export function outageText(records: readonly ArmRecord[], r: OutageReport): string {
  const clockOf = (a: ArmRecord) =>
    a.clock.mode === 'real'
      ? `the machine's clock plus a constant ${a.clock.offsetMsAtDown} ms from the outage on`
      : `the machine's clock plus an offset moved from ${a.clock.offsetMsAtDown} to ${a.clock.offsetMsAtEnd} ms during the outage`;
  const title = r.realTime
    ? `Beside gate 2, the model outage drill in real time, one arm of three (${r.arms.map((a) => a.arm).join(', ')})`
    : 'Gate 2, the model outage drill';
  return [
    `${title}: ${verdictText(outageVerdict(r))}`,
    ...records.map(
      (a) =>
        `  ${a.plan.arm}: server ${a.plan.down}, ${a.plan.slots} health slots; ${clockOf(a)}; ${of(a.searches, 'outage').length} searches in the outage (${of(
          a.searches,
          'outage',
        )
          .map((s) => `${s.wallMs} ms`)
          .join(', ')}); ${of(a.notices, 'outage').length} notices in the outage`,
    ),
    'Checks, the arms',
    ...checkLines([r.ran]),
    ...r.arms.flatMap((a) => [`Checks, ${a.arm}`, ...checkLines(a.checks)]),
    'Checks, who asks the model',
    ...checkLines([r.requests]),
    ...(r.beside === null
      ? []
      : [
          'Beside the gate, never its result: a server that is reached and answers 503',
          `  ${r.beside.downs} "is down" and ${r.beside.falseBacks} "is back" notices while every call was answered 503`,
          ...r.beside.notices.map((n) => `  ${n}`),
        ]),
  ].join('\n');
}
