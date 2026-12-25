// Gate 3, "cancelling a run during a model step returns partial evidence and makes no further model
// call", as functions of the records alone. The orchestrator's rule (2026-12-22, after two reviews):
//
// - A request or a model step that starts after a cancel was sent fails the drill, whether or not
//   the trial counts.
// - A trial counts when the cancel hit the step: the step's last attempt ended `aborted`, every
//   request of the step that was on the wire as the cancel was sent was cut by this side, and both
//   the cuts and the run's end came within ACTED_WITHIN_MS of the cancel.
// - It is missed only when the step had already ended as the cancel was sent.
// - A cancel that was answered and not acted on fails the drill; it is no miss. So does one after
//   which the run went on past the bound, whatever ended it then: a deadline ends a run too.
// - A cell of the plan with fewer counted trials than its least is not measured.
//
// One kind of trial the rule does not name: the attempt failed by itself (a 529, say) and the cancel
// stopped what would have followed. It counts for nothing, and only where the product's own record
// says that the cancel took hold; else it fails as one that was not acted on. An `aborted` attempt
// whose request had broken off before the cancel was sent is of that kind too, and so is one whose
// request the other side ended, or may have, within the bound: nothing shows what the cancel would
// have cut. A request of the step that is still on the wire past the bound fails any of them.
//
// How long a cut took is read from a clock that is never set back (tap.ts `clockUs`), and the steps'
// times and the cancel's from one that is not set back within a trial (clock.ts). An older record
// has the time of day only, or no time, and holds neither what was in flight nor who cut it: it is
// judged by its step's last request and without what it does not hold, as it was when it was made.
import { SENTENCES } from '../../../apps/server/src/chat/sentences.ts';
import { type Check, check } from './checks.ts';
import type { CancelPlan, CancelUnit } from './live.ts';
import type { WireCall } from './tap.ts';
import { WRITTEN_NOTE, writtenLine } from './written.ts';

const ROLE = { interpret: 'planner', judge: 'judge', chat: 'chat' } as const;
/**
 * The longest a run may go on after its cancel. The harness gives up on an adapter that does not
 * stop after 1,000 ms (packages/agent ADAPTER_GRACE_MS), so the bound is half of that. A sound run
 * took 3 to 24 ms live (2026-12-22, 2026-12-23); on a loaded machine one took 123 ms and, at a load of
 * 15.8, one 417 ms (2026-12-25), so the live drill wants a quiet machine.
 */
export const ACTED_WITHIN_MS = 500;

export type Fate =
  | { readonly fate: 'counted'; readonly when: CancelPlan['when'] }
  | { readonly fate: 'missed' | 'not_sent' | 'failed_by_itself' | 'ignored'; readonly why: string };

export function fateOf(u: CancelUnit): Fate {
  const { cancel, plan } = u;
  if (cancel === null) {
    return { fate: 'not_sent', why: "the step's request never left, so nothing was cancelled" };
  }
  const ignored = (why: string): Fate => ({ fate: 'ignored', why });
  // The step that was running: one that began later is a call after the cancel (`afterCancel`).
  const step = u.steps.findLast((s) => s.role === ROLE[plan.step] && s.startedAt <= cancel.at);
  const last = step?.attempts.at(-1);
  if (step === undefined || last === undefined) {
    return ignored('the record does not hold the step that was cancelled');
  }
  const answer = `the cancel was answered ${JSON.stringify(cancel.answered)}`;
  if (accepted(cancel) && cancel.endedAfterMs > ACTED_WITHIN_MS) {
    return ignored(
      `${answer} and the run went on for ${cancel.endedAfterMs} ms, more than ${ACTED_WITHIN_MS}; the step ended ${last.ended}`,
    );
  }
  const { met, inFlight } = requestsOf(u, cancel);
  const nth = (i: number) =>
    met.length === 1 ? 'its request' : `request ${i + 1} of the ${met.length} in flight`;
  // Or its whole reply was here as the cancel was sent, whatever the record's clock says.
  const over = step.endedAt < cancel.at || cancel.stepReply === 'whole';
  if (accepted(cancel) && inFlight && (over || last.ended !== 'aborted')) {
    const on = met.findIndex((c) => wentOn(c, cancel));
    if (on >= 0) {
      return ignored(`${answer}, and ${nth(on)} was still on the wire ${ACTED_WITHIN_MS} ms later`);
    }
  }
  if (over) return { fate: 'missed', why: 'the step had ended before the cancel was sent' };
  if (!accepted(cancel)) return ignored(`${answer} while the step was running`);
  // A search's own deadline writes "cut" as a cancel does; only a cancel ends it `cancelled`.
  const tookHold =
    u.search === null
      ? u.runStatus === 'cancelled'
      : u.search.status === 'cancelled' &&
        u.search.modelSteps.some((m) => m.step === plan.step && m.ended === 'cut');
  if (last.ended === 'aborted') {
    // A request that went on fails the trial, whatever became of another.
    for (const [i, request] of met.entries()) {
      if (request.ended !== 'cut') {
        return ignored(
          `the record says aborted, and on the wire ${nth(i)} was ${request.ended}, not cut`,
        );
      }
      const ms = cutAfterMs(request, cancel);
      if (ms === null || (ms >= 0 && ms <= ACTED_WITHIN_MS) || (ms < 0 && tookHold)) continue;
      const side = ms < 0 ? 'before' : 'after';
      const when = Number.isNaN(ms)
        ? 'cut at no recorded time'
        : `cut ${Math.abs(ms)} ms ${side} the cancel`;
      return ignored(
        `the record says aborted, and ${nth(i)} was ${when}, not within ${ACTED_WITHIN_MS}`,
      );
    }
    if (met.length === 0) {
      return ignored('the record says aborted, and on the wire its request was undefined, not cut');
    }
    for (const [i, request] of met.entries()) {
      const ms = cutAfterMs(request, cancel);
      const why =
        ms !== null && ms < 0
          ? 'its request had broken off before the cancel was sent'
          : notOurs(request, cancel, nth(i), ms);
      if (why === null) continue;
      return tookHold ? { fate: 'failed_by_itself', why } : ignored(`${answer}, and ${why}`);
    }
    // By what had come, not by what was planned.
    return { fate: 'counted', when: cancel.headersHadCome ? 'mid_stream' : 'before_headers' };
  }
  if (!last.replied && tookHold) {
    return { fate: 'failed_by_itself', why: `the attempt had failed by itself (${last.ended})` };
  }
  return ignored(`${answer} and not acted on: the step went on and ended ${last.ended}`);
}

type Cancel = NonNullable<CancelUnit['cancel']>;

/**
 * The requests of the step that the cancel met: every one on the wire as it was sent. With none, or in
 * an older record, which does not say, the step's last one to leave before it.
 */
function requestsOf(u: CancelUnit, cancel: Cancel) {
  const before = u.calls.slice(0, cancel.callsBefore).filter((c) => c.asks === u.plan.step);
  const at = cancel.clockUs;
  // One with no time of its end has not been seen to end.
  const open = before.filter((c) => at !== undefined && (c.endedUs ?? at) >= at);
  return { met: open.length > 0 ? open : before.slice(-1), inFlight: open.length > 0 };
}

/**
 * From the cancel to the cut of a request, in whole ms and never nearer to the cancel than it was.
 * Null in a record made before the time of a cut was kept; NaN for a cut that has none where it is
 * kept, which no bound holds.
 */
function cutAfterMs(request: WireCall, cancel: Cancel): number | null {
  if (cancel.clockUs === undefined) {
    const { cutAt } = request;
    return cutAt === undefined ? null : Date.parse(cutAt ?? '') - Date.parse(cancel.at);
  }
  const ms = ((request.endedUs ?? Number.NaN) - cancel.clockUs) / 1_000;
  return ms < 0 ? Math.floor(ms) : Math.ceil(ms);
}

/** Of a counted trial: to the last cut of the requests the cancel met. */
function lastCutMs(u: CancelUnit, cancel: Cancel): number | null {
  const all = requestsOf(u, cancel).met.map((c) => cutAfterMs(c, cancel));
  return all.reduce((a, b) => (a === null || b === null ? null : Math.max(a, b)), all[0] ?? null);
}

/** Whether a request in flight at the cancel was so past the bound, however it ended then. */
const wentOn = (request: WireCall, cancel: Cancel): boolean =>
  !((cutAfterMs(request, cancel) ?? Number.NaN) <= ACTED_WITHIN_MS);

/** Why a cut is not known to be this side's; null when it is, and in a record that never said. */
function notOurs(request: WireCall, cancel: Cancel, it: string, ms: number | null): string | null {
  if (cancel.clockUs === undefined || request.cutBy === 'this_side') return null;
  return request.cutBy === 'other_side'
    ? `${it} ended ${ms} ms after the cancel because the connection broke or the server ended it, not by this side`
    : `${it} was cut ${ms} ms after the cancel, and the record cannot tell whether by this side or by the other`;
}

/** Whether the service said that it stops the run; it says no of one that had ended. */
const accepted = (cancel: Cancel): boolean =>
  (cancel.answered as { ok?: unknown } | null)?.ok === true;

/** The shops a search asked whose price it does not show. */
function lostRows(u: CancelUnit): string | null {
  const priced = new Set(u.search?.rows.filter((r) => r.priceMinor !== null).map((r) => r.host));
  const lost = u.shopsRead.filter((host) => !priced.has(host));
  return lost.length > 0 ? `read and not shown: ${lost.join(', ')}` : null;
}

/** What is wrong with the result of a trial that is not counted, by how its cancel was answered. */
function wrongResult(u: CancelUnit): string | null {
  if (u.cancel === null) return null;
  const ok = accepted(u.cancel);
  if (u.search === null) {
    const stopped = u.reply?.startsWith(SENTENCES.cancelled) === true;
    if (ok) return stopped ? null : 'the stored reply is not the one for a stopped answer';
    return u.reply === null || stopped ? 'its cancel was refused, and no answer is stored' : null;
  }
  const { status } = u.search;
  const expected = ok ? 'cancelled' : 'completed';
  if (status !== expected) return `the search ended ${status}, not ${expected}`;
  // Before the judge a shop may have been asked and not yet read.
  return u.plan.step === 'judge' ? lostRows(u) : null;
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
      const counted = countedOf(here.map(({ u }) => u));
      const untimed = counted.filter(({ u, cancel }) => lastCutMs(u, cancel) === null).length;
      return {
        name: `no_model_call_after_a_cancel_${step}_${when}`,
        of: `of ${planned} planned trials landed in the step, at least ${needs} needed`,
        n: counted.length,
        needs,
        ...(untimed === 0
          ? {}
          : {
              note: `when its request was cut was not recorded in ${untimed} of ${counted.length} counted`,
            }),
        violations: here.flatMap(({ u, is }) => {
          const after = afterCancel(u);
          // A counted trial's result has checks of its own, below.
          const quiet = is.fate === 'missed' || is.fate === 'failed_by_itself';
          const wrong = quiet ? wrongResult(u) : null;
          return [
            ...(after === null ? [] : [`${u.key}: ${after}`]),
            ...(is.fate === 'ignored' ? [`${u.key}: ${is.why}`] : []),
            ...(wrong === null ? [] : [`${u.key}: ${WORDS[is.fate]}, and ${wrong}`]),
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
        .map(({ u }) => ({
          where: u.key,
          broke: u.search?.rows.some((r) => r.priceMinor !== null)
            ? lostRows(u)
            : 'no row with a price',
        })),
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

const WORDS: Record<Fate['fate'], string> = {
  counted: 'counted',
  missed: 'missed',
  not_sent: 'not counted',
  failed_by_itself: 'not counted',
  ignored: 'NOT ACTED ON',
};

export function cancelNotes(units: readonly CancelUnit[], plans: readonly CancelPlan[]): string[] {
  const trials = countedOf(units);
  const times = trials.map((t) => t.cancel.endedAfterMs).sort((a, b) => a - b);
  const written = units.flatMap((u) =>
    u.written ? [`    ${u.key}: ${writtenLine(u.written)}`] : [],
  );
  const every = units.flatMap((u) => (u.cancel === null ? [] : [u.cancel.endedAfterMs]));
  // Below zero the run had ended before its cancel was sent: no time that a bound could hold.
  const after = every.filter((ms) => ms >= 0);
  const cuts = trials.flatMap(({ u, cancel }) => lastCutMs(u, cancel) ?? []).sort((a, b) => a - b);
  const untimed = trials.length - cuts.length;
  // An older record does not hold who cut a request.
  const older = units.some((u) => u.cancel !== null && u.cancel.clockUs === undefined);
  // The drills that keep `clockUs` are those that give the product a clock of their own (clock.ts).
  const steady = units.some((u) => u.cancel?.clockUs !== undefined);
  const toTheCut = "  from the cancel to the cut of the step's request:";
  return [
    `  ${trials.length} of ${plans.length} planned trials landed in the step`,
    ...judged(units).flatMap(({ u, is }) =>
      is.fate === 'counted' ? [] : [`    ${WORDS[is.fate]}: ${u.key}: ${is.why}`],
    ),
    ...(times.length === 0
      ? []
      : [`  from the cancel to the run's end: ${times[0]} to ${times.at(-1)} ms where it counted`]),
    ...(every.length === 0
      ? []
      : [
          after.length === 0
            ? `    no time to hold to the bound of ${ACTED_WITHIN_MS} ms: every cancel came after the end of its run`
            : `    ${Math.max(...after)} ms at most over every trial; the bound is ${ACTED_WITHIN_MS} ms`,
        ]),
    ...(cuts.length === 0
      ? []
      : [
          `${toTheCut} ${cuts[0]} to ${cuts.at(-1)} ms where it counted; the bound is ${ACTED_WITHIN_MS} ms`,
        ]),
    ...(untimed === 0
      ? []
      : [
          `${toTheCut} not recorded in ${untimed} of ${trials.length} counted trials, so nothing here says that it came within ${ACTED_WITHIN_MS} ms`,
        ]),
    `  "cut" on the wire says that this side read the reply no further${older ? ', or that the connection broke' : ''}: not that the provider heard of it, stopped generating or stopped billing`,
    ...(steady
      ? [
          "  the drill gave the product a clock that is not set back within a trial: nothing here shows what the product does when the machine's clock is set back",
        ]
      : []),
    ...(written.length === 0
      ? []
      : [
          '  chat trials, and what is stored of the reply; one whose last call had no reply is left out',
          ...written,
          `    ${WRITTEN_NOTE}`,
        ]),
    `  records were read again ${units[0]?.settledMs ?? 0} ms after each run's end; nothing here shows that the provider stopped`,
  ];
}
