// Gate 3, "cancelling a run during a model step returns partial evidence and makes no further model
// call", as functions of the records alone. The orchestrator's rule (2026-12-22, after the review):
//
// - A request or a model step that starts after a cancel was sent fails the drill, whether or not
//   the trial counts.
// - A trial counts when the cancel hit the step: the step's last attempt ended `aborted`.
// - It is missed only when the step had already ended as the cancel was sent.
// - A cancel that was answered and not acted on fails the drill; it is no miss.
// - A cell of the plan with fewer counted trials than its least is not measured.
//
// One kind of trial the rule does not name: the attempt failed by itself (a 529, say) and the cancel
// stopped what would have followed. It counts for nothing, and only where the product's own record
// says that the cancel took hold; else it fails as one that was not acted on.
import { SENTENCES } from '../../../apps/server/src/chat/sentences.ts';
import { type Check, check } from './checks.ts';
import type { CancelPlan, CancelUnit } from './live.ts';

const ROLE = { interpret: 'planner', judge: 'judge', chat: 'chat' } as const;

export type Fate =
  | { readonly fate: 'counted'; readonly when: CancelPlan['when'] }
  | { readonly fate: 'missed' | 'not_sent' | 'failed_by_itself' | 'ignored'; readonly why: string };

export function fateOf(u: CancelUnit): Fate {
  const { cancel, plan } = u;
  if (cancel === null) {
    return { fate: 'not_sent', why: "the step's request never left, so nothing was cancelled" };
  }
  // The step that was running: one that began later is a call after the cancel (`afterCancel`).
  const step = u.steps.findLast((s) => s.role === ROLE[plan.step] && s.startedAt <= cancel.at);
  const last = step?.attempts.at(-1);
  if (step === undefined || last === undefined) {
    return { fate: 'ignored', why: 'the record does not hold the step that was cancelled' };
  }
  const late = 'the step had ended before the cancel was sent';
  if (step.endedAt < cancel.at) return { fate: 'missed', why: late };
  if (last.ended === 'aborted') {
    // By what had come, not by what was planned.
    return { fate: 'counted', when: cancel.headersHadCome ? 'mid_stream' : 'before_headers' };
  }
  // Its whole reply was here as the cancel was sent, whatever the record's clock says.
  if (cancel.stepReply === 'whole') return { fate: 'missed', why: late };
  const tookHold =
    u.search === null
      ? u.runStatus === 'cancelled'
      : u.search.modelSteps.some((m) => m.step === plan.step && m.ended === 'cut');
  if (!last.replied && tookHold) {
    return { fate: 'failed_by_itself', why: `the attempt had failed by itself (${last.ended})` };
  }
  return {
    fate: 'ignored',
    why: `the cancel was answered ${JSON.stringify(cancel.answered)} and not acted on: the step went on and ended ${last.ended}`,
  };
}

/** What began after the cancel was sent, in words; null when nothing did. */
export function afterCancel(u: CancelUnit): string | null {
  const { cancel } = u;
  if (cancel === null) return null;
  const sent = u.calls.length - cancel.callsBefore;
  const began = u.steps.filter((s) => s.startedAt > cancel.at).length;
  if (sent > 0) return `${sent} requests left after the cancel`;
  return began > 0 ? `${began} model steps began after the cancel` : null;
}

const CELLS = (['interpret', 'judge', 'chat'] as const).flatMap((step) =>
  (['before_headers', 'mid_stream'] as const).map((when) => ({ step, when })),
);
/** The least counted trials of a cell: all of one or two, and all but one of more. */
export const leastOf = (planned: number): number =>
  planned >= 3 ? planned - 1 : Math.max(1, planned);

const judged = (units: readonly CancelUnit[]) => units.map((u) => ({ u, is: fateOf(u) }));
const countedOf = (units: readonly CancelUnit[]) =>
  judged(units).flatMap(({ u, is }) =>
    is.fate === 'counted' && u.cancel !== null ? [{ u, cancel: u.cancel }] : [],
  );

/** `plans`: every trial of the plan, run or not. */
export function cancelChecks(units: readonly CancelUnit[], plans: readonly CancelPlan[]): Check[] {
  const all = judged(units);
  const trials = countedOf(units);
  const searches = trials.filter((t) => t.u.plan.step !== 'chat');
  return [
    ...CELLS.map(({ step, when }): Check => {
      const planned = plans.filter((p) => p.step === step && p.when === when).length;
      // A counted trial is where it landed; any other, where it was meant to.
      const here = all.filter(
        ({ u, is }) =>
          u.plan.step === step && (is.fate === 'counted' ? is.when : u.plan.when) === when,
      );
      const needs = leastOf(planned);
      return {
        name: `no_model_call_after_a_cancel_${step}_${when}`,
        of: `of ${planned} planned trials landed in the step, at least ${needs} needed`,
        n: here.filter(({ is }) => is.fate === 'counted').length,
        needs,
        violations: here.flatMap(({ u, is }) => {
          const after = afterCancel(u);
          return [
            ...(after === null ? [] : [`${u.key}: ${after}`]),
            ...(is.fate === 'ignored' ? [`${u.key}: ${is.why}`] : []),
          ];
        }),
      };
    }),
    check(
      'the_run_ends_cancelled',
      'trials whose cancel hit the step',
      trials.map(({ u }) => {
        const status = u.search === null ? u.runStatus : u.search.status;
        return { where: u.key, broke: status === 'cancelled' ? null : `ended ${status}` };
      }),
    ),
    check(
      'the_cut_step_is_named',
      'search trials whose cancel hit the step',
      searches.map(({ u }) => ({
        where: u.key,
        broke: u.search?.modelSteps.some((m) => m.step === u.plan.step && m.ended === 'cut')
          ? null
          : 'the coverage does not say that the step was cut',
      })),
    ),
    check(
      'a_cancel_in_the_judge_returns_what_was_read',
      'judge trials whose cancel hit the step',
      searches
        .filter((t) => t.u.plan.step === 'judge')
        .map(({ u }) => {
          const priced = new Set(
            u.search?.rows.filter((r) => r.priceMinor !== null).map((r) => r.host),
          );
          const lost = u.shopsRead.filter((host) => !priced.has(host));
          return {
            where: u.key,
            broke:
              priced.size === 0
                ? 'no row with a price'
                : lost.length > 0
                  ? `read and not shown: ${lost.join(', ')}`
                  : null,
          };
        }),
      'a cancel in the interpret step comes before any shop is read, so it has no row to return',
    ),
    check(
      'the_chat_says_it_was_stopped',
      'chat trials whose cancel hit the step',
      trials
        .filter((t) => t.u.plan.step === 'chat')
        .map(({ u }) => ({
          where: u.key,
          broke: u.reply?.startsWith(SENTENCES.cancelled)
            ? null
            : 'the stored reply is not the one for a stopped answer',
        })),
    ),
  ];
}

const WORDS: Record<Exclude<Fate['fate'], 'counted'>, string> = {
  missed: 'missed',
  not_sent: 'not counted',
  failed_by_itself: 'not counted',
  ignored: 'NOT ACTED ON',
};

export function cancelNotes(units: readonly CancelUnit[], plans: readonly CancelPlan[]): string[] {
  const trials = countedOf(units);
  const times = trials.map((t) => t.cancel.endedAfterMs).sort((a, b) => a - b);
  return [
    `  ${trials.length} of ${plans.length} planned trials landed in the step`,
    ...judged(units).flatMap(({ u, is }) =>
      is.fate === 'counted' ? [] : [`    ${WORDS[is.fate]}: ${u.key}: ${is.why}`],
    ),
    ...(times.length === 0
      ? []
      : [`  from the cancel to the run's end: ${times[0]} to ${times.at(-1)} ms`]),
    `  records were read again ${units[0]?.settledMs ?? 0} ms after each run's end; nothing here shows that the provider stopped`,
  ];
}
