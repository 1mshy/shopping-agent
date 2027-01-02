// The search-run service (S§5.6, P2-6a2): saves a person's search first (S§2.9), runs at most
// `maxSearches` at once (a further one waits `queued`, at most MAX_QUEUED_PER_PROFILE of a profile;
// one more is refused `busy` and not saved), cancels, ends every run exactly once, and
// at boot ends the runs a dead process left open. The pipeline (pipeline.ts) does the work; this
// module owns the run's lifecycle, its deadline and its progress log.
//
// The end of a run. The run is *decided* when the service first tries to write its end: a cancel
// before that moment ends it `cancelled` (unless it failed) and records when it was asked (at once
// where a person asked and the database takes it without a wait, else with the end: P2-W4d); a
// cancel at or after it is a cancel after the end, answered with the decided status and recorded
// nowhere. The end is tried at once, then on any error through END_RETRIES_MS (the run keeps its slot meanwhile), then
// the run is *held*: its slot is given back and its end is tried once a minute for as long as the
// process lives. At most MAX_HELD_ENDS runs are held; beyond that the oldest is given up (logged),
// and boot recovery ends it `failed`. `get` and `cancel` answer a held run's decided status. `stop`
// makes one last attempt for each held run and logs those it could not end, which boot recovery
// ends `failed`.
//
// P2-6b serves `start`, `cancel`, `get` and the progress log over HTTP (routes.ts, stream/): a
// stream reads the table and learns of new rows through `subscribe`, which each run's EventLog
// calls after a write commits. `start` may take a ready intent (a refined search): no interpret
// step. For P2-6c: the optional `models` of the deps (types.ts `ModelSteps`).
//
// Time (P2-S13a). Each search has a clock of its own, made when it is started: the machine's, never
// set back (`neverBack`). Its start, its events, its deadline, its cancel and its end are read from
// it, so an end is never before its start, which the table refuses. What outlives the search (a
// price's time, a verdict's) keeps the machine's clock.
import { neverBack, RunStoreBusyError } from '@agentic-dasher/agent';
import { searchInputPath } from '@agentic-dasher/core';
import { DEFAULT_PROFILE_ID } from '@agentic-dasher/db';
import { SearchIntent, type SearchOrigin } from '@agentic-dasher/shared';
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
import {
  finishRun,
  iso,
  readRun,
  recoverRuns,
  saveRun,
  storeCancel,
  updateOpenRun,
} from './store.ts';
import {
  type CancelOptions,
  MAX_SEARCHES_AT_ONCE,
  NOT_BUILT,
  READS_PER_SEARCH_AT_ONCE,
  SEARCH_DEADLINE_MS,
  type SearchModelSteps,
  type SearchRunView,
  type SearchService,
  type SearchServiceDeps,
  type StartResult,
  type StreamSignal,
} from './types.ts';

/** How an end that could not be written is retried first (any error), in milliseconds. */
const END_RETRIES_MS = [100, 250, 500, 1_000, 2_000, 2_000, 4_000, 8_000, 8_000, 15_000, 15_000];
/** Then, held, once a minute for as long as the process lives. */
const HELD_RETRY_MS = 60_000;
/** Runs whose end is held at once; beyond this the oldest is given up to boot recovery. */
export const MAX_HELD_ENDS = 50;
/** Searches of one profile waiting `queued` at once; a further start is refused `busy`, unsaved. */
export const MAX_QUEUED_PER_PROFILE = 8;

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
  /** The search's own clock: the machine's, never set back while the search is live. */
  readonly now: () => number;
  readonly createdAt: string;
  readonly input: Extract<ReturnType<typeof searchInputPath>, { ok: true }>;
  readonly market: Market;
  /** A ready intent (a refined search), or null. */
  readonly intent: SearchIntent | null;
  readonly origin: SearchOrigin;
  readonly events: EventLog;
  deadline: Deadline | null;
  /** P2-6c: fires on a cancel only (not at the deadline), for the run's model steps. */
  readonly modelCancel: AbortController;
  cancelAt: string | null;
  /** The end, once it is decided (written, or waiting to be). */
  ending: Ending | null;
  /** Wakes an end that waits between tries (`stop`, or giving it up). */
  wake: (() => void) | null;
  /** Resolves when the run's end is written, held, or given up: it no longer runs. */
  readonly landed: Promise<void>;
  readonly land: () => void;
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
  /** Runs whose decided end waits on the database, oldest first. */
  const held = new Map<number, Live>();
  let running = 0;
  let stopping = false;
  /** The streams' listeners, by run (P2-6b). */
  const listeners = new Map<number, Set<(signal: StreamSignal) => void>>();
  const notify = (id: number, signal: StreamSignal) => {
    for (const listener of [...(listeners.get(id) ?? [])]) {
      try {
        listener(signal);
      } catch {
        // A listener only wakes its stream; nothing it does may stop a write.
      }
    }
  };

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

  /** One attempt at writing the decided end; false when the database refused it. */
  function tryEnd(run: Live, first: boolean): boolean {
    const ending = run.ending as Ending;
    try {
      finishRun(db, run.events, { id: run.id, ...ending, cancelRequestedAt: run.cancelAt });
      return true;
    } catch (error) {
      if (first) {
        log({
          level: 'warn',
          event: 'search_end_retry',
          searchRunId: run.id,
          error: errorName(error),
        });
      }
      return false;
    }
  }

  /** The run no longer exists for this service: its end was written or given up. */
  function forget(run: Live): void {
    held.delete(run.id);
    live.delete(run.id);
    run.land();
    run.resolve();
    notify(run.id, 'written');
  }

  /** Gives a held end up to boot recovery. */
  function giveUp(run: Live, event: string): void {
    if (!held.has(run.id)) return;
    log({ level: 'error', event, searchRunId: run.id });
    run.events.close();
    forget(run);
    run.wake?.();
  }

  /** Holds a decided end that the first schedule could not write: once a minute from now on. */
  function hold(run: Live): void {
    held.set(run.id, run);
    while (held.size > MAX_HELD_ENDS) {
      const oldest = held.values().next().value as Live;
      giveUp(oldest, 'search_end_given_up');
    }
    void (async () => {
      while (held.has(run.id)) {
        await pause(run, HELD_RETRY_MS);
        if (!held.has(run.id)) return;
        if (tryEnd(run, false)) forget(run);
      }
    })();
  }

  /**
   * Decides the run's end (a cancel asked for before this moment makes it `cancelled`) and tries
   * to write it through the first schedule. True when written; false when it is to be held.
   */
  async function end(run: Live, outcome: RunOutcome): Promise<boolean> {
    run.ending = {
      ...outcome,
      status:
        outcome.status === 'completed' && run.cancelAt !== null ? 'cancelled' : outcome.status,
      at: iso(run.now()),
    };
    if (tryEnd(run, true)) return true;
    for (const delay of END_RETRIES_MS) {
      // Stopping: no further wait here; `stop` makes the last attempt.
      if (stopping) return false;
      await pause(run, delay);
      if (tryEnd(run, false)) return true;
    }
    return false;
  }

  /** After the end was tried: written, or held; the slot (if it had one) goes back either way. */
  function landed(run: Live, written: boolean, slot: boolean): void {
    if (written) forget(run);
    else if (run.ending === null) {
      // No outcome to write (the pipeline itself threw): left to boot recovery.
      log({ level: 'error', event: 'search_not_ended', searchRunIds: [run.id] });
      run.events.close();
      forget(run);
    } else {
      hold(run);
      run.land();
    }
    if (slot) {
      running -= 1;
      next();
    }
  }

  /** Runs a search whose slot `running` already counts. */
  async function launch(run: Live): Promise<void> {
    if (run.cancelAt !== null) {
      // Cancelled in the tick it was started: it ends at once, having asked nothing.
      landed(run, await end(run, notStarted()), true);
      return;
    }
    const deadline = createDeadline(run.now, timers, deadlineMs);
    run.deadline = deadline;
    const models = modelsOf(run, deadline);
    let written = false;
    try {
      let outcome: RunOutcome | null = null;
      try {
        outcome = await runPipeline(pipeline, {
          id: run.id,
          now: run.now,
          market: run.market,
          input: run.input,
          intent: run.intent,
          deadline,
          fetcher: guardFetcher(deps.fetcher, deadline),
          events: run.events,
          ...(models === null ? {} : { models }),
        });
      } finally {
        // P2-6c: the model run ends before the search's end is written (it waits for a call
        // still in flight, which the cancel or the deadline cuts short).
        await endModels(run, models, outcome === null ? 'failed' : (outcome as RunOutcome).status);
      }
      written = await end(run, outcome);
    } finally {
      deadline.dispose();
      landed(run, written, true);
    }
  }

  /** P2-6c: this run's model steps, or null for the service's `models`. Never throws. */
  function modelsOf(run: Live, deadline: Deadline): SearchModelSteps | null {
    if (deps.modelsFor === undefined) return null;
    try {
      return deps.modelsFor({
        searchRunId: run.id,
        profileId: run.profileId,
        cancelled: run.modelCancel.signal,
        deadline: deadline.at,
        now: run.now,
      });
    } catch (error) {
      log({
        level: 'warn',
        event: 'models_unavailable',
        searchRunId: run.id,
        error: errorName(error),
      });
      // P2-F7: which roles have an endpoint is not known now, so both steps that have one by
      // default are due; the summary is off unless it is asked for.
      return { interpret: NOT_BUILT, judge: NOT_BUILT, ...pipeline.models };
    }
  }

  async function endModels(
    run: Live,
    models: SearchModelSteps | null,
    status: RunOutcome['status'],
  ): Promise<void> {
    try {
      await models?.end?.(status);
    } catch (error) {
      log({
        level: 'warn',
        event: 'models_end_failed',
        searchRunId: run.id,
        error: errorName(error),
      });
    }
  }

  function next(): void {
    while (!stopping && running < maxSearches && waiting.length > 0) {
      const run = waiting.shift() as Live;
      running += 1;
      updateOpenRun(db, run.id, { status: 'running' });
      void launch(run);
    }
  }

  function cancel(
    searchRunId: number,
    options: CancelOptions = {},
  ): ReturnType<SearchService['cancel']> {
    const run = live.get(searchRunId);
    if (run === undefined) return { ok: false, status: readRun(db, searchRunId)?.status ?? null };
    // Decided: a cancel after the end, answered with how it ended, recorded nowhere.
    if (run.ending !== null) return { ok: false, status: run.ending.status };
    run.cancelAt ??= iso(run.now());
    const queued = waiting.indexOf(run);
    if (queued >= 0) {
      // Never started: it ends at once, having asked nothing.
      waiting.splice(queued, 1);
      void end(run, notStarted()).then((written) => landed(run, written, false));
      return { ok: true, status: 'cancelled' };
    }
    // Not launched yet (the same tick as `start`): `launch` sees `cancelAt` and asks nothing.
    if (run.deadline === null) return { ok: true, status: 'cancelled' };
    run.modelCancel.abort();
    run.deadline.cancel();
    // Before the end, and after the work is stopped, only where the caller says that a person asked
    // for it: the cancel route. Every other cancel comes with the end: a shutdown's (and any that
    // comes during it) and the chat's, which also stops its search when its time runs out or the
    // server stops. The cost: a person stops a chat's answer, the process dies before that search
    // has ended, and nothing stored says so. The two above need no such write: their end is in this
    // same turn.
    if (options.askedByPerson === true && !stopping) storeCancel(db, run.id, run.cancelAt);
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
      origin: run.origin,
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
      const ready = request.intent === undefined ? null : SearchIntent.safeParse(request.intent);
      if (
        !input.ok ||
        (input.path === 'interpret' && nameOf(input.name) === null) ||
        ready?.success === false
      ) {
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
      const intent = ready?.data ?? null;
      if (
        intent !== null &&
        (intent.currency !== market.currency || intent.location.country !== market.country)
      ) {
        return {
          ok: false,
          code: 'market_changed',
          message: 'Your country or currency changed since that search; search again.',
        };
      }
      const profileId = request.profileId ?? DEFAULT_PROFILE_ID;
      const status = running + waiting.length < maxSearches ? 'running' : 'queued';
      if (
        status === 'queued' &&
        waiting.filter((r) => r.profileId === profileId).length >= MAX_QUEUED_PER_PROFILE
      ) {
        return {
          ok: false,
          code: 'busy',
          message: 'Too many searches are waiting; try again when one ends.',
        };
      }
      const ownNow = neverBack(now, deps.monotonic);
      const createdAt = iso(ownNow());
      const { origin } = request;
      let id: number;
      try {
        id = saveRun(db, {
          profileId,
          input: request.input,
          market,
          status,
          deadlineMs,
          at: createdAt,
          origin,
          ...(request.refines === undefined ? {} : { refines: request.refines }),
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
      let land = () => {};
      const landedPromise = new Promise<void>((r) => {
        land = r;
      });
      const events = createEventLog({
        db,
        searchRunId: id,
        profileId,
        now: ownNow,
        timers,
        log,
        onWritten: () => notify(id, 'written'),
      });
      const run: Live = {
        id,
        profileId,
        typed: request.input,
        now: ownNow,
        createdAt,
        input,
        market,
        intent,
        origin,
        events,
        deadline: null,
        modelCancel: new AbortController(),
        cancelAt: null,
        ending: null,
        wake: null,
        landed: landedPromise,
        land,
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

    subscribe(searchRunId, listener) {
      const set = listeners.get(searchRunId) ?? new Set();
      listeners.set(searchRunId, set);
      set.add(listener);
      return {
        live: () => live.has(searchRunId),
        unsubscribe() {
          set.delete(listener);
          if (set.size === 0 && listeners.get(searchRunId) === set) listeners.delete(searchRunId);
        },
      };
    },

    recover() {
      const failed = (error: unknown, of: { readonly searchRunId?: number } = {}) =>
        log({ level: 'error', event: 'search_recover_failed', ...of, error: errorName(error) });
      try {
        return recoverRuns(db, iso(now()), new Set(live.keys()), (searchRunId, error) =>
          failed(error, { searchRunId }),
        );
      } catch (error) {
        failed(error);
        return 0;
      }
    },

    async stop() {
      stopping = true;
      try {
        // Every run that still runs is cancelled; an end in its first schedule is tried at once.
        for (;;) {
          const active = [...live.values()].filter((run) => !held.has(run.id));
          if (active.length === 0) break;
          for (const run of active) {
            cancel(run.id);
            run.wake?.();
          }
          await Promise.all(active.map((run) => run.landed));
        }
        // One last attempt for each held end; the ones it could not write go to boot recovery.
        const notEnded: number[] = [];
        for (const run of [...held.values()]) {
          if (tryEnd(run, false)) forget(run);
          else notEnded.push(run.id);
        }
        if (notEnded.length > 0) {
          log({ level: 'error', event: 'search_not_ended', searchRunIds: notEnded });
          for (const id of notEnded) {
            const run = held.get(id);
            if (run === undefined) continue;
            run.events.close();
            forget(run);
            run.wake?.();
          }
        }
        // Every run has ended or been left to boot recovery: the streams close (P2-6b).
        for (const id of [...listeners.keys()]) notify(id, 'stop');
      } finally {
        stopping = false;
      }
    },
  };
}
