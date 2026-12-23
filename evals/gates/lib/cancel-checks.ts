// Gate 3, "cancelling a run during a model step returns partial evidence and makes no further model
// call", as functions of the records alone. A trial counts only when the cancel hit the step: the
// step's last attempt ended `aborted`. Any other is a miss, listed and never replaced.
import { SENTENCES } from '../../../apps/server/src/chat/sentences.ts';
import { type Check, check } from './checks.ts';
import type { CancelPlan, CancelUnit } from './live.ts';

const ROLE = { interpret: 'planner', judge: 'judge', chat: 'chat' } as const;

/** Where a cancel landed, or why the trial does not count. */
export type Landing =
  | { readonly counted: true; readonly when: CancelPlan['when'] }
  | { readonly counted: false; readonly why: string };

export function landingOf(u: CancelUnit): Landing {
  if (u.cancel === null) return { counted: false, why: "the step's request never left" };
  const step = u.steps.findLast((s) => s.role === ROLE[u.plan.step]);
  const ended = step?.attempts.at(-1)?.ended;
  if (ended !== 'aborted') {
    return { counted: false, why: `the step's last attempt ended ${ended ?? 'unrecorded'}` };
  }
  // By what had come, not by what was planned.
  return { counted: true, when: u.cancel.headersHadCome ? 'mid_stream' : 'before_headers' };
}

const counted = (units: readonly CancelUnit[]) =>
  units.flatMap((u) => {
    const l = landingOf(u);
    return l.counted && u.cancel !== null ? [{ u, cancel: u.cancel, when: l.when }] : [];
  });

const CELLS = (['interpret', 'judge', 'chat'] as const).flatMap((step) =>
  (['before_headers', 'mid_stream'] as const).map((when) => ({ step, when })),
);

export function cancelChecks(units: readonly CancelUnit[]): Check[] {
  const trials = counted(units);
  const searches = trials.filter((t) => t.u.plan.step !== 'chat');
  return [
    ...CELLS.map(({ step, when }) =>
      check(
        `no_model_call_after_a_cancel_${step}_${when}`,
        'trials whose cancel hit the step',
        trials
          .filter((t) => t.u.plan.step === step && t.when === when)
          .map(({ u, cancel }) => {
            const sent = u.calls.length - cancel.callsBefore;
            const recorded = u.steps.filter((s) => s.startedAt > cancel.at).length;
            return {
              where: u.key,
              broke:
                sent > 0
                  ? `${sent} requests left after the cancel`
                  : recorded > 0
                    ? `${recorded} model steps began after the cancel`
                    : null,
            };
          }),
      ),
    ),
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

export function cancelNotes(units: readonly CancelUnit[]): string[] {
  const trials = counted(units);
  const times = trials.map((t) => t.cancel.endedAfterMs).sort((a, b) => a - b);
  return [
    `  ${trials.length} of ${units.length} trials count`,
    ...units.flatMap((u) => {
      const l = landingOf(u);
      return l.counted ? [] : [`    missed: ${u.key}: ${l.why}`];
    }),
    ...(times.length === 0
      ? []
      : [`  from the cancel to the run's end: ${times[0]} to ${times.at(-1)} ms`]),
  ];
}
