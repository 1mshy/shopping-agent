// The search-run service (S§5.6, P2-6a2): saves a person's search first (S§2.9), runs at most
// `maxSearches` at once (a further one waits `queued`), cancels, ends every run exactly once, and
// at boot ends the runs a dead process left open. The pipeline (pipeline.ts) does the work; this
// module owns the run's lifecycle, its deadline and its progress log.
//
// The end of a run: its status is fixed when its end is first tried (a cancel asked for at any
// moment before then makes it `cancelled`, unless it failed), and that end is written as tried
// first, retried on any error through END_RETRIES_MS, then once a minute for END_RETRY_FOR_MS,
// then left to boot recovery (`recover`). Meanwhile `cancel` and `get` say how the run ended.
//
// For P2-6b: `start`, `cancel`, `get`, `events(id, afterSeq)` (the reconnect replay) and
// `settled`. For P2-6c: the optional `models` of the deps (types.ts `ModelSteps`). The stream will
// need a way to say "not read before the cut": a `store_read` block whose read the deadline or a
// cancel cut stays `reading` in the log, since the shared schema's states (`reading`, `priced`,
// `no_price`, `walled`) have none for it; the coverage record says the store timed out.
import { RunStoreBusyError } from '@agentic-dasher/agent';
import { searchInputPath } from '@agentic-dasher/core';
import { DEFAULT_PROFILE_ID } from '@agentic-dasher/db';
import type { SearchIntent } from '@agentic-dasher/shared';
import {
  createSteeringMemory,
  type Market,
  magentoReader,
  readListing,
  shopifyReader,
  wooReader,
} from '@agentic-dasher/sources';
import { nodeTimers, type Timers } from '../scheduler/time.ts';
import { createDeadline, type Deadline, guardFetcher } from './deadline.ts';
import { createEventLog, type EventLog, readEvents } from './events.ts';
import { nameOf } from './intent.ts';
import { errorName } from './log.ts';
import { finalCoverage, type PipelineDeps, type RunOutcome, runPipeline } from './pipeline.ts';
import { finishRun, iso, readRun, recoverRuns, saveRun, updateOpenRun } from './store.ts';
import {
  MAX_SEARCHES_AT_ONCE,
  READS_PER_SEARCH_AT_ONCE,
  SEARCH_DEADLINE_MS,
  type SearchRunView,
  type SearchService,
  type SearchServiceDeps,
  type StartResult,
} from './types.ts';

/** How an end that could not be written is retried first (any error), in milliseconds. */
const END_RETRIES_MS = [100, 250, 500, 1_000, 2_000, 2_000, 4_000, 8_000, 8_000, 15_000, 15_000];
/** Then once a minute, for this long, before it is left to `recover` at the next start. */
const END_RETRY_EVERY_MS = 60_000;
const END_RETRY_FOR_MS = 30 * 60_000;
const END_SCHEDULE_MS = [
  ...END_RETRIES_MS,
  ...Array.from({ length: END_RETRY_FOR_MS / END_RETRY_EVERY_MS }, () => END_RETRY_EVERY_MS),
];

interface Ending {
  readonly status: RunOutcome['status'];
  readonly intent: SearchIntent | null;
  readonly coverage: RunOutcome['coverage'];
  readonly result: RunOutcome['result'];
  readonly at: string;
}

interface Live {
  readonly id: number;
  readonly profileId: number;
  readonly typed: string;
  readonly createdAt: string;
  readonly input: Extract<ReturnType<typeof searchInputPath>, { ok: true }>;
  readonly market: Market;
  readonly events: EventLog;
  deadline: Deadline | null;
  cancelAt: string | null;
  /** The end, once it is decided (written, or waiting to be). */
  ending: Ending | null;
  /** Wakes an end that waits between tries (`stop`). */
  wake: (() => void) | null;
  readonly done: Promise<void>;
  readonly resolve: () => void;
}

export function createSearchService(deps: SearchServiceDeps): SearchService {
  const { db, now } = deps;
  const timers = deps.timers ?? nodeTimers;
  const log = deps.log ?? ((record) => console.warn(`search: ${JSON.stringify(record)}`));
  const deadlineMs = deps.limits?.deadlineMs ?? SEARCH_DEADLINE_MS;
  const maxSearches = deps.limits?.maxSearches ?? MAX_SEARCHES_AT_ONCE;
  const pipeline: PipelineDeps = {
    db,
    now,
    timers,
    webSearch: deps.webSearch ?? null,
    catalog: deps.catalog ?? null,
    directory: deps.directory ?? null,
    readListing: deps.readListing ?? readListing,
    endpointReaders: deps.endpointReaders ?? [shopifyReader, wooReader, magentoReader],
    models: deps.models ?? {},
    readsPerSearch: deps.limits?.readsPerSearch ?? READS_PER_SEARCH_AT_ONCE,
    steering: createSteeringMemory(),
    log,
  };
  const live = new Map<number, Live>();
  const waiting: Live[] = [];
  let running = 0;
  let stopping = false;

  const notStarted = (): RunOutcome => ({
    status: 'cancelled',
    intent: null,
    coverage: finalCoverage({ sources: [] }, pipeline.catalog !== null),
    result: { kind: 'not_started' },
  });

  function pause(run: Live, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const handle = timers.setTimeout(() => {
        run.wake = null;
        resolve();
      }, ms);
      run.wake = () => {
        timers.clearTimeout(handle);
        run.wake = null;
        resolve();
      };
    });
  }

  /** Ends a run in the database, retrying on any error; then lets the next one start. */
  async function end(run: Live, outcome: RunOutcome): Promise<void> {
    // Decided now: a cancel asked for before this moment ends the run cancelled.
    const ending: Ending = {
      ...outcome,
      status:
        outcome.status === 'completed' && run.cancelAt !== null ? 'cancelled' : outcome.status,
      at: iso(now()),
    };
    run.ending = ending;
    for (let attempt = 0; ; attempt += 1) {
      try {
        finishRun(db, run.events, {
          id: run.id,
          ...ending,
          cancelRequestedAt: run.cancelAt,
        });
        return;
      } catch (error) {
        const delay = END_SCHEDULE_MS[attempt];
        const late = attempt >= END_RETRIES_MS.length;
        if (attempt === 0) {
          log({
            level: 'warn',
            event: 'search_end_retry',
            searchRunId: run.id,
            error: errorName(error),
          });
        }
        if (delay === undefined || (stopping && late)) {
          // Left open in the database: `recover` ends it at the next start.
          log({
            level: 'error',
            event: 'search_not_ended',
            searchRunId: run.id,
            error: errorName(error),
          });
          run.events.close();
          return;
        }
        await pause(run, delay);
      }
    }
  }

  function release(run: Live, slot: boolean): void {
    if (slot) running -= 1;
    live.delete(run.id);
    run.resolve();
    if (slot) next();
  }

  /** Runs a search whose slot `running` already counts. */
  async function launch(run: Live): Promise<void> {
    if (run.cancelAt !== null) {
      // Cancelled in the tick it was started: it ends at once, having asked nothing.
      try {
        await end(run, notStarted());
      } finally {
        release(run, true);
      }
      return;
    }
    const deadline = createDeadline(now, timers, deadlineMs);
    run.deadline = deadline;
    try {
      const outcome = await runPipeline(pipeline, {
        id: run.id,
        market: run.market,
        input: run.input,
        deadline,
        fetcher: guardFetcher(deps.fetcher, deadline),
        events: run.events,
      });
      await end(run, outcome);
    } finally {
      deadline.dispose();
      release(run, true);
    }
  }

  function next(): void {
    while (running < maxSearches && waiting.length > 0) {
      const run = waiting.shift() as Live;
      running += 1;
      updateOpenRun(db, run.id, { status: 'running' });
      void launch(run);
    }
  }

  function cancel(searchRunId: number): ReturnType<SearchService['cancel']> {
    const run = live.get(searchRunId);
    if (run === undefined) return { ok: false, status: readRun(db, searchRunId)?.status ?? null };
    // Its end is decided: say how it ended.
    if (run.ending !== null) return { ok: false, status: run.ending.status };
    run.cancelAt ??= iso(now());
    const queued = waiting.indexOf(run);
    if (queued >= 0) {
      // Never started: it ends at once, having asked nothing.
      waiting.splice(queued, 1);
      void end(run, notStarted()).finally(() => release(run, false));
      return { ok: true, status: 'cancelled' };
    }
    // Not launched yet (the same tick as `start`): `launch` sees `cancelAt` and asks nothing.
    if (run.deadline === null) return { ok: true, status: 'cancelled' };
    run.deadline.cancel();
    return { ok: true, status: 'running' };
  }

  function get(searchRunId: number): SearchRunView | null {
    const run = live.get(searchRunId);
    const e = run?.ending ?? null;
    if (run === undefined || e === null) return readRun(db, searchRunId);
    let saved: SearchRunView | null = null;
    try {
      saved = readRun(db, searchRunId);
    } catch {
      // The database cannot be read either: what the service knows is the answer.
    }
    const base: SearchRunView = saved ?? {
      id: run.id,
      status: 'running',
      input: run.typed,
      market: run.market,
      intent: null,
      coverage: null,
      result: null,
      createdAt: run.createdAt,
      endedAt: null,
      cancelRequestedAt: null,
    };
    return {
      ...base,
      status: e.status,
      intent: e.intent ?? base.intent,
      coverage: e.coverage,
      result: e.result,
      endedAt: base.endedAt ?? e.at,
      cancelRequestedAt: base.cancelRequestedAt ?? run.cancelAt,
    };
  }

  return {
    start(request): StartResult {
      if (stopping) {
        return { ok: false, code: 'busy', message: 'Searches are stopping; try again shortly.' };
      }
      const input = searchInputPath(request.input);
      if (!input.ok || (input.path === 'interpret' && nameOf(input.name) === null)) {
        return {
          ok: false,
          code: 'invalid_input',
          message: 'Enter one product name, link or barcode.',
        };
      }
      const market = deps.market();
      if (market === null) {
        return { ok: false, code: 'market_not_set', message: 'Set your country first.' };
      }
      const profileId = request.profileId ?? DEFAULT_PROFILE_ID;
      const status = running + waiting.length < maxSearches ? 'running' : 'queued';
      const createdAt = iso(now());
      let id: number;
      try {
        id = saveRun(db, {
          profileId,
          input: request.input,
          market,
          status,
          deadlineMs,
          at: createdAt,
        });
      } catch (error) {
        if (error instanceof RunStoreBusyError) {
          return { ok: false, code: 'busy', message: 'The database is busy; try again.' };
        }
        log({ level: 'error', event: 'search_not_saved', error: errorName(error) });
        return { ok: false, code: 'storage_failed', message: 'The search could not be saved.' };
      }
      let resolve = () => {};
      const done = new Promise<void>((r) => {
        resolve = r;
      });
      const events = createEventLog({ db, searchRunId: id, profileId, now, timers, log });
      const run: Live = {
        id,
        profileId,
        typed: request.input,
        createdAt,
        input,
        market,
        events,
        deadline: null,
        cancelAt: null,
        ending: null,
        wake: null,
        done,
        resolve,
      };
      live.set(id, run);
      // The slot is taken now; the work starts after `start` returns.
      if (status === 'running') {
        running += 1;
        queueMicrotask(() => void launch(run));
      } else waiting.push(run);
      return { ok: true, searchRunId: id, status };
    },

    cancel,
    get,
    events: (searchRunId, afterSeq = 0) => readEvents(db, searchRunId, afterSeq),
    settled: (searchRunId) => live.get(searchRunId)?.done ?? Promise.resolve(),

    recover() {
      try {
        return recoverRuns(db, iso(now()), new Set(live.keys()));
      } catch (error) {
        log({ level: 'error', event: 'search_recover_failed', error: errorName(error) });
        return 0;
      }
    },

    async stop() {
      stopping = true;
      try {
        while (live.size > 0) {
          const all = [...live.values()];
          for (const run of all) {
            cancel(run.id);
            run.wake?.();
          }
          await Promise.all(all.map((run) => run.done));
        }
      } finally {
        stopping = false;
      }
    },
  };
}
