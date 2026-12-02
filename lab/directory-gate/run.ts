// The directory gate's measurement run (docs/orchestration.md, "Directory gate preregistration"):
// for each product of one split side, the server's own name lookup on each store of the frozen
// sample (sample.json), then the server's own read of the first two product pages each store's
// search returned, and the matcher's verdict (tiers 1-2) on what each read page states. Not part of
// the test suite's network: a person (the orchestrator) runs it. README.md has the procedure.
//
// What runs is the product's code, on SQLite databases opened and migrated as the server opens
// them. One database per product (`<out>/products/<id>.db`) holds everything of that product: its
// watch, its listings, verdicts, checks and observations, and its copy of the store rows (copied
// from the run's directory once the product's stores are fingerprinted). The run's database
// (`<out>/state.db`) holds only what is per host, not per product: the store rows with their
// fingerprint cache (one fingerprint per store per run), and the fetcher's pacing and playbook.
// So each product is measured as a single name watch on a server that knows only the directory:
// no product meets another's watch (the watch service returns an existing watch for the same
// input, which in the first frozen run gave `mx-master-3s` the watch of `mx-master-3s-de`, whose
// lookup had already run), nor its listings, verdicts, lookup lease or the store facts its reads
// learnt. Host-level state stays shared on purpose, as one server shares it: the fingerprint
// cache, pacing and playbook, the robots.txt cache and the cookie jars.
//
// The product's code that runs:
// - the fetcher as apps/server/src/runtime.ts builds it: `createFetcher` with the wall classifier,
//   the SQLite pacing and playbook stores, robots `respect`, and `fetcherWithSessionDrop`;
// - a name watch made by the watch service (`createWatchService().create`): its normalised input
//   is the query, as a typed name's lookup sends it (`lookupQuery`);
// - per store, the directory's fingerprint (`createStoreDirectory().fingerprint`, cached in the
//   store row as the server caches it) and its in-store search (`searchStoreRoutes`: UCP, platform
//   search or adapter, declared templates) under the server's per-store search budget
//   (`STORE_SEARCH_MAX_REQUESTS`) and bound as discover.ts binds it;
// - the watch's lookup (`runLookup`), given those results as its discovery source: it caps and
//   links them and judges each search result (tracked when `exact`, else a candidate);
// - per page, the sweep's check (`checkListing`: the reader ladder, the default-variant rule, the
//   observation, and `recordReadIdentity`, the matcher's verdict on the page's own title, brand,
//   MPN, GTIN and options under the watch's own key).
//
// Where this differs from the running server, and why:
// - `createDirectoryDiscovery` itself is not called. It picks up to 15 stores from the database
//   (not the frozen four), shares one 60 s deadline that the 10 s pacing below would exhaust, and
//   looks the store's registration up over RDAP (rdap.org, not an approved host). Its per-store
//   steps are taken here in its order instead: fingerprint, the shop gate (`gateOf`, discover.ts
//   lines 200-207), the search, the first two results (`slice(0, 2)`). Its RDAP enrichment and its
//   `store.search_route` write are left out; neither changes the results.
// - Deadlines are the server's plus the pacing: 60 s + 10 s per budgeted request for a store's
//   fingerprint and search, 45 s + 10 s per budgeted request for a read.
// - Every one of the first two product pages is read, also a page the lookup linked as a
//   candidate: such a link is set to `tracked` (still added by discovery) just before its read,
//   because the sweep reads only tracked listings and judges only those. `roleAtLookup` records
//   what the lookup decided, so the report can tell the two apart.
//
// Hard caps, enforced here in code: only the approved storefronts' hosts are resolved or contacted
// (a redirect elsewhere fails before it is sent); at most four stores per product (the sample);
// at most two pages per store and product; the server's own search and read budgets; a request cap
// over the whole output directory (every exchange counts: robots.txt, redirects, retries the
// fetcher makes); at least 10 s between the starts of two exchanges with one site; robots
// `respect`; nothing retried here. When the cap is reached, the step that hit it is discarded
// (nothing recorded, store fingerprint restored) and the run stops.
//
// Resumable and idempotent: one record per (product, store) and per page, written when the step
// finishes; a rerun skips every step that has a record, so it never repeats a request already
// answered. (The fetcher's robots.txt cache lives in memory: a new process may read a robots.txt
// once more.)
//
// Usage: node lab/directory-gate/run.ts <dev|held_out> --out lab/out/<dir> --max-requests <n>
//          [--products id,id] [--concurrency <n>] [--expect-commit <sha>]
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import {
  STORE_SEARCH_MAX_REQUESTS,
  searchStoreRoutes,
} from '../../apps/server/src/directory/discover.ts';
import {
  createStoreDirectory,
  type DirectoryFingerprint,
} from '../../apps/server/src/directory/triage.ts';
import { fetcherWithSessionDrop } from '../../apps/server/src/runtime.ts';
import { askedOf, verdictKeys } from '../../apps/server/src/sweep/identity.ts';
import {
  CHECK_DEADLINE_MS,
  CHECK_REQUEST_BUDGET,
  type CheckResult,
  checkListing,
  type ReadListingFn,
  type SweepDeps,
  type SweepLogRecord,
} from '../../apps/server/src/sweep/index.ts';
import { type Candidate, createWatchService } from '../../apps/server/src/watches/service.ts';
import {
  decideMatch,
  normaliseWatchInput,
  specFingerprint,
} from '../../packages/core/src/index.ts';
import {
  type Database,
  DEFAULT_PROFILE_ID,
  ensureDefaultProfile,
  migrate,
  openDatabase,
  schema,
} from '../../packages/db/src/index.ts';
import {
  bindReaderGet,
  CookieJars,
  classifyResponse,
  createFetcher,
  createHttpNetwork,
  createRequestBudget,
  type Fetcher,
  type FetcherDeps,
  type HttpNetwork,
  sqlitePacingStore,
  sqlitePlaybookStore,
  type TransportResponse,
} from '../../packages/fetch/src/index.ts';
import type { FetchOutcome } from '../../packages/shared/src/index.ts';
import {
  type DirectoryCandidate,
  FINGERPRINT_MAX_REQUESTS,
  type ListingReadResult,
  type Market,
  readListing,
} from '../../packages/sources/src/index.ts';
import {
  buildSample,
  type Country,
  countriesOf,
  type GoldIdentity,
  type GoldProduct,
  allowedHosts as hostsOf,
  loadGoldInputs,
  MARKETS,
  queryOf,
  REPO_ROOT,
  SAMPLE_FILE,
  type SampleFile,
  type Side,
  type Storefront,
  sampleMatches,
  sha256Hex,
  siteOf,
} from './sample.ts';

export const HOST_GAP_MS = 10_000;
export const PAGES_PER_STORE = 2;
/** discover.ts: one deadline for a store's fingerprint and search. */
const DISCOVER_DEADLINE_MS = 60_000;

// ---------------------------------------------------------------------------------------------
// Records (one JSON file each; report.ts reads them back).

export interface ProductRecord {
  readonly kind: 'product';
  readonly formatVersion: 1;
  readonly side: Side;
  readonly productId: string;
  readonly country: Country;
  /** The watch's normalised input: what every store was searched for. */
  readonly query: string;
  readonly watchId: number;
  readonly identity: GoldIdentity;
  readonly stores: readonly string[];
}

/**
 * discover.ts's shop gate, named by what decided it: `searched` (is_shop yes);
 * `fingerprint_incomplete` (not yes, and a probe neither answered nor 404ed: discover.ts counts the
 * store's lookup failed); `shop_unconfirmed` (not yes with every probe answered or 404: skipped);
 * `not_fingerprinted` (missing, blocked or cancelled: skipped).
 */
export type StoreGate =
  | 'searched'
  | 'not_fingerprinted'
  | 'shop_unconfirmed'
  | 'fingerprint_incomplete';

/** One request the fetcher answered during a step, with its outcome (refusal reasons included). */
export interface FetchSeen {
  readonly url: string;
  readonly rung: string;
  readonly outcome: FetchOutcome;
  readonly status: number | null;
}
export type SearchState = 'answered' | 'failed' | 'skipped';

export interface StoreRecord {
  readonly kind: 'store';
  readonly formatVersion: 1;
  readonly side: Side;
  readonly productId: string;
  readonly host: string;
  readonly marketPrefix: string;
  readonly position: number;
  readonly query: string;
  readonly fingerprint: {
    readonly kind: string;
    readonly isShop: string | null;
    readonly platform: string | null;
    readonly platformEvidence: string | null;
    readonly ucpCatalogEndpoint: string | null;
    readonly searchAction: string | null;
    readonly openSearchTemplate: string | null;
    readonly probes: readonly { probe: string; outcome: string; reason?: string }[];
  };
  readonly gate: StoreGate;
  readonly search: {
    readonly state: SearchState;
    /** The route that gave the result discover.ts uses; null when no route applied. */
    readonly route: string | null;
    readonly result: string | null;
    readonly outcome: FetchOutcome | null;
    readonly candidates: readonly DirectoryCandidate[];
    /** The first two results, in the route's order: the pages this store's lookup links. */
    readonly taken: readonly DirectoryCandidate[];
  };
  /** Every fetcher answer in this step, in order: why a probe or search stopped. */
  readonly fetches: readonly FetchSeen[];
  readonly exchanges: number;
  readonly startedAt: string;
  readonly ms: number;
}

export interface PageFacts {
  readonly title: string | null;
  readonly brand: string | null;
  readonly mpn: string | null;
  readonly gtin: string | null;
  readonly sku: string | null;
  readonly options: Readonly<Record<string, string>>;
}

export interface VerdictSeen {
  readonly relation: string;
  readonly decidedBy: string;
  readonly differingAttrs: readonly string[];
  readonly decidedAt: string;
}

export interface PageRecord {
  readonly kind: 'page';
  readonly formatVersion: 1;
  readonly side: Side;
  readonly productId: string;
  readonly host: string;
  readonly storePosition: number;
  readonly position: number;
  /** The result's URL as the store gave it. */
  readonly url: string;
  /** The listing's canonical URL; null when the lookup does not link it (not a product link). */
  readonly link: string | null;
  readonly roleAtLookup: string | null;
  /** The lookup's verdict on the search result's own fields (title, brand, identifiers). */
  readonly searchVerdict: VerdictSeen | null;
  /** The check's outcome; null when the page was not read (not linked). */
  readonly check: {
    readonly kind: string;
    readonly reason: string | null;
    readonly cause: string | null;
    readonly why: string | null;
  } | null;
  readonly read: unknown;
  /** What the read page states, as the matcher was given it. */
  readonly facts: PageFacts | null;
  /** The verdict this read recorded (recordReadIdentity); null when the read decided nothing. */
  readonly verdict: VerdictSeen | null;
  /** decideMatch on the same page facts (the rule's name, which the verdict cache does not keep). */
  readonly rule: {
    readonly relation: string;
    readonly rule: string;
    readonly decidedBy: string;
  } | null;
  /** Directly verified: this read's own verdict is `exact`. */
  readonly exact: boolean;
  readonly sweepLog: readonly SweepLogRecord[];
  readonly fetches: readonly FetchSeen[];
  readonly exchanges: number;
  readonly startedAt: string;
  readonly ms: number;
}

// ---------------------------------------------------------------------------------------------
// The wire: the only network the fetcher gets.

interface StepContext {
  readonly productId: string;
  readonly host: string;
  phase: 'fingerprint' | 'search' | 'read';
  exchanges: number;
  stopped: boolean;
  readonly fetches: FetchSeen[];
}

export interface WireEntry {
  readonly seq: number;
  readonly at: string;
  readonly site: string;
  readonly url: string;
  readonly productId: string | null;
  readonly store: string | null;
  readonly phase: string | null;
}

export interface Wire {
  readonly network: HttpNetwork;
  readonly started: () => number;
  readonly capReached: () => boolean;
  readonly step: AsyncLocalStorage<StepContext>;
}

function coded(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

/** Sleeps `ms`, or until the signal aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((done) => {
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      done();
    }
    signal.addEventListener('abort', finish, { once: true });
  });
}

/**
 * Wraps the real network: refuses every host not approved (before any DNS lookup or connection),
 * spaces exchanges with one site `gapMs` apart (start to start, one at a time), refuses every
 * exchange past the cap, logs each exchange as it starts (`wire.jsonl`, counted on resume) and
 * saves its status, headers and body under `wire/`.
 */
export function createWire(options: {
  readonly real: HttpNetwork;
  readonly allowed: ReadonlySet<string>;
  readonly out: string;
  readonly maxRequests: number;
  readonly gapMs: number;
  readonly now: () => number;
}): Wire {
  const { real, allowed, out, maxRequests, gapMs, now } = options;
  const dir = join(out, 'wire');
  mkdirSync(dir, { recursive: true });
  const logFile = join(out, 'wire.jsonl');
  const lastStart = new Map<string, number>();
  let started = 0;
  if (existsSync(logFile)) {
    for (const line of readFileSync(logFile, 'utf8').split('\n')) {
      if (line.trim() === '') continue;
      const entry = JSON.parse(line) as WireEntry;
      started = Math.max(started, entry.seq);
      lastStart.set(entry.site, Math.max(lastStart.get(entry.site) ?? 0, Date.parse(entry.at)));
    }
  }
  let capReached = false;
  const queues = new Map<string, Promise<void>>();
  const step = new AsyncLocalStorage<StepContext>();
  const refuseHost = (host: string): never => {
    appendFileSync(
      join(out, 'refused.jsonl'),
      `${JSON.stringify({ at: new Date(now()).toISOString(), host, step: step.getStore() ?? null })}\n`,
    );
    throw coded(`not an approved host: ${host}`, 'LAB_HOST');
  };
  const network: HttpNetwork = {
    open(context) {
      const net = real.open(context);
      return {
        lookup(host) {
          if (!allowed.has(host.toLowerCase())) refuseHost(host);
          return net.lookup(host);
        },
        async exchange(address, port, url): Promise<TransportResponse> {
          const host = new URL(url).hostname.toLowerCase();
          if (!allowed.has(host)) refuseHost(host);
          const site = siteOf(host);
          const ctx = step.getStore();
          // One exchange with a site at a time, each starting gapMs after the previous one.
          const previous = queues.get(site) ?? Promise.resolve();
          let release!: () => void;
          const mine = new Promise<void>((done) => {
            release = done;
          });
          queues.set(
            site,
            previous.then(() => mine),
          );
          await previous;
          try {
            await pause((lastStart.get(site) ?? 0) + gapMs - now(), context.signal);
            if (context.signal.aborted) throw coded('aborted', 'ABORT_ERR');
            if (started >= maxRequests) {
              capReached = true;
              if (ctx) ctx.stopped = true;
              throw coded('the request cap is reached', 'LAB_REQUEST_CAP');
            }
            started += 1;
            const seq = started;
            const at = now();
            lastStart.set(site, at);
            if (ctx) ctx.exchanges += 1;
            const entry: WireEntry = {
              seq,
              at: new Date(at).toISOString(),
              site,
              url,
              productId: ctx?.productId ?? null,
              store: ctx?.host ?? null,
              phase: ctx?.phase ?? null,
            };
            appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
            const name = String(seq).padStart(6, '0');
            let response: TransportResponse;
            try {
              response = await net.exchange(address, port, url);
            } catch (error) {
              const code = (error as { code?: unknown }).code;
              writeFileSync(
                join(dir, `${name}.json`),
                `${JSON.stringify({ ...entry, ms: now() - at, error: String(code ?? error) }, null, 2)}\n`,
              );
              throw error;
            }
            writeFileSync(
              join(dir, `${name}.json`),
              `${JSON.stringify(
                {
                  ...entry,
                  ms: now() - at,
                  status: response.status,
                  headers: response.headers,
                  location: response.location ?? null,
                },
                null,
                2,
              )}\n`,
            );
            return teeBody(response, join(dir, `${name}.body`));
          } finally {
            release();
          }
        },
      };
    },
  };
  return { network, started: () => started, capReached: () => capReached, step };
}

/** The response with its body copied to `file` as it is read (whole or as far as it was read). */
function teeBody(response: TransportResponse, file: string): TransportResponse {
  const source = response.body;
  if (source === null) return response;
  async function* copy(): AsyncGenerator<Uint8Array> {
    const chunks: Uint8Array[] = [];
    try {
      for await (const chunk of source as AsyncIterable<Uint8Array>) {
        chunks.push(chunk);
        yield chunk;
      }
    } finally {
      writeFileSync(file, Buffer.concat(chunks));
    }
  }
  return { ...response, body: copy() };
}

// ---------------------------------------------------------------------------------------------
// The run.

export interface GateConfig {
  readonly side: Side;
  /** Absolute output directory (git-ignored). */
  readonly out: string;
  readonly sample: SampleFile;
  /** Product ids to run, each on this side of the sample, in this order. */
  readonly products: readonly string[];
  readonly gold: ReadonlyMap<string, GoldProduct>;
  readonly maxRequests: number;
  /** Stores (each a different site) searched or read at once. */
  readonly concurrency: number;
  readonly network: HttpNetwork;
  readonly gapMs?: number;
  readonly now?: () => number;
  readonly signal?: AbortSignal;
  readonly log?: (line: string) => void;
  /** For tests: the fetcher's pacing sleep (a virtual clock). The command line never sets it. */
  readonly sleep?: FetcherDeps['sleep'];
}

export interface GateSummary {
  readonly stopped: 'done' | 'cap' | 'aborted';
  readonly exchanges: number;
  readonly productsDone: number;
}

const write = (file: string, value: unknown) =>
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8')) as T;

/** discover.ts lines 200-207: which fingerprints let the store be searched. */
function gateOf(fp: DirectoryFingerprint): { gate: StoreGate; state: SearchState | null } {
  if (fp.kind !== 'fresh' && fp.kind !== 'cached')
    return { gate: 'not_fingerprinted', state: 'skipped' };
  if (fp.isShop !== 'yes') {
    const incomplete = fp.evidence.probes.some(
      (p) => p.outcome !== 'ok' && p.outcome !== 'not_found',
    );
    return incomplete
      ? { gate: 'fingerprint_incomplete', state: 'failed' }
      : { gate: 'shop_unconfirmed', state: 'skipped' };
  }
  return { gate: 'searched', state: null };
}

async function pool<T>(
  items: readonly T[],
  size: number,
  stop: () => boolean,
  work: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length && !stop()) {
      const item = items[next++] as T;
      await work(item);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(size, items.length)) }, worker));
}

export async function runGate(config: GateConfig): Promise<GateSummary> {
  const now = config.now ?? Date.now;
  const gapMs = config.gapMs ?? HOST_GAP_MS;
  const signal = config.signal ?? new AbortController().signal;
  const log = config.log ?? ((line: string) => console.info(line));
  const { out, sample, side } = config;
  const fronts = new Map(sample.storefronts.map((f) => [f.host, f]));
  const plan = new Map(sample.products.map((p) => [p.id, p]));
  for (const id of config.products) {
    const p = plan.get(id);
    if (p === undefined || p.side !== side)
      throw new Error(`${id} is not a ${side} product of the sample`);
    if (p.stores.length > 4) throw new Error(`${id} has more than four stores`);
  }
  mkdirSync(out, { recursive: true });
  const wire = createWire({
    real: config.network,
    allowed: hostsOf(sample.storefronts),
    out,
    maxRequests: config.maxRequests,
    gapMs,
    now,
  });

  const db: Database = openDatabase(join(out, 'state.db'));
  migrate(db);
  ensureDefaultProfile(db);
  try {
    // The approved storefronts as directory rows, as the country-pack import writes a row
    // (apps/server/src/ops/import-country-pack.ts), with the storefront's host and market prefix.
    const existing = db.orm.select().from(schema.store).all();
    for (const f of sample.storefronts) {
      if (existing.some((s) => s.host === f.host && s.marketPrefix === f.marketPrefix)) continue;
      db.orm
        .insert(schema.store)
        .values({
          host: f.host,
          marketPrefix: f.marketPrefix,
          platform: 'unknown',
          country: f.country,
          baseCurrency: 'unknown',
          isShop: 'unknown',
          trustTier: 'unverified',
          trustReasons: [],
          source: 'import',
          consecutiveErrors: 0,
        })
        .run();
    }
    const storeRowOf = (f: Storefront) => {
      const row = db.orm
        .select()
        .from(schema.store)
        .all()
        .find((s) => s.host === f.host && s.marketPrefix === f.marketPrefix);
      if (row === undefined) throw new Error(`no store row for ${f.host}`);
      return row;
    };

    // apps/server/src/runtime.ts createRuntime: the process's one fetcher. The outer wrapper only
    // notes each answer in the step's record; it changes nothing.
    const jars = new CookieJars();
    const served = fetcherWithSessionDrop(
      createFetcher({
        network: wire.network,
        jars,
        classify: classifyResponse,
        pacing: sqlitePacingStore(db),
        playbook: sqlitePlaybookStore(db),
        robotsMode: () => 'respect',
        now,
        onStoreError: (error) => log(`fetch store: ${String(error)}`),
        ...(config.sleep !== undefined ? { sleep: config.sleep } : {}),
      }),
      jars,
    );
    const fetcher: Fetcher = {
      ...served,
      async get(request) {
        const result = await served.get(request);
        wire.step.getStore()?.fetches.push({
          url: request.url,
          rung: request.rung,
          outcome: result.outcome,
          status: result.response?.status ?? null,
        });
        return result;
      },
    };
    let market: Market = MARKETS.CA;
    const directory = createStoreDirectory({ db, fetcher, now });
    let found: Candidate[] = [];
    const reads = new Map<string, ListingReadResult>();
    const capture: ReadListingFn = async (request, readers, context) => {
      const result = await readListing(request, readers, context);
      reads.set(request.url, result);
      return result;
    };
    const sweepLogs = new Map<string, SweepLogRecord[]>();
    // Each product's own server database (see the header, "One database per product"): its watch,
    // listings, verdicts, checks and observations, and its copy of the store rows.
    const productDatabase = (productId: string) => {
      const pdb = openDatabase(join(out, 'products', `${productId}.db`));
      migrate(pdb);
      ensureDefaultProfile(pdb);
      const watches = createWatchService({
        db: pdb,
        now,
        market: () => market,
        discover: async () => found,
      });
      const sweep: SweepDeps = {
        db: pdb,
        fetcher,
        now,
        market: () => market,
        readListing: capture,
        checkDeadlineMs: CHECK_DEADLINE_MS + gapMs * CHECK_REQUEST_BUDGET,
        logger: (record) => {
          const key = String(record.listingId ?? '');
          sweepLogs.set(key, [...(sweepLogs.get(key) ?? []), record]);
        },
      };
      return { pdb, watches, sweep };
    };
    /**
     * The product's store rows, copied from the run's directory once its stores are fingerprinted
     * (what the directory knows of them, as one store row would hold it in a server). A row already
     * there (a resumed product) is left as its own reads left it.
     */
    const copyStores = (pdb: Database) => {
      for (const row of db.orm.select().from(schema.store).all()) {
        const { id: _id, ...values } = row;
        pdb.orm
          .insert(schema.store)
          .values(values)
          .onConflictDoNothing({ target: [schema.store.host, schema.store.marketPrefix] })
          .run();
      }
    };
    mkdirSync(join(out, 'products'), { recursive: true });

    const stopping = () => signal.aborted || wire.capReached();
    let productsDone = 0;

    for (const productId of config.products) {
      if (stopping()) break;
      const plan_ = plan.get(productId);
      const gold = config.gold.get(productId);
      if (plan_ === undefined || gold === undefined)
        throw new Error(`unknown product ${productId}`);
      market = MARKETS[plan_.country];
      const dir = join(out, 'records', productId);
      mkdirSync(dir, { recursive: true });
      const { pdb, watches, sweep } = productDatabase(productId);
      try {
        // 1. The name watch, saved first (S§2.9). Its normalised input is the query.
        const created = watches.create(DEFAULT_PROFILE_ID, { input: queryOf(gold.identity) });
        const watchId = created.watch.id;
        const watchRow = () => {
          const w = pdb.orm
            .select()
            .from(schema.watch)
            .all()
            .find((r) => r.id === watchId);
          if (w === undefined) throw new Error(`watch ${watchId} is gone`);
          return w;
        };
        const query = watchRow().input;
        write(join(dir, 'product.json'), {
          kind: 'product',
          formatVersion: 1,
          side,
          productId,
          country: plan_.country,
          query,
          watchId,
          identity: gold.identity,
          stores: plan_.stores,
        } satisfies ProductRecord);
        log(`${productId} (${plan_.country}): "${query}" on ${plan_.stores.join(', ')}`);

        // 2. Each store: fingerprint, the shop gate, the in-store search, the first two results.
        const storeFile = (position: number, host: string) =>
          join(dir, `store-${position}-${host}.json`);
        const stores = plan_.stores.map((host, position) => {
          const f = fronts.get(host);
          if (f === undefined) throw new Error(`${host} is not an approved storefront`);
          return { f, position };
        });
        await pool(stores, config.concurrency, stopping, async ({ f, position }) => {
          if (existsSync(storeFile(position, f.host))) return;
          const row = storeRowOf(f);
          const ctx: StepContext = {
            productId,
            host: f.host,
            phase: 'fingerprint',
            exchanges: 0,
            stopped: false,
            fetches: [],
          };
          const t0 = now();
          const record = await wire.step.run(ctx, async (): Promise<StoreRecord | null> => {
            const deadline =
              now() +
              DISCOVER_DEADLINE_MS +
              gapMs * (FINGERPRINT_MAX_REQUESTS + STORE_SEARCH_MAX_REQUESTS);
            const fp = await directory.fingerprint({ storeId: row.id, market, signal, deadline });
            const gate = gateOf(fp);
            const evidence = fp.kind === 'fresh' || fp.kind === 'cached' ? fp.evidence : null;
            let search: StoreRecord['search'] = {
              state: gate.state ?? 'skipped',
              route: null,
              result: null,
              outcome: null,
              candidates: [],
              taken: [],
            };
            if (gate.gate === 'searched' && evidence !== null) {
              ctx.phase = 'search';
              const context = {
                now,
                get: bindReaderGet(fetcher, {
                  pageKind: 'search',
                  deadline,
                  signal,
                  budget: createRequestBudget(STORE_SEARCH_MAX_REQUESTS),
                }),
              };
              const routed = await searchStoreRoutes(
                { origin: `https://${row.host}`, marketPrefix: row.marketPrefix, market, query },
                evidence,
                context,
              );
              const result = routed?.result ?? null;
              const state: SearchState =
                routed === null || result?.kind === 'unsupported'
                  ? 'skipped'
                  : result?.kind === 'results'
                    ? 'answered'
                    : 'failed';
              const candidates = result?.kind === 'results' ? result.candidates : [];
              search = {
                state,
                route: routed?.route ?? null,
                result: result?.kind ?? null,
                outcome: result?.kind === 'fetch_failed' ? result.outcome : null,
                candidates,
                taken: state === 'answered' ? candidates.slice(0, PAGES_PER_STORE) : [],
              };
            }
            if (ctx.stopped || signal.aborted) return null;
            return {
              kind: 'store',
              formatVersion: 1,
              side,
              productId,
              host: f.host,
              marketPrefix: f.marketPrefix,
              position,
              query,
              fingerprint: {
                kind: fp.kind,
                isShop: fp.kind === 'fresh' || fp.kind === 'cached' ? fp.isShop : null,
                platform: evidence?.platform ?? null,
                platformEvidence: evidence?.platformEvidence ?? null,
                ucpCatalogEndpoint: evidence?.ucpCatalogEndpoint ?? null,
                searchAction: evidence?.searchAction ?? null,
                openSearchTemplate: evidence?.openSearchTemplate ?? null,
                probes: evidence?.probes ?? [],
              },
              gate: gate.gate,
              search,
              fetches: ctx.fetches,
              exchanges: ctx.exchanges,
              startedAt: new Date(t0).toISOString(),
              ms: now() - t0,
            };
          });
          if (record === null) {
            // Discarded: the cap or an abort cut it short. The fingerprint it may have cached
            // (incomplete because of that) is put back as it was, so a resumed run is not misled.
            db.exec(
              `update store set fingerprint_json = ${literal(row.fingerprint, true)}, fingerprinted_at = ${literal(row.fingerprintedAt)}, is_shop = ${literal(row.isShop)}, platform = ${literal(row.platform)}, platform_evidence = ${literal(row.platformEvidence)}, trust_reasons_json = ${literal(row.trustReasons, true)} where id = ${Number(row.id)}`,
            );
            log(`  ${f.host}: interrupted after ${ctx.exchanges} exchanges, not recorded`);
            return;
          }
          write(storeFile(position, f.host), record);
          log(
            `  ${f.host}: ${record.gate}, search ${record.search.state}${record.search.route ? ` (${record.search.route})` : ''}, ${record.search.candidates.length} results, ${record.exchanges} exchanges`,
          );
        });
        const storeRecords = stores.map(({ f, position }) =>
          existsSync(storeFile(position, f.host))
            ? readJson<StoreRecord>(storeFile(position, f.host))
            : null,
        );
        if (storeRecords.some((r) => r === null)) break;

        // 3. The watch's lookup, with those results as its discovery source (no network), on the
        // product's own database with the directory's store rows.
        copyStores(pdb);
        if (watchRow().lookupState === 'queued') {
          found = storeRecords.flatMap((r) => (r === null ? [] : r.search.taken));
          await watches.runLookup(watchId, signal);
          found = [];
        }
        const w = watchRow();
        const specFp = specFingerprint(askedOf(w));

        // 4. Each store's pages, in its results' order, through the sweep's check.
        await pool(
          stores.filter((_, i) => (storeRecords[i]?.search.taken.length ?? 0) > 0),
          config.concurrency,
          stopping,
          async ({ f, position }) => {
            const taken = storeRecords[position]?.search.taken ?? [];
            for (const [k, c] of taken.entries()) {
              if (stopping()) return;
              const file = join(dir, `page-${position}-${k}-${f.host}.json`);
              if (existsSync(file)) continue;
              const ctx: StepContext = {
                productId,
                host: f.host,
                phase: 'read',
                exchanges: 0,
                stopped: false,
                fetches: [],
              };
              const t0 = now();
              const record = await wire.step.run(ctx, () =>
                readPage({
                  db: pdb,
                  sweep,
                  reads,
                  sweepLogs,
                  signal,
                  watchId,
                  specFp,
                  candidate: c,
                  now,
                }),
              );
              if (ctx.stopped || signal.aborted) {
                log(
                  `  ${f.host} page ${k}: interrupted after ${ctx.exchanges} exchanges, not recorded`,
                );
                return;
              }
              const full: PageRecord = {
                kind: 'page',
                formatVersion: 1,
                side,
                productId,
                host: f.host,
                storePosition: position,
                position: k,
                url: c.url,
                ...record,
                fetches: ctx.fetches,
                exchanges: ctx.exchanges,
                startedAt: new Date(t0).toISOString(),
                ms: now() - t0,
              };
              write(file, full);
              log(
                `  ${f.host} page ${k}: ${full.check?.kind ?? 'not linked'}${full.check?.reason ? ` (${full.check.reason})` : ''}, verdict ${full.verdict?.relation ?? 'none'}${full.exact ? ' EXACT' : ''}`,
              );
            }
          },
        );
        if (stopping()) break;
        productsDone++;
      } finally {
        pdb.close();
      }
    }
    return {
      stopped: signal.aborted ? 'aborted' : wire.capReached() ? 'cap' : 'done',
      exchanges: wire.started(),
      productsDone,
    };
  } finally {
    db.close();
  }
}

/**
 * An SQL literal for `Database.exec`, which takes no parameters (drizzle-orm's operators are not
 * a lab dependency). `json`: the value is stored as JSON text, as the schema's json columns do.
 */
export function literal(value: unknown, json = false): string {
  if (value === null || value === undefined) return 'NULL';
  if (!json && typeof value === 'number' && Number.isFinite(value)) return String(value);
  const text = json ? JSON.stringify(value) : String(value);
  return `'${text.replaceAll("'", "''")}'`;
}

type PageBody = Omit<
  PageRecord,
  | 'kind'
  | 'formatVersion'
  | 'side'
  | 'productId'
  | 'host'
  | 'storePosition'
  | 'position'
  | 'url'
  | 'fetches'
  | 'exchanges'
  | 'startedAt'
  | 'ms'
>;

const verdictView = (v: {
  relation: string;
  decidedBy: string;
  differingAttrs: readonly string[];
  decidedAt: string;
}): VerdictSeen => ({
  relation: v.relation,
  decidedBy: v.decidedBy,
  differingAttrs: [...v.differingAttrs],
  decidedAt: v.decidedAt,
});

/** One page: find the listing the lookup linked, read it with the sweep's check, take its verdict. */
async function readPage(input: {
  db: Database;
  sweep: SweepDeps;
  reads: Map<string, ListingReadResult>;
  sweepLogs: Map<string, SweepLogRecord[]>;
  signal: AbortSignal;
  watchId: number;
  specFp: string;
  candidate: DirectoryCandidate;
  now: () => number;
}): Promise<PageBody> {
  const { db, watchId, specFp, candidate } = input;
  const normalised = normaliseWatchInput(candidate.url);
  const link = normalised.ok && normalised.kind === 'product' ? normalised.value : null;
  const links = db.orm
    .select()
    .from(schema.watchListing)
    .all()
    .filter((l) => l.watchId === watchId);
  const listings = db.orm.select().from(schema.listing).all();
  const linked = links
    .map((l) => ({ l, listing: listings.find((x) => x.id === l.listingId) }))
    .find((x) => x.listing !== undefined && x.listing.urlCanonical === link);
  const empty: PageBody = {
    link,
    roleAtLookup: null,
    searchVerdict: null,
    check: null,
    read: null,
    facts: null,
    verdict: null,
    rule: null,
    exact: false,
    sweepLog: [],
  };
  if (link === null || linked === undefined || linked.listing === undefined) return empty;
  const listing = linked.listing;
  const storeRow = () => {
    const s = db.orm
      .select()
      .from(schema.store)
      .all()
      .find((x) => x.id === listing.storeId);
    if (s === undefined) throw new Error(`no store for listing ${listing.id}`);
    return s;
  };
  const verdictsOf = (l: typeof listing) => {
    const keys = verdictKeys(l, storeRow());
    const fps = new Set([...keys.equivalent, keys.untitled]);
    return db.orm
      .select()
      .from(schema.matchVerdict)
      .all()
      .filter((v) => v.specFp === specFp && fps.has(v.listingFp))
      .sort((a, b) =>
        a.decidedAt < b.decidedAt ? 1 : a.decidedAt > b.decidedAt ? -1 : b.id - a.id,
      );
  };
  const before = verdictsOf(listing)[0];
  const roleAtLookup = linked.l.role;
  if (roleAtLookup === 'candidate') {
    // The sweep reads only tracked listings; this page is read anyway (see the header).
    db.exec(`update watch_listing set role = 'tracked' where id = ${Number(linked.l.id)}`);
  }
  input.reads.delete(listing.urlCanonical);
  input.sweepLogs.delete(String(listing.id));
  const result: CheckResult = await checkListing(input.sweep, listing.id, {
    force: true,
    signal: input.signal,
  });
  const outcome = result.outcome;
  const check = {
    kind: outcome.kind,
    reason:
      outcome.kind === 'failed'
        ? outcome.reason
        : outcome.kind === 'deferred'
          ? outcome.reason
          : null,
    cause: outcome.kind === 'failed' ? outcome.cause : null,
    why: outcome.kind === 'skipped' ? outcome.why : null,
  };
  const read = input.reads.get(listing.urlCanonical) ?? null;
  const after = db.orm
    .select()
    .from(schema.listing)
    .all()
    .find((x) => x.id === listing.id);
  const checkRow = db.orm
    .select()
    .from(schema.listingCheck)
    .all()
    .find((x) => x.listingId === listing.id);
  let verdict: VerdictSeen | null = null;
  let rule: PageBody['rule'] = null;
  let facts: PageFacts | null = null;
  if (read?.kind === 'read') {
    const r = read.read;
    facts = {
      title: r.title,
      brand: r.identifiers.brand,
      mpn: r.identifiers.mpn,
      gtin: r.identifiers.gtin,
      sku: r.identifiers.sku,
      options: r.variant,
    };
  }
  if (outcome.kind === 'read' && after !== undefined && read?.kind === 'read') {
    const at = checkRow?.lastReadAt ?? null;
    const own = verdictsOf(after).find((v) => at !== null && v.decidedAt === at);
    if (own !== undefined) verdict = verdictView(own);
    // As recordReadIdentity (sweep/identity.ts) gives the page to the matcher; only for the rule's
    // name: the verdict above is the one the server recorded.
    const r = read.read;
    const decision = decideMatch({
      asked: askedOf(watchRowOf(db, watchId)),
      listing: {
        title: r.title === after.urlCanonical ? '' : (r.title ?? ''),
        brand: r.identifiers.brand,
        gtin: r.identifiers.gtin,
        mpn: r.identifiers.mpn,
        variant: Object.keys(r.variant).length ? r.variant : after.variant,
        url: after.urlCanonical,
      },
    });
    rule = { relation: decision.relation, rule: decision.rule, decidedBy: decision.decidedBy };
  }
  return {
    link,
    roleAtLookup,
    searchVerdict: before === undefined ? null : verdictView(before),
    check,
    read: summariseRead(read),
    facts,
    verdict,
    rule,
    exact: verdict?.relation === 'exact',
    sweepLog: input.sweepLogs.get(String(listing.id)) ?? [],
  };
}

function watchRowOf(db: Database, id: number) {
  const w = db.orm
    .select()
    .from(schema.watch)
    .all()
    .find((r) => r.id === id);
  if (w === undefined) throw new Error(`watch ${id} is gone`);
  return w;
}

function summariseRead(result: ListingReadResult | null): unknown {
  if (result === null) return null;
  const methods = result.methods.map((m) => ({
    method: m.method,
    rung: m.rung,
    outcome: m.outcome.kind,
    ...(m.outcome.kind === 'no_read'
      ? { reason: m.outcome.reason, detail: m.outcome.detail, fetch: m.outcome.fetch }
      : {}),
  }));
  if (result.kind === 'read') {
    const r = result.read;
    return {
      kind: 'read',
      method: r.method,
      rung: r.rung,
      title: r.title,
      identifiers: r.identifiers,
      variant: r.variant,
      currency: r.currency,
      sticker: r.sticker,
      availability: r.availability,
      condition: r.condition,
      variants: r.variants ?? null,
      methods,
    };
  }
  return {
    kind: 'failed',
    reason: result.reason,
    detail: result.detail,
    fetch: result.fetch,
    methods,
  };
}

// ---------------------------------------------------------------------------------------------
// The command line: the freeze record, then the run.

export interface Manifest {
  readonly formatVersion: 1;
  readonly side: Side;
  readonly gitHead: string;
  readonly sampleSha256: string;
  readonly createdAt: string;
  readonly invocations: readonly {
    readonly startedAt: string;
    readonly argv: readonly string[];
    readonly dirty: boolean;
    readonly maxRequests: number;
    readonly products: readonly string[];
    readonly finishedAt?: string;
    readonly summary?: GateSummary;
  }[];
}

/** Refuses to resume an output directory frozen under other code or another sample. */
export function checkFreeze(
  existing: Manifest | null,
  current: { side: Side; gitHead: string; sampleSha256: string },
): string | null {
  if (existing === null) return null;
  if (existing.side !== current.side) return `the output directory holds a ${existing.side} run`;
  if (existing.gitHead !== current.gitHead)
    return `frozen at commit ${existing.gitHead}, now at ${current.gitHead}`;
  if (existing.sampleSha256 !== current.sampleSha256)
    return `frozen with sample ${existing.sampleSha256}, now ${current.sampleSha256}`;
  return null;
}

function git(args: string[]): string {
  return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
}

function argValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const side = args[0];
  const outArg = argValue(args, '--out');
  const maxArg = argValue(args, '--max-requests');
  if ((side !== 'dev' && side !== 'held_out') || outArg === undefined || maxArg === undefined) {
    console.error(
      'usage: node lab/directory-gate/run.ts <dev|held_out> --out lab/out/<dir> --max-requests <n> [--products a,b] [--concurrency n] [--expect-commit sha]',
    );
    return 2;
  }
  const out = resolve(outArg);
  const labOut = join(REPO_ROOT, 'lab', 'out');
  const rel = relative(labOut, out);
  if (rel === '' || rel.startsWith('..') || rel.split(sep).includes('..')) {
    console.error(`--out must be a directory under ${labOut} (git-ignored)`);
    return 2;
  }
  const maxRequests = Number(maxArg);
  if (!Number.isInteger(maxRequests) || maxRequests < 1) {
    console.error('--max-requests must be a positive integer');
    return 2;
  }
  const concurrency = Number(argValue(args, '--concurrency') ?? '4');
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4) {
    console.error('--concurrency must be 1 to 4');
    return 2;
  }

  // The frozen sample: the committed file, which must be what the rule gives.
  const sampleText = readFileSync(SAMPLE_FILE, 'utf8');
  const { split, products: gold } = loadGoldInputs();
  if (!sampleMatches(sampleText, buildSample(split, countriesOf(gold)))) {
    console.error(
      'sample.json is not what the rule gives (node lab/directory-gate/sample.ts --check)',
    );
    return 1;
  }
  const sample = JSON.parse(sampleText) as SampleFile;
  const sampleSha256 = sha256Hex(sampleText);
  const sideIds = sample.products.filter((p) => p.side === side).map((p) => p.id);
  const productsArg = argValue(args, '--products');
  const products = productsArg === undefined ? sideIds : productsArg.split(',').filter(Boolean);
  if (products.some((id) => !sideIds.includes(id))) {
    console.error(`--products must name ${side} products of the sample`);
    return 2;
  }

  const gitHead = git(['rev-parse', 'HEAD']);
  const dirty = git(['status', '--porcelain', '--untracked-files=no']) !== '';
  if (side === 'held_out') {
    if (dirty) {
      console.error('the held-out run needs a clean tree: the frozen commit, nothing else');
      return 1;
    }
    if (argValue(args, '--expect-commit') !== gitHead) {
      console.error(`the held-out run needs --expect-commit ${gitHead} (the frozen commit)`);
      return 1;
    }
    if (productsArg !== undefined) {
      console.error('the held-out run is run whole, once');
      return 2;
    }
  }
  mkdirSync(out, { recursive: true });
  const manifestFile = join(out, 'manifest.json');
  const existing = existsSync(manifestFile) ? readJson<Manifest>(manifestFile) : null;
  const refusal = checkFreeze(existing, { side, gitHead, sampleSha256 });
  if (refusal !== null) {
    console.error(`refused: ${refusal}`);
    return 1;
  }
  const startedAt = new Date().toISOString();
  const invocation = { startedAt, argv: process.argv.slice(1), dirty, maxRequests, products };
  const manifest: Manifest = {
    formatVersion: 1,
    side,
    gitHead,
    sampleSha256,
    createdAt: existing?.createdAt ?? startedAt,
    invocations: [...(existing?.invocations ?? []), invocation],
  };
  write(manifestFile, manifest);
  console.info(
    `directory gate, ${side}: ${products.length} products, commit ${gitHead}${dirty ? ' (uncommitted changes)' : ''}, sample ${sampleSha256}`,
  );

  const controller = new AbortController();
  process.once('SIGINT', () => {
    console.info('interrupted: stopping after the steps in flight');
    controller.abort();
  });
  const summary = await runGate({
    side,
    out,
    sample,
    products,
    gold,
    maxRequests,
    concurrency,
    network: createHttpNetwork(),
    signal: controller.signal,
  });
  write(manifestFile, {
    ...manifest,
    invocations: [
      ...manifest.invocations.slice(0, -1),
      { ...invocation, finishedAt: new Date().toISOString(), summary },
    ],
  } satisfies Manifest);
  console.info(
    `stopped: ${summary.stopped}; exchanges on the wire (whole directory): ${summary.exchanges}; products finished this run: ${summary.productsDone}`,
  );
  return 0;
}

if (import.meta.main) process.exit(await main());
