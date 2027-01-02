// One install of the server in this process, through its own composition root (createRuntime): the
// real scheduler and its jobs, the sweep, the outbox, the health job, the search service with its
// model steps, the breaker and the run store, on a database file of its own. Given to it: the
// clock, scripted shops, a scripted search engine and an endpoint. Nothing of the server is patched;
// one value is translated on its way to the model adapter (onMachineTime).
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createLlmService } from '../../../apps/server/src/llm/index.ts';
import { createRuntime } from '../../../apps/server/src/runtime.ts';
import { createSearchRoutes } from '../../../apps/server/src/search/routes.ts';
import {
  createSecretBox,
  loadOrCreateKey,
  type SecretBox,
} from '../../../apps/server/src/secrets/index.ts';
import { createWatchService, watchLookupJob } from '../../../apps/server/src/watches/index.ts';
import { buildBoard } from '../../../apps/web/src/search/board.ts';
import { applyMessage, EMPTY_LIVE } from '../../../apps/web/src/search/live.ts';
import {
  type Database,
  DEFAULT_PROFILE_ID,
  ensureDefaultProfile,
  migrate,
  openDatabase,
  schema,
} from '../../../packages/db/src/index.ts';
import { wireFailure } from '../../../packages/llm/src/index.ts';
import type { DrillClock } from './clock.ts';
import type { Shops } from './shops.ts';

const MARKET = { country: 'CA', currency: 'CAD', language: 'en' } as const;
const SETTLE_LIMIT_MS = 90_000;
const IDLE_MS = 150;

export interface RowShot {
  readonly host: string;
  readonly relation: string;
  readonly decidedBy: string | null;
  readonly priceMinor: number | null;
  /** What the results board says of the row's identity. */
  readonly label: string | null;
}
/** A breaker as its endpoint's row holds it, its instants in ms, 0 for none. */
export interface BreakerShot {
  readonly failures: number;
  readonly failedAt: number;
  readonly openUntil: number;
  /** The last call that worked, with none failed since. */
  readonly workedAt: number;
}
/** One search as the route gives it and the board words it. */
export interface SearchShot {
  readonly when: string;
  readonly wallMs: number;
  readonly status: string;
  readonly kind: string | null;
  readonly rulesOnly: boolean | null;
  readonly modelSteps: readonly { readonly step: string; readonly ended: string }[];
  readonly rows: readonly RowShot[];
  /** The model calls its run recorded: whose, how many attempts, how each ended. */
  readonly calls: readonly {
    readonly role: string | null;
    readonly attempts: number;
    readonly ended: string;
  }[];
}

export interface JobRunShot {
  readonly job: string;
  readonly startedAt: string;
  readonly status: string;
  readonly detail: Readonly<Record<string, unknown>> | null;
}

type LlmDeps = Parameters<typeof createLlmService>[0];
export type DrillRole = 'planner' | 'judge' | 'chat';

export interface WorldOptions {
  readonly clock: DrillClock;
  readonly shops: Shops;
  readonly searxngUrl: string;
  readonly endpoint: { readonly baseUrl: string; readonly model: string; readonly key: string };
  /** The endpoints' transport, and whether their probe reads the public price lists (live.ts). */
  readonly llm?: { readonly fetch: NonNullable<LlmDeps['fetch']>; readonly prefill: boolean };
  /** For the tests: breaks what a cancel or a deadline does to a search (live.ts). */
  readonly broken?: {
    readonly untold: boolean;
    readonly cutLateMs?: number;
    readonly twice?: boolean;
    readonly searchDeadlineMs?: number;
  };
  /** Starts from a copy of this install's database: its endpoints, and nothing learnt since. */
  readonly from?: Origin;
}

export type World = Awaited<ReturnType<typeof openWorld>>;
/** Written out, or the type of a world would be made of itself. */
interface Origin {
  readonly db: Database;
  readonly secrets: SecretBox;
}

export async function openWorld(options: WorldOptions) {
  const { clock, shops, searxngUrl, endpoint, from } = options;
  // Owner-only: it holds the endpoint's key, encrypted, with the box key beside it.
  const dir = mkdtempSync(join(tmpdir(), 'dasher-gate-drill-'));
  chmodSync(dir, 0o700);
  const file = join(dir, 'drill.db');
  from?.db.backupTo(file);
  const db = openDatabase(file);
  migrate(db);
  ensureDefaultProfile(db);
  const secrets = from?.secrets ?? createSecretBox(loadOrCreateKey({ dataDir: dir }).key);
  const { now } = clock;
  const errors: string[] = [];
  const llm = createLlmService({
    db,
    secrets,
    now,
    prefill: () => options.llm?.prefill ?? false,
    ...(options.llm === undefined ? {} : { fetch: options.llm.fetch }),
    log: () => {},
  });
  /**
   * An adapter reads its deadline on the machine's clock (the seam: "as `Date.now()`"), and a run
   * gives it on the drill's. Without this a silent server is cut by the run's guard a second late,
   * and never by the adapter.
   */
  function onMachineTime(found: ReturnType<typeof llm.forRole>) {
    if (found === null) return null;
    const { adapter } = found;
    const { untold = false, cutLateMs, twice = false } = options.broken ?? {};
    return {
      ...found,
      adapter: {
        wire: adapter.wire,
        call: (...[to, request]: Parameters<typeof adapter.call>) => {
          const deadlineAt = request.deadlineAt - clock.offsetMs();
          const on = (signal: AbortSignal) => adapter.call(to, { ...request, deadlineAt, signal });
          if (cutLateMs !== undefined) {
            const first = answersFirst(on, request.signal, cutLateMs);
            return twice ? on(request.signal) : first;
          }
          return on(untold ? new AbortController().signal : request.signal);
        },
      },
    };
  }
  const runtime = createRuntime({
    db,
    dataDir: dir,
    secrets,
    now,
    market: () => MARKET,
    robotsMode: () => 'ignore',
    network: shops.network,
    // The default probe looks a public name up; the drill contacts nothing outside this machine.
    scheduler: { probe: async () => true },
    sweep: { logger: () => {} },
    search: {
      searxngUrl,
      catalog: false,
      endpointFor: (role) => onMachineTime(llm.forRole(role)),
      ...(options.broken?.searchDeadlineMs === undefined
        ? {}
        : { limits: { deadlineMs: options.broken.searchDeadlineMs } }),
    },
    onError: (error, context) =>
      errors.push(`${context}: ${error instanceof Error ? error.message : String(error)}`),
  });
  const watches = createWatchService({
    db,
    now,
    market: () => MARKET,
    onListingsDue: () => runtime.refresh(),
    log: () => {},
  });
  runtime.scheduler.register(watchLookupJob({ watches }));
  const routes = createSearchRoutes({ db, search: runtime.search, now });

  const all = {
    events: () =>
      db.orm
        .select()
        .from(schema.notificationEvent)
        .all()
        .sort((a, b) => a.id - b.id),
    jobRuns: (): JobRunShot[] => {
      const names = new Map(
        db.orm
          .select()
          .from(schema.job)
          .all()
          .map((j) => [j.id, j.name]),
      );
      return db.orm
        .select()
        .from(schema.jobRun)
        .all()
        .sort((a, b) => a.id - b.id)
        .map((r) => ({
          job: names.get(r.jobId) ?? '?',
          startedAt: r.startedAt,
          status: r.status,
          detail: r.detail as Record<string, unknown> | null,
        }));
    },
  };

  const listingUrls = () =>
    new Map(
      db.orm
        .select()
        .from(schema.listing)
        .all()
        .map((l) => [l.id, l.urlCanonical]),
    );

  /**
   * Waits until no job has run for a moment (a job behind the network gate starts a little after its
   * tick). A job that never ends is its own finding, so this gives up.
   */
  async function quiet(): Promise<void> {
    let idleSince = performance.now();
    for (const until = performance.now() + SETTLE_LIMIT_MS; performance.now() < until; ) {
      if (runtime.jobs().some((j) => j.running)) idleSince = performance.now();
      else if (performance.now() - idleSince >= IDLE_MS) return;
      await sleep(5);
    }
    throw new Error('a job was still running after 90 s');
  }

  async function search(
    input: string,
    when: string,
    onStart: (searchRunId: number) => void = () => {},
  ): Promise<SearchShot> {
    const t0 = performance.now();
    const started = runtime.search.start({ input, origin: 'user' });
    if (!started.ok) throw new Error(`the search was not started: ${started.code}`);
    const id = started.searchRunId;
    onStart(id);
    await runtime.search.settled(id);
    const wallMs = Math.round(performance.now() - t0);
    const response = await routes.request(`/search/${id}`);
    const run = (await response.json()) as NonNullable<Parameters<typeof buildBoard>[0]['run']>;
    // As a browser gets it: one message per stored event, through the web app's reducer.
    const live = runtime.search
      .events(id)
      .map(({ event, seq, ...payload }) => ({
        event,
        id: String(seq),
        data: JSON.stringify(payload),
      }))
      .reduce(applyMessage, EMPTY_LIVE);
    const board = buildBoard({ live, run, nowMs: now(), time: (iso) => iso });
    const labels = new Map(
      [...board.groups.flatMap((g) => g.rows), ...board.apart].map((r) => [
        r.listingId,
        r.identity?.text ?? null,
      ]),
    );
    const ranked = run.result?.kind === 'ranked' ? run.result : null;
    const result = ranked?.result as
      | { groups: Record<string, StoredRow[]>; apart: StoredRow[] }
      | undefined;
    const rows =
      result === undefined ? [] : [...Object.values(result.groups).flat(), ...result.apart];
    const runId = db.orm
      .select()
      .from(schema.searchRun)
      .all()
      .find((r) => r.id === id)?.runId;
    return {
      when,
      wallMs,
      status: run.status,
      kind: run.result?.kind ?? null,
      rulesOnly: ranked?.rulesOnly ?? null,
      modelSteps: run.coverage?.modelSteps ?? [],
      rows: rows.map((r) => ({
        host: r.host,
        relation: r.relation,
        decidedBy: r.decidedBy,
        priceMinor: r.price?.amountMinor ?? null,
        label: labels.get(r.listingId) ?? null,
      })),
      calls: db.orm
        .select()
        .from(schema.runStep)
        .all()
        .filter((s) => runId !== null && s.runId === runId)
        .sort((a, b) => a.index - b.index)
        .map((s) => {
          const payload = s.payload as { attempts?: CallAttempt[] } | null;
          const attempts = payload?.attempts ?? [];
          const last = attempts.at(-1);
          return {
            role: s.role,
            attempts: attempts.length,
            ended: last?.reply?.stop.kind ?? last?.failure?.kind ?? 'unknown',
          };
        }),
    };
  }

  return {
    db,
    secrets,
    llm,
    runtime,
    watches,
    routes,
    market: () => MARKET,
    now,
    /** The hosts whose pages were asked for, in order. */
    shopsAsked: () => shops.asked.map((url) => new URL(url).host),
    /** What serves a role, as the runtime is given it. */
    served: (role: DrillRole) => onMachineTime(llm.forRole(role)),
    errors,
    /** Saves an endpoint for each role: its probe must pass, as an install's must. */
    async saveEndpoints(roles: readonly DrillRole[]): Promise<number[]> {
      const ids: number[] = [];
      for (const role of roles) {
        const { probe, endpoint: saved } = await llm.create(
          { name: `drill ${role}`, role, wire: 'anthropic_messages', ...endpoint },
          AbortSignal.timeout(90_000),
        );
        if (!probe.ok) throw new Error(`the ${role} endpoint's probe failed: ${probe.reason}`);
        ids.push(saved.id);
      }
      return ids;
    },
    start: () => runtime.start(),
    /** A watch on a link, as the route makes one: saved, then looked up. */
    async watch(url: string): Promise<number> {
      const { watch } = watches.create(DEFAULT_PROFILE_ID, { input: url });
      await watches.runLookup(watch.id);
      return watch.id;
    },
    wake: () => runtime.scheduler.wake(),
    quiet,
    search,
    ...all,
    /** What the sweep read of each watched page, in order; a search's own reads are not among them. */
    sweepReads: () => {
      const urls = listingUrls();
      return (
        db.orm
          .select()
          .from(schema.priceObservation)
          .all()
          // Null is the watch path's own read (migration 0012).
          .filter((o) => o.origin === null)
          .sort((a, b) => a.id - b.id)
          .map((o) => ({
            url: urls.get(o.listingId) ?? '?',
            at: o.observedAt,
            sticker: o.sticker,
            currency: o.currency,
            availability: o.availability,
          }))
      );
    },
    deliveries: () => {
      const types = new Map(
        db.orm
          .select()
          .from(schema.channel)
          .all()
          .map((c) => [c.id, c.type]),
      );
      return db.orm
        .select()
        .from(schema.delivery)
        .all()
        .sort((a, b) => a.id - b.id)
        .map((d) => ({
          eventId: d.eventId,
          channel: types.get(d.channelId) ?? '?',
          state: d.state,
          attempts: d.attempts,
          acceptedAt: d.acceptedAt,
        }));
    },
    /** The health job's probes as their run rows tell them, in order: whose endpoint each was. */
    probes: (): number[] =>
      db.orm
        .select()
        .from(schema.run)
        .all()
        .filter((r) => r.type === 'health_probe')
        .sort((a, b) => a.id - b.id)
        .map((r) =>
          Number.parseInt((r.detail as { endpoint?: string } | null)?.endpoint ?? '', 10),
        ),
    /** Each endpoint's breaker, as it is now. */
    breakers: (): { readonly endpoint: number; readonly breaker: BreakerShot }[] =>
      db.orm
        .select()
        .from(schema.llmEndpoint)
        .all()
        .map((e) => ({
          endpoint: e.id,
          breaker: {
            failures: e.consecutiveFailures ?? 0,
            failedAt: e.lastFailureAt === null ? 0 : Date.parse(e.lastFailureAt),
            openUntil: e.breakerOpenUntil === null ? 0 : Date.parse(e.breakerOpenUntil),
            workedAt: e.workedAt === null ? 0 : Date.parse(e.workedAt),
          },
        })),
    listingUrls,
    channels: (): string[] =>
      db.orm
        .select()
        .from(schema.channel)
        .all()
        .map((c) => c.type),
    async close(): Promise<void> {
      try {
        await runtime.stop();
      } finally {
        db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

/** A call that answers `aborted` as its signal fires, and whose request is cut `ms` after that. */
function answersFirst<T>(
  call: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
  ms: number,
) {
  const late = new AbortController();
  const gone = new Promise<{ ok: false; failure: ReturnType<typeof wireFailure> }>((resolve) => {
    const abort = () => {
      setTimeout(() => late.abort(), ms);
      resolve({ ok: false, failure: wireFailure('aborted') });
    };
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
  return Promise.race([call(late.signal), gone]);
}

interface StoredRow {
  readonly listingId: number;
  readonly host: string;
  readonly relation: string;
  readonly decidedBy: string | null;
  readonly price: { readonly amountMinor: number } | null;
}
interface CallAttempt {
  readonly reply: { readonly stop: { readonly kind: string } } | null;
  readonly failure: { readonly kind: string } | null;
}
