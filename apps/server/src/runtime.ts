// The server's background runtime: the one fetcher of the process, the scheduler with its jobs
// (S§5.8), and the search-run service (S§5.6). Built once at start-up and stopped at shutdown.
// Nothing on the sweep, alert or delivery path calls a model (S§2 invariant 4): those are code only.
// The model health job, a job of its own, may send one probe call to an endpoint it has said is down.
// The search's model steps (P2-6c) are composed here, for the search-run service alone, when an
// `endpointFor` is given; without one the search runs rules only.
//
// The Shopify Global Catalog (S§5.3) is composed here and only here: the door is claimed on the
// fetcher createFetcher made, before the session-drop wrapper (a wrapper is not a fetcher the door
// knows), the source is made on that door, and the source with its ticket issuer goes to the
// search-run service alone. The sweep gets no web search and the jobs get the fetcher alone.
import { join } from 'node:path';
import { PENDING_RUN_ENDS, type PendingRunEnds } from '@agentic-dasher/agent';
import type { Database } from '@agentic-dasher/db';
import {
  CookieJars,
  claimGlobalCatalogDoor,
  classifyResponse,
  createFetcher,
  createHttpNetwork,
  dropsSession,
  type Fetcher,
  type HttpNetwork,
  type OwnNetwork,
  type RobotsMode,
  sessionSite,
  sqlitePacingStore,
  sqlitePlaybookStore,
} from '@agentic-dasher/fetch';
import {
  createCatalogSource,
  createSearxngProvider,
  createWebSearch,
  type Market,
  memoryRediscoveryLedger,
  SEARXNG_ADDON_URL,
  sqliteBucketStore,
  sqliteQueryCache,
  type WebSearch,
} from '@agentic-dasher/sources';
import { LLM_HEALTH_JOB_NAME, llmHealthJob } from './llm/health.ts';
import { OUTBOX_JOB_NAME, outboxJob } from './notify/index.ts';
import { BACKUP_JOB_NAME, BACKUPS_DIR, backupJob } from './ops/backup.ts';
import { createSqliteRunStore, RUN_RECORDS_JOB_NAME, runRecordsJob } from './runs/index.ts';
import {
  createScheduler,
  type JobDefinition,
  type JobHealth,
  type Scheduler,
  type SchedulerOptions,
  type TriggerResult,
} from './scheduler/index.ts';
import { nodeTimers, type Timers } from './scheduler/time.ts';
import {
  createDirectorySearch,
  createSearchService,
  SEARCH_CACHE_PURGE_JOB_NAME,
  type SearchService,
  type SearchServiceDeps,
  searchCachePurgeJob,
} from './search/index.ts';
import { createSearchModels, type EndpointFor } from './search/model/index.ts';
import type { SecretBox } from './secrets/index.ts';
import { SWEEP_JOB_NAME, type SweepDeps, sweepJob } from './sweep/index.ts';

/** The fetch rungs this build has (S§5.8 health). The browser rung arrives with its add-on. */
export const AVAILABLE_RUNGS = ['api', 'http'] as const;

export interface RuntimeOptions {
  readonly db: Database;
  /** The data directory; backups go to `<dataDir>/backups`. */
  readonly dataDir: string;
  readonly secrets: SecretBox;
  /** The user's market from settings; null until the locale step is done. */
  readonly market: () => Market | null;
  /** The robots setting (default `ignore`, owner decision 4). */
  readonly robotsMode: () => RobotsMode;
  /** The check interval setting in ms; null for the default. */
  readonly checkIntervalMs?: () => number | null;
  readonly now?: () => number;
  /**
   * Beside `now`, milliseconds that are never set back: `performance.now()` when `now` is the
   * machine's clock. Another `now` names its own, or a search holds its last value (P2-S13a).
   */
  readonly monotonic?: () => number;
  /** For tests: a scripted network instead of the real one. */
  readonly network?: HttpNetwork;
  readonly deniedNetworks?: readonly OwnNetwork[];
  /** For tests: the scheduler's timers and probe. */
  readonly scheduler?: Partial<Pick<SchedulerOptions, 'timers' | 'probe'>>;
  /** Further jobs (the watch lookup); registered beside the built-in ones. */
  readonly jobs?: (context: { readonly fetcher: Fetcher }) => readonly JobDefinition[];
  /** Further sweep dependencies (a logger, scripted reads in tests). */
  readonly sweep?: Partial<Omit<SweepDeps, 'db' | 'fetcher' | 'market'>>;
  /** The search: the operator's SearXNG URL (none: no web search), the Catalog switch (on). */
  readonly search?: {
    readonly searxngUrl?: string | null;
    readonly catalog?: boolean;
    readonly timers?: Timers;
    readonly limits?: SearchServiceDeps['limits'];
    /**
     * P2-6c: what serves the planner and judge roles (the endpoint service's `forRole`); absent:
     * the search runs on rules only.
     */
    readonly endpointFor?: EndpointFor;
    /** P2-6c, for tests and the smoke script: hears the model steps' run events and verdicts. */
    readonly modelHooks?: Pick<
      Parameters<typeof createSearchModels>[0],
      'onEvent' | 'onVerdict' | 'clock' | 'summary'
    >;
  };
  readonly onError?: (error: unknown, context: string) => void;
  /** The list of run ends waiting for the store's lock; the process's (PENDING_RUN_ENDS) by default. */
  readonly pendingEnds?: PendingRunEnds;
}

export interface Runtime {
  readonly fetcher: Fetcher;
  readonly scheduler: Scheduler;
  /** The search-run service (P2-6b serves it). */
  readonly search: SearchService;
  /** Registers the jobs' rows, ends runs a dead process left, and schedules the boot catch-up. */
  start(): void;
  stop(): Promise<void>;
  /** `POST /api/refresh`: a sweep now. A sweep already running is joined, so it is idempotent. */
  refresh(): TriggerResult;
  /** Per job: last and next run, skipped runs (S§5.8 health, Diagnostics). */
  jobs(): readonly JobHealth[];
}

export const JOB_NAMES = [
  SWEEP_JOB_NAME,
  OUTBOX_JOB_NAME,
  BACKUP_JOB_NAME,
  RUN_RECORDS_JOB_NAME,
  SEARCH_CACHE_PURGE_JOB_NAME,
  LLM_HEALTH_JOB_NAME,
] as const;

/**
 * The process's fetcher with the HTTP rung's session drop: a walled answer clears that site's
 * cookies (S§5.1 Sessions), so the bot manager's verdict does not stick to the next request.
 *
 * The site that was asked is forgotten (S§5.1: its hosts, and its parent-domain cookies held
 * elsewhere), which covers a redirect that stayed inside that site. A wall answered by another
 * site after a redirect clears nothing there: a page chooses where it redirects, and must not be
 * able to end the session of a shop it names (the fetch reviews of 2026-11-25). The price is that
 * a third-party wall's own cookie stays until it expires or its jar is dropped.
 */
export function fetcherWithSessionDrop(fetcher: Fetcher, jars: CookieJars): Fetcher {
  return {
    ...fetcher,
    async get(request) {
      const result = await fetcher.get(request);
      if (dropsSession(result.outcome)) {
        const asked = sessionSite(request.url);
        if (asked !== null) jars.forget(asked);
      }
      return result;
    },
  };
}

export function createRuntime(options: RuntimeOptions): Runtime {
  const now = options.now ?? Date.now;
  const monotonic = options.monotonic ?? (now === Date.now ? () => performance.now() : undefined);
  const ownClock = { now, ...(monotonic === undefined ? {} : { monotonic }) };
  const onError =
    options.onError ??
    ((error: unknown, context: string) => {
      console.error(`${context}: ${error instanceof Error ? error.message : String(error)}`);
    });

  const jars = new CookieJars();
  const inner = createFetcher({
    network: options.network ?? createHttpNetwork({ now }),
    jars,
    classify: classifyResponse,
    ...(options.deniedNetworks ? { deniedNetworks: options.deniedNetworks } : {}),
    pacing: sqlitePacingStore(options.db),
    playbook: sqlitePlaybookStore(options.db),
    robotsMode: options.robotsMode,
    now,
    onStoreError: (error) => onError(error, 'fetch store'),
  });
  // Claimed once, on the inner fetcher, before it is wrapped (see the header).
  const catalogDoor = claimGlobalCatalogDoor(inner);
  const fetcher = fetcherWithSessionDrop(inner, jars);
  const catalog =
    options.search?.catalog === false ? null : createCatalogSource({ door: catalogDoor, now });
  const searxngUrl = options.search?.searxngUrl ?? null;
  const webSearch: WebSearch | null =
    searxngUrl === null
      ? null
      : createWebSearch({
          providers: [
            createSearxngProvider({
              id: searxngUrl === SEARXNG_ADDON_URL ? 'searxng' : 'searxng-external',
              baseUrl: searxngUrl,
            }),
          ],
          buckets: sqliteBucketStore(options.db),
          cache: sqliteQueryCache(options.db),
          rediscovery: memoryRediscoveryLedger(),
          now,
        });
  const searchLog: SearchServiceDeps['log'] = (record) => {
    // Codes and ids only (types.ts SearchLogRecord). An error goes to the runtime's handler.
    if (record.level === 'error') onError(new Error(JSON.stringify(record)), 'search');
    else if (record.level === 'warn') console.warn(`search: ${JSON.stringify(record)}`);
  };
  // P2-6c: the model steps, composed here with the endpoint service's `forRole`, asked afresh for
  // each search. Their runs, and the model health job's probes, are recorded through this process's
  // run store.
  const endpointFor = options.search?.endpointFor;
  const runStore = createSqliteRunStore({
    db: options.db,
    now,
    onError: (error) => onError(error, 'run heartbeat'),
  });
  const modelsFor =
    endpointFor === undefined
      ? undefined
      : createSearchModels({
          db: options.db,
          store: runStore,
          endpointFor,
          ...ownClock,
          timers: options.search?.timers ?? nodeTimers,
          log: searchLog,
          ...options.search?.modelHooks,
        });
  const search = createSearchService({
    db: options.db,
    ...ownClock,
    ...(modelsFor === undefined ? {} : { modelsFor }),
    ...(options.search?.timers ? { timers: options.search.timers } : {}),
    market: options.market,
    fetcher,
    webSearch,
    catalog,
    directory: createDirectorySearch({ db: options.db, now }),
    ...(options.search?.limits ? { limits: options.search.limits } : {}),
    log: searchLog,
  });

  const scheduler = createScheduler({
    db: options.db,
    ...ownClock,
    ...options.scheduler,
    onError: (error) => onError(error, 'scheduler'),
  });

  scheduler.register(
    sweepJob({
      ...options.sweep,
      db: options.db,
      fetcher,
      now,
      market: options.market,
      ...(options.checkIntervalMs ? { checkIntervalMs: options.checkIntervalMs } : {}),
    }),
  );
  scheduler.register(outboxJob({ db: options.db, secrets: options.secrets, now, onError }));
  scheduler.register(backupJob({ db: options.db, dir: join(options.dataDir, BACKUPS_DIR), now }));
  scheduler.register(runRecordsJob({ db: options.db, now }));
  scheduler.register(searchCachePurgeJob({ db: options.db, now }));
  scheduler.register(
    llmHealthJob({
      db: options.db,
      secrets: options.secrets,
      now,
      runs: runStore,
      // Codes and ids only: why an endpoint is not shown back is read here.
      log: (line) => console.warn(line),
    }),
  );
  for (const job of options.jobs?.({ fetcher }) ?? []) scheduler.register(job);

  return {
    fetcher,
    scheduler,
    search,
    start: () => {
      search.recover();
      scheduler.start();
    },
    stop: async () => {
      // Every step runs whatever an earlier one does; the first error is thrown at the end.
      const errors: unknown[] = [];
      const step = async (fn: () => unknown) => {
        try {
          await fn();
        } catch (error) {
          errors.push(error);
        }
      };
      await step(() => search.stop());
      // P2-H2: the pending ends stop retrying before the database closes (the server closes it
      // once this returns); their runs are closed by the repair at the next start.
      await step(() => (options.pendingEnds ?? PENDING_RUN_ENDS).stop());
      await step(() => runStore.close());
      await step(() => scheduler.stop());
      if (errors.length > 0) throw errors[0];
    },
    refresh: () => scheduler.trigger(SWEEP_JOB_NAME),
    jobs: () => scheduler.health(),
  };
}
