// What the outage drill's records are held to, as functions of the records alone, so that a test can
// break one field and see its check fail. The words of the gate (design plan, Phase 2, "Model outage
// drill"): searches return rules-ranked results labelled "unconfirmed", watches unaffected, the
// system notification fires once.
import { type Check, check, checkLines, gateOf, verdictText } from './checks.ts';
import { MODEL } from './model-server.ts';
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

const GATE_ARMS: ReadonlySet<ArmName> = new Set([
  'refused',
  'refused_after_searches',
  'hang',
  'error_503',
]);
const PHASES: readonly Phase[] = ['before', 'outage', 'recovered'];
/** The health slot of its phase that a notice came at: the runs begun by then. */
const slotOf = (r: ArmRecord, n: ArmRecord['notices'][number]) =>
  of(r.health, n.phase).filter((h) => h.startedAt <= n.at).length;

/** How many notices these are: one may name several endpoints. */
const eventsOf = (notices: ArmRecord['notices']) => new Set(notices.map((n) => n.event)).size;
/** That the endpoints share one notice, as an item of the check that looks at each of them. */
const oneNotice = (notices: ArmRecord['notices']) => {
  const n = eventsOf(notices);
  return { where: 'the outage', broke: n === 1 ? null : `${n} notices` };
};

/**
 * What was wrongly done to a breaker between two looks at it, or null. Two things clear one in this
 * drill (README.md lists what does in the product), and only with the server up: a search, and the
 * probe of that endpoint. Neither leaves a failure counted then. At any other time no count may fall, no
 * window be cleared or end earlier, and no call be recorded as worked; and a search may count no more
 * failures than it made calls.
 */
function wronglyMoved(arm: ArmRecord, look: ArmRecord['breakers'][number]): string | null {
  const { phase, slot, over, calls, endpoint, before, after } = look;
  const up = arm.plan.down === 'up' || phase !== 'outage';
  const probed = arm.jobCalls.some(
    (c) => c.phase === phase && c.slot === slot && c.probed.includes(endpoint),
  );
  if (up && (over === 'search' || probed)) {
    const asked = over === 'search' ? 'a search' : 'a probe';
    return after.failures === 0
      ? null
      : `its count is ${after.failures} after ${asked} with the server up`;
  }
  const when = up ? 'with no search and no probe of it' : 'while the server was down';
  const rose = after.failures - before.failures;
  return firstOf(
    rose < 0 && `its count went from ${before.failures} to ${after.failures} ${when}`,
    after.openUntil < before.openUntil && `its window was cleared or ends earlier ${when}`,
    after.workedAt > before.workedAt && `a call was recorded as worked ${when}`,
    over === 'search' &&
      rose > calls &&
      `its count rose by ${rose}, and the search made ${calls} call(s) to it`,
  );
}

/**
 * Every look of this arm and of the control. Only this arm's looks at a breaker that had counted a
 * failure make n: the others can break the check, and cannot show that it holds.
 */
function breakerCheck(control: ArmRecord, arm: ArmRecord): Check {
  const wrong = (r: ArmRecord, whose: string) =>
    r.breakers.map((b) => ({
      where: `${whose}endpoint ${b.endpoint}, ${b.phase} slot ${b.slot}, ${b.over === 'search' ? 'over a search' : 'nobody searching'}`,
      broke: wronglyMoved(r, b),
    }));
  const counted = arm.breakers.filter((b) => b.before.failures > 0);
  const looksAt = (id: number) => counted.filter((b) => b.endpoint === id).length || 'none';
  return {
    ...check(
      'breakers_are_cleared_only_by_a_call_that_works',
      'looks at a breaker that had counted a failure',
      [...wrong(control, 'control, '), ...wrong(arm, '')],
      arm.endpoints.map((id) => `endpoint ${id}: ${looksAt(id)}`).join(', '),
    ),
    n: counted.length,
  };
}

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
      'one_down_notice_for_the_outage',
      'the outage, and the endpoints that went down',
      [
        oneNotice(arm.notices.filter((n) => n.phase !== 'recovered')),
        ...arm.endpoints.map((id) => {
          // One from before the outage counts too: nothing was down then.
          const mine = arm.notices.filter((n) => n.endpoint === id && n.phase !== 'recovered');
          const words = mine.map((n) => n.word);
          const slot = mine[0] === undefined ? 0 : slotOf(arm, mine[0]);
          return {
            where: `endpoint ${id}`,
            broke: firstOf(
              words.join() !== 'down' && `its notices were: ${words.join(', ') || 'none'}`,
              slot !== arm.plan.noticeAtSlot &&
                `it came at slot ${slot}, and slot ${arm.plan.noticeAtSlot} can see the outage`,
            ),
          };
        }),
      ],
      `${eventsOf(of(arm.notices, 'outage'))} notices during the outage, for ${arm.endpoints.length} endpoints`,
    ),
    check('one_back_notice_for_the_outage', 'the outage, and the endpoints that came back', [
      oneNotice(of(arm.notices, 'recovered')),
      ...arm.endpoints.map((id) => {
        const mine = of(arm.notices, 'recovered').filter((n) => n.endpoint === id);
        const words = mine.map((n) => n.word);
        const slot = mine[0] === undefined ? 0 : slotOf(arm, mine[0]);
        return {
          where: `endpoint ${id}`,
          broke: firstOf(
            words.join() !== 'up' && `its notices were: ${words.join(', ') || 'none'}`,
            slot !== 1 && `it came at slot ${slot} after the recovery`,
          ),
        };
      }),
    ]),
    check(
      'every_back_notice_follows_a_probe',
      'endpoints that a notice says are back',
      arm.notices
        .filter((n) => n.word === 'up')
        .map((n) => {
          const slot = slotOf(arm, n);
          const calls = arm.jobCalls.find((c) => c.phase === n.phase && c.slot === slot);
          return {
            where: `endpoint ${n.endpoint}, ${n.phase} slot ${slot}`,
            broke: firstOf(
              !calls?.probed.includes(n.endpoint) && 'no probe of it is recorded at that slot',
              calls?.heard.length !== calls?.probed.length &&
                'the server did not hear each probe that is recorded there',
            ),
          };
        }),
      'nobody searches between the recovery and the notice, so nothing but a probe can have worked',
    ),
    breakerCheck(control, arm),
    check('every_notice_and_alert_is_accepted_in_app_only', 'deliveries', [
      ...arm.deliveries.map((d, i) => ({
        where: `delivery ${i + 1} (${d.of})`,
        broke: firstOf(
          d.channel !== 'in_app' && `went to ${d.channel}`,
          d.state !== 'accepted' && `is ${d.state}`,
        ),
      })),
      ...(arm.deliveries.length === eventsOf(arm.notices) + arm.alerts.length
        ? []
        : [
            {
              where: 'all',
              broke: `${arm.deliveries.length} deliveries for ${eventsOf(arm.notices) + arm.alerts.length} events`,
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

/** What is wrong with a call of the jobs as a health probe (S§5.7), as the server heard it, or null. */
function badProbe({ keyed, body }: ArmRecord['jobCalls'][number]['heard'][number]): string | null {
  const b = body as {
    model?: unknown;
    tools?: unknown;
    thinking?: { type?: unknown };
    max_tokens?: unknown;
  } | null;
  return firstOf(
    !keyed && 'a call without the stored key',
    b?.model !== MODEL && `a call to the model ${JSON.stringify(b?.model)}`,
    b?.tools !== undefined && 'a call with tools',
    b?.thinking?.type !== 'disabled' && 'a call that may think',
    !(typeof b?.max_tokens === 'number' && b.max_tokens <= 16) &&
      `a call given ${JSON.stringify(b?.max_tokens)} output tokens`,
  );
}

/**
 * What the server's jobs ask the model for (S§5.7 "The health probe"): its record, which is free, and
 * one small call at most for an endpoint at a health slot, only once that endpoint is notified as
 * down and while its breaker is not open. None with the model up, and none to a server that does not
 * answer. No breaker counts a probe that fails, or opens for one (what clears one is a check of each
 * arm). Every arm is read; a closed port hears nothing, and a probe sent to one is still in the run
 * rows.
 */
export function requestCheck(arms: readonly ArmRecord[]): Check {
  const kinds = arms.flatMap((a) =>
    a.modelRequests
      .filter((r) => r.phase === 'jobs')
      .map((r) => ({
        where: a.plan.arm,
        broke:
          r.request.startsWith('GET /v1/models/') || r.request === 'POST /v1/messages'
            ? null
            : `${r.request} (${r.count} times)`,
      })),
  );
  const calls = arms.flatMap((a) =>
    a.jobCalls
      .filter((c) => [c.heard, c.probed, c.failed, c.opened].some((of) => of.length > 0))
      .map((c) => {
        /** The word an endpoint was last told by before this slot. */
        const wordAt = (endpoint: number) =>
          a.notices
            .filter((n) => n.endpoint === endpoint)
            .filter((n) =>
              n.phase === c.phase
                ? slotOf(a, n) < c.slot
                : PHASES.indexOf(n.phase) < PHASES.indexOf(c.phase),
            )
            .at(-1)?.word;
        const early = c.probed.find((id) => wordAt(id) !== 'down');
        const shut = c.probed.find((id) => c.open.includes(id));
        /** A breaker that was moved is no call: what moved it need not have sent one. */
        const called = c.heard.length + c.probed.length > 0;
        return {
          where: `${a.plan.arm}, ${c.phase} slot ${c.slot}`,
          broke: firstOf(
            called && a.plan.arm === 'control' && 'a model call with the model up',
            called &&
              a.plan.down === 'hang' &&
              c.phase === 'outage' &&
              'a model call to a server that does not answer',
            c.heard.length !== c.probed.length &&
              `${c.heard.length} model calls heard, and ${c.probed.length} probes recorded`,
            new Set(c.probed).size !== c.probed.length && 'an endpoint probed twice',
            early !== undefined && `endpoint ${early} probed, and not notified as down`,
            shut !== undefined && `endpoint ${shut} probed while its breaker was open`,
            c.failed.length > 0 &&
              `the breaker of endpoint ${c.failed.join(', ')} counted a call that no person made`,
            c.opened.length > 0 &&
              `the breaker of endpoint ${c.opened.join(', ')} was opened by a call that no person made`,
            ...c.heard.map(badProbe),
          ),
        };
      }),
  );
  return check(
    'jobs_ask_the_model_only_for_its_record_and_a_probe_after_a_down',
    "kinds of request from the server's jobs, and slots with a model call of theirs",
    [...kinds, ...calls],
  );
}

export interface OutageReport {
  readonly arms: readonly { readonly arm: ArmName; readonly checks: readonly Check[] }[];
  readonly requests: Check;
  /** Which arms there are: all of the gate's, or the one that is waited out in real time. */
  readonly ran: Check;
  readonly realTime: boolean;
}

export function judgeOutage(records: readonly ArmRecord[]): OutageReport {
  const control = records.find((r) => r.plan.arm === 'control');
  if (control === undefined) throw new Error('the outage drill has no control arm');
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
    ? `Beside gate 2, the model outage drill in real time, one arm of four (${r.arms.map((a) => a.arm).join(', ')})`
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
          .join(', ')}); ${eventsOf(of(a.notices, 'outage'))} notices in the outage`,
    ),
    'Checks, the arms',
    ...checkLines([r.ran]),
    ...r.arms.flatMap((a) => [`Checks, ${a.arm}`, ...checkLines(a.checks)]),
    'Checks, who asks the model',
    ...checkLines([r.requests]),
  ].join('\n');
}
