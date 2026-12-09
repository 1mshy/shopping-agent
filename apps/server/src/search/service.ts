// The search-run service (S§5.6, P2-6a2): saves a person's search first (S§2.9), runs at most
// `maxSearches` at once (a further one waits `queued`), cancels, ends every run exactly once, and
// at boot ends the runs a dead process left open. The pipeline (pipeline.ts) does the work; this
// module owns the run's lifecycle, its deadline and its progress log.
//
// For P2-6b: `start`, `cancel`, `get`, `events(id, afterSeq)` (the reconnect replay) and
// `settled`. For P2-6c: the optional `models` of the deps (types.ts `ModelSteps`).
import { RunStoreBusyError } from '@agentic-dasher/agent';
import { searchInputPath } from '@agentic-dasher/core';
import { DEFAULT_PROFILE_ID } from '@agentic-dasher/db';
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
import { finalCoverage, type PipelineDeps, type RunOutcome, runPipeline } from './pipeline.ts';
import { finishRun, iso, readRun, recoverRuns, saveRun, updateOpenRun } from './store.ts';
import {
  MAX_SEARCHES_AT_ONCE,
  READS_PER_SEARCH_AT_ONCE,
  SEARCH_DEADLINE_MS,
  type SearchService,
  type SearchServiceDeps,
  type StartResult,
} from './types.ts';

/** How long an end that met a locked database is retried before it is left to `recover`. */
const END_RETRIES_MS = [100, 250, 500, 1_000, 2_000, 2_000, 4_000, 8_000, 8_000, 15_000, 15_000];

interface Live {
  readonly id: number;
  readonly profileId: number;
  readonly input: Extract<ReturnType<typeof searchInputPath>, { ok: true }>;
  readonly market: Market;
  readonly events: EventLog;
  deadline: Deadline | null;
  cancelAt: string | null;
  readonly done: Promise<void>;
  readonly resolve: () => void;
}

function wait(timers: Timers, ms: number): Promise<void> {
  return new Promise((resolve) => timers.setTimeout(resolve, ms));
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

  /** Ends a run in the database, retrying a locked write; then lets the next one start. */
  async function end(run: Live, outcome: RunOutcome): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        finishRun(db, run.events, {
          id: run.id,
          ...outcome,
          cancelRequestedAt: run.cancelAt,
          at: iso(now()),
        });
        return;
      } catch (error) {
        const delay = END_RETRIES_MS[attempt];
        if (!(error instanceof RunStoreBusyError) || delay === undefined) {
          // Left open in the database: `recover` ends it at the next start.
          log({
            level: 'error',
            event: 'search_not_ended',
            searchRunId: run.id,
            error: String(error),
          });
          run.events.close();
          return;
        }
        await wait(timers, delay);
      }
    }
  }

  /** Runs a search whose slot `running` already counts. */
  async function launch(run: Live): Promise<void> {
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
      running -= 1;
      live.delete(run.id);
      run.resolve();
      next();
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

  return {
    start(request): StartResult {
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
      let id: number;
      try {
        id = saveRun(db, {
          profileId,
          input: request.input,
          market,
          status,
          deadlineMs,
          at: iso(now()),
        });
      } catch (error) {
        if (!(error instanceof RunStoreBusyError)) throw error;
        return { ok: false, code: 'busy', message: 'The database is busy; try again.' };
      }
      let resolve = () => {};
      const done = new Promise<void>((r) => {
        resolve = r;
      });
      const events = createEventLog({ db, searchRunId: id, profileId, now, timers, log });
      const run: Live = {
        id,
        profileId,
        input,
        market,
        events,
        deadline: null,
        cancelAt: null,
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

    cancel(searchRunId) {
      const run = live.get(searchRunId);
      if (run === undefined) return { ok: false, status: readRun(db, searchRunId)?.status ?? null };
      run.cancelAt ??= iso(now());
      const queued = waiting.indexOf(run);
      if (queued >= 0) {
        // Never started: it ends at once, having asked nothing.
        waiting.splice(queued, 1);
        void end(run, {
          status: 'cancelled',
          intent: null,
          coverage: finalCoverage({ sources: [] }, pipeline.catalog !== null),
          result: { kind: 'not_started' },
        }).finally(() => {
          live.delete(run.id);
          run.resolve();
        });
        return { ok: true, status: 'cancelled' };
      }
      run.deadline?.cancel();
      return { ok: true, status: 'running' };
    },

    get: (searchRunId) => readRun(db, searchRunId),
    events: (searchRunId, afterSeq = 0) => readEvents(db, searchRunId, afterSeq),
    settled: (searchRunId) => live.get(searchRunId)?.done ?? Promise.resolve(),

    recover() {
      try {
        return recoverRuns(db, iso(now()), new Set(live.keys()));
      } catch (error) {
        log({ level: 'error', event: 'search_recover_failed', error: String(error) });
        return 0;
      }
    },

    async stop() {
      const all = [...live.values()];
      for (const run of all) this.cancel(run.id);
      await Promise.all(all.map((run) => run.done));
    },
  };
}
