// The searches of one invocation, one after the other, each recorded with what the stores answered
// (pages.ts). Apart from run.ts, which reads the arguments and the environment, so that a test can
// run it over scripted shops.
//
// The answers are what a person checks a price by, so losing them is never silent. Whether they can
// be written is tried before anything is contacted. If a search's answers are lost all the same, a
// held-out run records that search and stops: its products are spent once, and it can be resumed when
// the cause is mended. A dev run goes on, since it can be made again and its other figures need no
// answers; it says so, and the report counts what is missing.
import { appendEntry } from './files.ts';
import { costOf } from './graders.ts';
import type { Live } from './live.ts';
import { type Planned, type SpendGuard, UsageError } from './options.ts';
import { tryPages, writePages } from './pages.ts';

export interface RunSteps {
  /** The run's folder, which exists. */
  readonly dir: string;
  readonly todo: readonly Planned[];
  readonly heldOut: boolean;
  /** The model key, which no file may hold. */
  readonly key: string | null;
  readonly guard: SpendGuard;
  /** What one search and one endpoint probe are booked at when their cost is not known. */
  readonly worstNanos: number;
  readonly probeReserveNanos: number;
  readonly maxSearches: number;
  readonly paceMs: number;
  readonly engineWait: boolean;
  readonly open: () => Promise<Live>;
  /** Once nothing can refuse the start any more, and before the first search. */
  readonly begin: () => void;
  /** Before each search of a held-out run. */
  readonly markHeldOut: () => void;
  readonly stopped: () => boolean;
  readonly sleep: (ms: number) => Promise<unknown>;
  readonly say: (line: string) => void;
}
export interface RunDone {
  /** Searches of this invocation that were recorded without their answers. */
  readonly evidenceLost: number;
  readonly stoppedForEvidence: boolean;
}

export const usd = (nanos: number) => `USD ${(nanos / 1e9).toFixed(6)}`;
const nameOf = (error: unknown) => {
  const { name, code } = error as { name?: string; code?: string };
  return [name, code].filter((x) => x !== undefined).join(' ');
};

export async function runSearches(steps: RunSteps): Promise<RunDone> {
  const { dir, key, guard, heldOut, worstNanos, say } = steps;
  try {
    tryPages(dir);
  } catch (error) {
    throw new UsageError(
      `what the stores answer cannot be kept in ${dir}/pages (${nameOf(error)}): nothing was searched`,
    );
  }
  const live = await steps.open();
  let started = 0;
  let evidenceLost = 0;
  let stoppedForEvidence = false;
  try {
    steps.begin();
    for (const cost of live.probeCosts) guard.book(cost, steps.probeReserveNanos);
    for (const p of steps.todo) {
      if (steps.stopped()) break;
      if (started >= steps.maxSearches) {
        say(`stopped: --max-searches ${steps.maxSearches} reached`);
        break;
      }
      if (!guard.fits(worstNanos)) {
        say(`stopped: ${usd(guard.spentNanos)} spent; one more search could pass the cap`);
        break;
      }
      if (started > 0) await steps.sleep(steps.paceMs);
      const wait = steps.engineWait ? live.engineWaitMs() : 0;
      if (wait > 0) {
        say(`waiting ${Math.ceil(wait / 1000)} s for the search engines' buckets`);
        for (const until = Date.now() + wait; !steps.stopped() && Date.now() < until; ) {
          await steps.sleep(1_000);
        }
        if (steps.stopped()) break;
      }
      if (heldOut) steps.markHeldOut();
      started += 1;
      const { entry, pages } = await live.search(p);
      let lost = entry.kind === 'search' && pages === null ? 'they could not be read again' : null;
      try {
        if (pages !== null) writePages(dir, pages, key);
      } catch (error) {
        lost = nameOf(error);
      }
      // Recorded all the same: the search is worth more than its pages.
      appendEntry(dir, entry, key);
      if (entry.kind === 'unrecordable') {
        guard.book(null, worstNanos);
        say(`${p.key}: could not be recorded (${entry.error})`);
      } else {
        const cost = costOf(entry);
        if (cost !== 'no_run') guard.book(cost === 'unknown' ? null : cost, worstNanos);
        say(
          `${p.key}: ${entry.status} in ${Math.round(entry.wallMs)} ms, ${typeof cost === 'number' ? usd(cost) : cost}, ${entry.requests.store} store requests`,
        );
      }
      if (lost === null) continue;
      evidenceLost += 1;
      say(`${p.key}: its pages were not kept: ${lost}`);
      if (heldOut) {
        stoppedForEvidence = true;
        say(
          'stopped: a held-out search was recorded without what the stores answered. See why, then resume with the same --run id',
        );
        break;
      }
    }
    if (evidenceLost > 0 && !heldOut) {
      say(
        `${evidenceLost} of the ${started} searches of this invocation were recorded without what the stores answered: their prices can only be checked by the page of today`,
      );
    }
    say(
      `model spend of this invocation: ${usd(guard.spentNanos)}, of it ${live.probeCosts.map((c) => (c === null ? 'unknown' : usd(c))).join(' and ') || 'nothing'} for the endpoint probes (an unknown cost is booked at its worst case)`,
    );
    return { evidenceLost, stoppedForEvidence };
  } finally {
    live.close();
  }
}
