// The composed fetcher (S§5.1): the one way the readers and the watches reach the network. Around
// `fetchPage`, which holds the guard and the transport, it puts what S§5.1 asks of every request,
// in this order:
//   1. robots.txt, unless the setting is `ignore` (fetched through this same paced path);
//   2. the playbook's gate: a rung walled for the host and page kind, still backing off, is not
//      tried (`refused_by_policy{host_limit}`, with when it opens);
//   3. pacing: the host's turn, its next start, a place in the pool (`host_limit` when the deadline
//      comes first);
//   4. the run's request budget (`budget`);
//   5. `fetchPage`: the guard and the request;
//   6. the playbook, from the outcome (only `ok`, `wall` and `empty` change it).
// It adds refusals and never a way around the guard: every request it makes is a `fetchPage` call,
// and it watches the transport only to learn when a request first reaches the network (the
// pacing's "start").
//
// One fetcher per process: its pacer is what keeps one request in flight per host.
import {
  changesPlaybook,
  type FetchOutcome,
  PageKind,
  type PolicyRefusalReason,
} from '@agentic-dasher/shared';
import type { CookieJars } from '../cookies/index.ts';
import {
  GLOBAL_CATALOG_ENDPOINT,
  type GlobalCatalogSearch,
  type GlobalCatalogSnapshot,
  isGlobalCatalogEndpoint,
  isGlobalCatalogSnapshot,
  snapshotGlobalCatalogSearch,
} from '../global-catalog.ts';
import { type OwnNetwork, parseTarget } from '../guard/index.ts';
import {
  createPacer,
  hostKey,
  type Pacer,
  type PacingStore,
  RATE_LIMITED_DEFAULT_PAUSE_MS,
  type Sleep,
  timerSleep,
} from '../pacing/index.ts';
import {
  type Classify,
  fetchPage,
  type HttpRung,
  type PageRequest,
  type PageResult,
} from '../page/index.ts';
import { closedUntil, type PlaybookStore, recordOutcome } from '../playbook/index.ts';
import {
  createRobotsCache,
  ROBOTS_MODES,
  ROBOTS_RUNG,
  type RobotsCache,
  type RobotsCheck,
  type RobotsMode,
  robotsUrlOf,
  robotsVerdict,
} from '../robots/index.ts';
import {
  isStoreCatalogEndpoint,
  type StoreCatalogSearch,
  validStoreCatalogSearch,
} from '../store-catalog.ts';
import { ABORT_CODE, type HttpNetwork, TIMEOUT_CODE } from '../transport/index.ts';
import type { RequestBudget } from './budget.ts';

export interface FetcherDeps {
  /** The network: `createHttpNetwork()` for real, a scripted one in tests. */
  readonly network: HttpNetwork;
  readonly jars: CookieJars;
  /** The wall classifier (fetchPage's hook). */
  readonly classify?: Classify;
  readonly maxRedirects?: number;
  readonly deniedNetworks?: readonly OwnNetwork[];
  /** `host_pacing`: `sqlitePacingStore(db)`, or `memoryPacingStore()`. */
  readonly pacing: PacingStore;
  /** `host_access`: `sqlitePlaybookStore(db)`, or `memoryPlaybookStore()`. */
  readonly playbook: PlaybookStore;
  /** The robots setting, asked once per request (the settings unit backs it with the database). */
  readonly robotsMode: () => RobotsMode | Promise<RobotsMode>;
  /** Epoch milliseconds; also the clock of deadlines, pacing and the playbook. */
  readonly now?: () => number;
  readonly sleep?: Sleep;
  /** Uniform in [0, 1): the pacing jitter. */
  readonly random?: () => number;
  /** Hosts in flight at once (default `HTTP_HOST_POOL`). */
  readonly maxHosts?: number;
  /** A store write that failed after a request was made; the result is returned regardless. */
  readonly onStoreError?: (error: unknown) => void;
  /** The robots.txt cache (default: a new one per fetcher). */
  readonly robotsCache?: RobotsCache;
}

export interface FetcherRequest {
  readonly catalogSearch?: StoreCatalogSearch;
  /** Make each redirect a separate guarded, paced request (including its robots policy). */
  readonly redirect?: 'manual';
  /** Anonymous public metadata lookups do not send or retain cookies. */
  readonly credentials?: 'omit';
  /**
   * A cookie session of the request's own, used instead of the hosts' shared jars for the request
   * and its redirects (robots.txt still goes through the shared ones). Each of its jars starts as a
   * read-only copy of the shared one for that host, every redirect hop's host included. Currency
   * steering keeps what a store's `?currency=` sets to the one read that asked for it.
   */
  readonly session?: CookieJars;
  /**
   * The read does not depend on this request (currency steering): it writes nothing to the
   * playbook, so a wall on it closes no rung for the host. Pacing and pauses still apply.
   */
  readonly optional?: true;
  /**
   * The least time, in milliseconds, for which a 429 to this request closes its host, whatever wait
   * it states (S§5.1 Pacing). The sweep sets it: a 429 that states 0 s or 2 s had the same check ask
   * the shop again at once (P2-S4). A search leaves it out and asks again when the shop said.
   */
  readonly rateLimitPauseMs?: number;
  readonly url: string;
  readonly rung: HttpRung;
  /** The playbook's page kind: `api` for a platform endpoint, `product` or `search` for a page. */
  readonly pageKind: PageKind;
  /** Epoch milliseconds: waiting and the request itself end by then. */
  readonly deadline: number;
  readonly signal: AbortSignal;
  /** Same-site Referer, `http` rung only (fetchPage drops it elsewhere). */
  readonly referer?: string;
  readonly maxBodyBytes?: number;
  /** The run's request budget, shared by its requests (`createRequestBudget`). */
  readonly budget?: RequestBudget;
  /** Optional hard limit on transport exchanges, including robots, redirects and address retries. */
  readonly wireBudget?: RequestBudget;
}

export interface FetcherResult extends PageResult {
  /** The robots.txt check; null when the setting is `ignore` or no check was made. */
  readonly robots: RobotsCheck | null;
  /**
   * For a `host_limit` refusal, when the host (or the rung, for the playbook) opens again, epoch
   * ms; null when not known (the pool was full until the deadline) or for any other outcome.
   */
  readonly closedUntil: number | null;
  /**
   * Which of the two refused, for a `host_limit` refusal; absent for any other outcome. `back_off`:
   * the playbook's, after an earlier wall or empty answer; `pacing`: the host's turn, its next start
   * (a pause a 429 asked for included) or the pool, none of which came before the deadline.
   */
  readonly closedBy?: 'back_off' | 'pacing';
}

export interface Fetcher {
  /** A GET (or the per-store catalog POST). Refuses the Global Catalog: that has its own door. */
  get(request: FetcherRequest): Promise<FetcherResult>;
}

/** One Global Catalog search through the door: the value, and when the request must end. */
export interface GlobalCatalogDoorRequest {
  /** Read once at the door into a validated snapshot (global-catalog.ts). */
  readonly search: GlobalCatalogSearch;
  /** Epoch milliseconds on the fetcher's clock: waiting and the request itself end by then. */
  readonly deadline: number;
  readonly signal: AbortSignal;
  readonly budget?: RequestBudget;
  readonly wireBudget?: RequestBudget;
}

/**
 * The only way to Shopify's Global Catalog (S§5.3): the one POST packages/fetch builds from the
 * value, to `GLOBAL_CATALOG_ENDPOINT` only, on the `api` rung (page kind `api`), through robots,
 * the playbook's gate, pacing, the budgets, the guard and the wall classifier like every other
 * request, anonymously, with no redirect followed and a 1 MiB body cap.
 */
export interface GlobalCatalogDoor {
  search(request: GlobalCatalogDoorRequest): Promise<FetcherResult>;
}

type DoorSearch = (request: GlobalCatalogDoorRequest) => Promise<FetcherResult>;

/** Each fetcher's door until it is claimed; then the fetcher is in `claimedDoors`. */
const unclaimedDoors = new WeakMap<Fetcher, DoorSearch>();
const claimedDoors = new WeakSet<Fetcher>();

/**
 * Claims the fetcher's Global Catalog door. Callable once per fetcher: a second claim throws.
 *
 * What this guarantees, and what it does not: the aim is that the project's own code cannot reach
 * the Catalog by convenience, not that hostile code in the same process cannot. Code that merely
 * holds the `Fetcher` (job code does) cannot POST to the Catalog: `get` never builds that request.
 * But "once" is once per fetcher, and building another fetcher and claiming its door uses public
 * exports; the term holds by composition. One fetcher is built and its door claimed at the
 * composition root (`apps/server/src/runtime.ts`), which hands the door to the Catalog source
 * alone; a test in packages/sources (test/catalog/terms.test.ts) fails if this function or
 * `createCatalogSource` is referenced anywhere else.
 *
 * Claim it on the fetcher `createFetcher` returned, before it is wrapped: runtime.ts wraps the
 * fetcher (`fetcherWithSessionDrop` returns a new object), and a wrapper is not a fetcher this
 * function knows.
 */
export function claimGlobalCatalogDoor(fetcher: Fetcher): GlobalCatalogDoor {
  const search = unclaimedDoors.get(fetcher);
  if (search === undefined) {
    throw new Error(
      claimedDoors.has(fetcher)
        ? 'the Global Catalog door of this fetcher is already claimed'
        : 'not a fetcher createFetcher made',
    );
  }
  unclaimedDoors.delete(fetcher);
  claimedDoors.add(fetcher);
  return Object.freeze({ search: (request: GlobalCatalogDoorRequest) => search(request) });
}

interface Paced {
  readonly result: PageResult;
  /** True when the transport was asked to reach the host. */
  readonly reached: boolean;
  readonly closedUntil: number | null;
  readonly closedBy?: 'pacing';
}

const warn = (error: unknown) => {
  console.warn('fetch: a playbook or pacing write failed; the result stands', error);
};

/** A network that reaches nothing, for a URL the guard refuses before any connection. */
const NO_NETWORK: HttpNetwork = {
  open: () => {
    const refuse = () =>
      Promise.reject(Object.assign(new Error('not paced'), { code: 'ERR_NOT_PACED' }));
    return { lookup: refuse, exchange: refuse };
  },
};

/** Invoke beforeExchange before each call to the transport, including redirects and address retries. */
function watched(network: HttpNetwork, beforeExchange: () => void): HttpNetwork {
  return {
    open(context) {
      const net = network.open(context);
      return {
        lookup: (host) => net.lookup(host),
        exchange: (address, port, url) => {
          beforeExchange();
          return net.exchange(address, port, url);
        },
      };
    },
  };
}

/**
 * The page request of a fetcher request. The Global Catalog search comes only as `door`, the
 * door's own argument: nothing here reads a Catalog field from the request.
 */
function pageRequestOf(
  request: {
    readonly catalogSearch?: StoreCatalogSearch;
    readonly redirect?: 'manual';
    readonly credentials?: 'omit';
    readonly url: string;
    readonly rung: HttpRung;
    readonly deadline: number;
    readonly signal: AbortSignal;
    readonly referer?: string | undefined;
    readonly maxBodyBytes?: number | undefined;
  },
  door?: GlobalCatalogSnapshot,
): PageRequest {
  const base = {
    ...(request.redirect ? { redirect: request.redirect } : {}),
    ...(request.credentials ? { credentials: request.credentials } : {}),
    url: request.url,
    deadline: request.deadline,
    signal: request.signal,
    ...(request.maxBodyBytes !== undefined ? { maxBodyBytes: request.maxBodyBytes } : {}),
  };
  return request.rung === 'api'
    ? {
        ...base,
        rung: 'api',
        ...(request.catalogSearch ? { catalogSearch: request.catalogSearch } : {}),
        ...(door !== undefined ? { globalCatalogSearch: door } : {}),
      }
    : {
        ...base,
        rung: 'http',
        ...(request.referer !== undefined ? { referer: request.referer } : {}),
      };
}

export function createFetcher(deps: FetcherDeps): Fetcher {
  const now = deps.now ?? Date.now;
  const onStoreError = deps.onStoreError ?? warn;
  const pacer: Pacer = createPacer({
    store: deps.pacing,
    now,
    sleep: deps.sleep ?? timerSleep,
    random: deps.random ?? Math.random,
    onStoreError,
    ...(deps.maxHosts !== undefined ? { maxHosts: deps.maxHosts } : {}),
  });
  const robotsCache = deps.robotsCache ?? createRobotsCache({ now });
  const pageDeps = (network: HttpNetwork, jars: CookieJars = deps.jars) => ({
    network,
    jars,
    now,
    ...(deps.classify !== undefined ? { classify: deps.classify } : {}),
    ...(deps.deniedNetworks ? { deniedNetworks: deps.deniedNetworks } : {}),
    ...(deps.maxRedirects !== undefined ? { maxRedirects: deps.maxRedirects } : {}),
  });

  /** Steps 3-5: pacing, the budget, then fetchPage. */
  async function paced(
    host: string,
    request: PageRequest,
    budget: RequestBudget | undefined,
    wireBudget: RequestBudget | undefined,
    rateLimitPauseMs: number | undefined,
    jars: CookieJars = deps.jars,
  ): Promise<Paced> {
    const { rung } = request;
    const admission = await pacer.acquire(host, request);
    if (admission.kind === 'aborted') {
      return {
        result: { outcome: { kind: 'network_error', rung, code: ABORT_CODE }, response: null },
        reached: false,
        closedUntil: null,
      };
    }
    if (admission.kind === 'closed') {
      return {
        result: { outcome: refusal(rung, 'host_limit'), response: null },
        reached: false,
        closedUntil: admission.until,
        closedBy: 'pacing',
      };
    }
    const { slot } = admission;
    try {
      if (budget !== undefined && !budget.take()) {
        return {
          result: { outcome: refusal(rung, 'budget'), response: null },
          reached: false,
          closedUntil: null,
        };
      }
      let reached = false;
      let exhausted = false;
      const network = watched(deps.network, () => {
        if (wireBudget !== undefined && !wireBudget.take()) {
          exhausted = true;
          // End the guarded exchange without trying an alternative address or opening a socket.
          throw new Error('transport exchange budget exhausted');
        }
        if (reached) return;
        reached = true;
        slot.started();
      });
      let result: PageResult;
      try {
        result = await fetchPage(request, pageDeps(network, jars));
      } finally {
        if (!reached) budget?.refund();
      }
      if (exhausted) result = { outcome: refusal(rung, 'budget'), response: null };
      if (result.outcome.kind === 'rate_limited') {
        const stated = result.outcome.retryAfterMs ?? RATE_LIMITED_DEFAULT_PAUSE_MS;
        slot.pause(Math.max(stated, rateLimitPauseMs ?? 0));
      }
      return { result, reached, closedUntil: null };
    } finally {
      slot.release();
    }
  }

  /** Steps 1-6 for one request; `door` is the Global Catalog value, only ever from the door. */
  async function run(
    request: FetcherRequest,
    door: GlobalCatalogSnapshot | undefined,
  ): Promise<FetcherResult> {
    const { rung, deadline, signal, budget, wireBudget, rateLimitPauseMs } = request;
    if (rung !== 'api' && rung !== 'http')
      throw new RangeError(`not an HTTP rung: ${String(rung)}`);
    const pageKind = PageKind.parse(request.pageKind);
    if (!Number.isFinite(deadline)) throw new RangeError(`deadline must be a number: ${deadline}`);
    if (
      request.catalogSearch &&
      (rung !== 'api' ||
        !isStoreCatalogEndpoint(request.url) ||
        !validStoreCatalogSearch(request.catalogSearch))
    )
      throw new RangeError('Invalid storefront catalog search');
    if (
      door !== undefined &&
      (rung !== 'api' ||
        request.catalogSearch !== undefined ||
        !isGlobalCatalogEndpoint(request.url) ||
        !isGlobalCatalogSnapshot(door))
    )
      throw new RangeError('Invalid global catalog search');
    const pageRequest = pageRequestOf(request, door);
    const done = (
      outcome: FetchOutcome,
      extra: Partial<Pick<FetcherResult, 'robots' | 'closedUntil' | 'closedBy'>> = {},
    ): FetcherResult => ({ outcome, response: null, robots: null, closedUntil: null, ...extra });

    if (signal.aborted) return done({ kind: 'network_error', rung, code: ABORT_CODE });
    if (now() >= deadline) return done({ kind: 'network_error', rung, code: TIMEOUT_CODE });
    if ((budget !== undefined && budget.remaining <= 0) || wireBudget?.remaining === 0)
      return done(refusal(rung, 'budget'));

    const parsed = parseTarget(request.url);
    if (!parsed.ok) {
      // The guard refuses this URL before any lookup or connection; fetchPage says so in the
      // guard's own words. The network handed to it reaches nothing, whatever happens.
      const result = await fetchPage(pageRequest, pageDeps(NO_NETWORK));
      return { ...result, robots: null, closedUntil: null };
    }
    const target = parsed.target;
    const host = hostKey(target);

    // 1. robots.txt
    let robots: RobotsCheck | null = null;
    const mode = await deps.robotsMode();
    if (!(ROBOTS_MODES as readonly string[]).includes(mode)) {
      throw new RangeError(`not a robots mode: ${String(mode)}`);
    }
    if (mode !== 'ignore') {
      const robotsUrl = robotsUrlOf(target.href);
      const robotsRequest = pageRequestOf({
        url: robotsUrl,
        rung: ROBOTS_RUNG,
        ...(request.catalogSearch || door || request.credentials
          ? { credentials: 'omit' as const }
          : {}),
        deadline,
        signal,
      });
      const { answer, cached } = await robotsCache.answer(robotsUrl, async () => {
        return (await paced(host, robotsRequest, budget, wireBudget, rateLimitPauseMs)).result;
      });
      robots = {
        mode,
        robotsUrl,
        state: answer.state,
        verdict: robotsVerdict(answer, target.href),
        outcome: answer.outcome,
        cached,
      };
      if (mode === 'respect') {
        if (robots.verdict === 'disallowed') return done(refusal(rung, 'robots'), { robots });
        // Permission could not be established because the network failed: the request ends
        // with that failure and is not made (see robots/policy.ts).
        if (answer.state === 'failed' && answer.outcome.kind === 'network_error') {
          return done({ kind: 'network_error', rung, code: answer.outcome.code }, { robots });
        }
      }
    }

    // A robots fetch can spend the final exchange. Avoid waiting for a host that cannot be contacted.
    if (wireBudget?.remaining === 0) return done(refusal(rung, 'budget'), { robots });

    // 2. The playbook's gate.
    const until = closedUntil(deps.playbook.read(host, pageKind), rung, now());
    if (until !== null) {
      const closed = { closedUntil: until, closedBy: 'back_off' } as const;
      return done(refusal(rung, 'host_limit'), { robots, ...closed });
    }

    // 3-5. Pacing, budget, fetchPage. A request's own session starts as a read-only copy of the
    // host's shared cookies.
    request.session?.seedFrom(deps.jars);
    const result = await paced(
      host,
      pageRequest,
      budget,
      wireBudget,
      rateLimitPauseMs,
      request.session,
    );

    // 6. The playbook. An optional request (currency steering) writes nothing to it: a wall on
    // it must not close the rung for the host's other reads (pacing and pauses still apply).
    if (!request.optional && result.reached && changesPlaybook(result.result.outcome)) {
      try {
        const key = { host, pageKind };
        const next = recordOutcome(
          deps.playbook.read(host, pageKind),
          key,
          result.result.outcome,
          now(),
        );
        if (next !== null) deps.playbook.write(next);
      } catch (error) {
        onStoreError(error);
      }
    }
    const { closedUntil: opens, closedBy } = result;
    return { ...result.result, robots, closedUntil: opens, ...(closedBy ? { closedBy } : {}) };
  }

  const fetcher: Fetcher = {
    async get(request) {
      // A clear error for a mistaken caller. Not what keeps the Catalog out: nothing on this path
      // reads a Catalog field from the request (see `pageRequestOf`).
      if (
        typeof request === 'object' &&
        request !== null &&
        ('globalCatalogSearch' in request || Object.hasOwn(request, 'globalCatalogSearch'))
      ) {
        throw new RangeError(
          'the Global Catalog is reached only through its door (claimGlobalCatalogDoor)',
        );
      }
      return run(request, undefined);
    },
  };
  unclaimedDoors.set(fetcher, async (input) => {
    // Each field is read once; the search value becomes a frozen, validated snapshot here.
    const { search, deadline, signal, budget, wireBudget } = input;
    const snapshot = snapshotGlobalCatalogSearch(search);
    if (snapshot === null) throw new RangeError('Invalid global catalog search');
    return run(
      {
        url: GLOBAL_CATALOG_ENDPOINT,
        rung: 'api',
        pageKind: 'api',
        deadline,
        signal,
        ...(budget !== undefined ? { budget } : {}),
        ...(wireBudget !== undefined ? { wireBudget } : {}),
      },
      snapshot,
    );
  });
  return fetcher;
}

function refusal(rung: HttpRung, reason: PolicyRefusalReason): FetchOutcome {
  return { kind: 'refused_by_policy', rung, reason };
}

/** What `ReaderContext.get` asks (packages/sources/src/read/contract.ts). */
export interface ReaderGetRequest {
  readonly catalogSearch?: StoreCatalogSearch;
  readonly url: string;
  readonly rung: HttpRung;
  readonly referer?: string;
  /** A cookie session of the request's own (`FetcherRequest.session`). */
  readonly session?: CookieJars;
  /**
   * The read does not depend on this request (currency steering): the caller takes no directory
   * evidence from it and its wait only when the read fails, and the fetcher writes nothing to the
   * playbook for it (`FetcherRequest.optional`).
   */
  readonly optional?: true;
}

/** What a read binds once for all its requests. */
export interface ReadBinding {
  /** The page kind of an `http` request (`product` or `search`); an `api` request is `api`. */
  readonly pageKind: Exclude<PageKind, 'api'>;
  readonly deadline: number;
  readonly signal: AbortSignal;
  readonly budget?: RequestBudget;
  /** The least time a 429 to one of its requests closes the host (`FetcherRequest`). */
  readonly rateLimitPauseMs?: number;
}

/**
 * The fetcher's `get` bound to one read: usable as `ReaderContext.get`. A platform endpoint
 * (`api` rung) is kept in the playbook as page kind `api`, a page under the bound kind.
 */
export function bindReaderGet(
  fetcher: Fetcher,
  binding: ReadBinding,
): (request: ReaderGetRequest) => Promise<FetcherResult> {
  return (request) =>
    fetcher.get({
      url: request.url,
      rung: request.rung,
      pageKind: request.rung === 'api' ? 'api' : binding.pageKind,
      deadline: binding.deadline,
      signal: binding.signal,
      ...(request.referer !== undefined ? { referer: request.referer } : {}),
      ...(request.catalogSearch ? { catalogSearch: request.catalogSearch } : {}),
      ...(request.session !== undefined ? { session: request.session } : {}),
      ...(request.optional ? { optional: true as const } : {}),
      ...(binding.budget !== undefined ? { budget: binding.budget } : {}),
      ...(binding.rateLimitPauseMs !== undefined
        ? { rateLimitPauseMs: binding.rateLimitPauseMs }
        : {}),
    });
}
