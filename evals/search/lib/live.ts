// One live search through the server's own composition root (createRuntime), in this process, as
// scripts/search-model-smoke.ts runs one: the real fetcher, Catalog, web search, directory, model
// steps and run recorder, and none of the HTTP routes. Contacts stores, the Catalog, the search
// engines and the model provider.
//
// Every search starts from the same state, that of a fresh install with its endpoints saved: its
// own database (a copy of a template) and its own runtime (cookies, the Catalog's cache). So a
// trial never reads what an earlier one learnt. What protects others is carried from search to
// search, and from run to run in a file: per-host pacing, host back-offs, and the search engines'
// token buckets.
//
// Nothing in the server is changed or patched. Two of its own injection points are used: the
// endpoint service's `fetch`, to keep a copy of each model request body (never a header), and the
// runtime's `network`, to count the exchanges with stores and to keep what they answered (pages.ts).
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLlmService } from '../../../apps/server/src/llm/index.ts';
import { stepsNotRecordedOf } from '../../../apps/server/src/runs/index.ts';
import { createRuntime } from '../../../apps/server/src/runtime.ts';
import { createSecretBox, loadOrCreateKey } from '../../../apps/server/src/secrets/index.ts';
import {
  type Database,
  ensureDefaultProfile,
  migrate,
  openDatabase,
  schema,
} from '../../../packages/db/src/index.ts';
import { createHttpNetwork, type HttpNetwork } from '../../../packages/fetch/src/index.ts';
import { costFromPrices, EndpointKey } from '../../../packages/llm/src/index.ts';
import {
  BUCKET_REFILL_MS,
  coverageEngineId,
  DEFAULT_BUCKET_POLICY,
  engineKey,
  refillBucket,
  SEARXNG_DEFAULT_ENGINES,
} from '../../../packages/sources/src/index.ts';
import { enforcesCap, type Planned, UsageError } from './options.ts';
import { type KeptPages, keepPages, type Observed, recordAnswers } from './pages.ts';
import { type Entry, RECORD_VERSION, runFromRows, storeReads, toEntry } from './record.ts';
import { writeChecked } from './secret.ts';

/** The runtime's id for a SearXNG that is not the compose add-on's own address. */
const PROVIDER = 'searxng-external';
const ENGINES = SEARXNG_DEFAULT_ENGINES.map((e) => engineKey(PROVIDER, e));
/** A search asks two web queries (S§5.6 step 2), each of every engine. */
const TOKENS_PER_SEARCH = 2;
/** Held against the spend cap for one endpoint probe before it runs; a recorded one cost under 0.001. */
export const PROBE_RESERVE_NANOS = 10_000_000;

type Rows<T extends { $inferSelect: unknown }> = T['$inferSelect'][];
/** What is carried between searches so that other people's servers are not asked faster. */
interface Politeness {
  hosts: Rows<typeof schema.hostPacing>;
  engines: Rows<typeof schema.searchEngineBucket>;
  backoffs: Rows<typeof schema.hostAccess>;
}

export interface LiveOptions {
  readonly runId: string;
  readonly model: string | null;
  readonly keyText: string | null;
  /** The key no file may hold; the environment may have one although no model is asked. */
  readonly guardKey: string | null;
  readonly searxngUrl: string | null;
  readonly keepQueryCache: boolean;
  readonly cancelAfterMs: number | null;
  readonly allowUnknownCost: boolean;
  /** Kept across runs: the buckets are this machine's, not one run's. */
  readonly politenessFile: string;
  readonly say: (line: string) => void;
  /** For tests: a scripted network in place of the real one. */
  readonly network?: HttpNetwork;
}

/** A search's line for searches.jsonl, and what the stores answered; null when that was not kept. */
export interface Searched {
  readonly entry: Entry;
  readonly pages: KeptPages | null;
}

export interface Live {
  /** What each endpoint probe cost, in nano-dollars; null where that is not known. */
  readonly probeCosts: readonly (number | null)[];
  /**
   * Milliseconds until every engine has the tokens one search takes; 0 now. An engine that refused
   * is not waited for: the search goes without it, as an install's would, and the record says so.
   */
  engineWaitMs(): number;
  /** Never rejects for what a search did: one with no valid record gives an `unrecordable` entry. */
  search(planned: Planned): Promise<Searched>;
  /** Deletes the temporary folder, the endpoints' encrypted key and its box key with it. */
  close(): void;
}

const iso = (ms: number) => new Date(ms).toISOString();

export async function openLive(options: LiveOptions): Promise<Live> {
  const key = options.keyText === null ? null : new EndpointKey(options.keyText);
  const clean = (text: string) => (key === null ? text : key.scrub(text));
  const say = (line: string) => options.say(clean(line));
  // Owner-only: the template holds the key, encrypted with the box key beside it.
  const dir = mkdtempSync(join(tmpdir(), 'dasher-search-eval-'));
  chmodSync(dir, 0o700);
  const close = () => rmSync(dir, { recursive: true, force: true });

  let polite: Politeness = existsSync(options.politenessFile)
    ? (JSON.parse(readFileSync(options.politenessFile, 'utf8')) as Politeness)
    : { hosts: [], engines: [], backoffs: [] };
  let cache: Rows<typeof schema.searchQueryCache> = [];

  let wire: { at: string; body: unknown }[] = [];
  const tapped = (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
    if (init?.method === 'POST' && typeof init.body === 'string') {
      const path = new URL(url).pathname;
      if (path.endsWith('/messages') || path.endsWith('/chat/completions')) {
        wire.push({ at: iso(Date.now()), body: JSON.parse(clean(init.body)) });
      }
    }
    return globalThis.fetch(input, init);
  };
  const llmOf = (db: Database, secrets: ReturnType<typeof createSecretBox>) =>
    createLlmService({ db, secrets, now: Date.now, fetch: tapped, log: (l) => say(`llm: ${l}`) });

  const probeCosts: (number | null)[] = [];
  const secrets = createSecretBox(loadOrCreateKey({ dataDir: dir }).key);
  const template = openDatabase(join(dir, 'template.db'));
  try {
    migrate(template);
    ensureDefaultProfile(template);
    if (options.model !== null && options.keyText !== null) {
      const llm = llmOf(template, secrets);
      for (const role of ['planner', 'judge'] as const) {
        const saved = await llm.create(
          {
            name: `search eval ${role}`,
            model: options.model,
            role,
            wire: 'anthropic_messages',
            key: options.keyText,
            replace: true,
          },
          AbortSignal.timeout(90_000),
        );
        const { probe } = saved;
        const prices = llm.forRole(role)?.prices ?? null;
        const usage = probe.ok ? probe.spend.usage : null;
        const cost = usage === null || prices === null ? null : costFromPrices(usage, prices);
        probeCosts.push(
          cost === null || cost.source === 'none' || cost.currency !== 'USD'
            ? null
            : cost.amountNanos,
        );
        if (!probe.ok) throw new Error(`the ${role} endpoint's probe failed: ${probe.reason}`);
        if (!enforcesCap(prices) && !options.allowUnknownCost) {
          throw new UsageError(
            `the price of ${options.model} could not be read, so no money cap would be enforced: set it, or --allow-unknown-cost`,
          );
        }
      }
    }
  } catch (error) {
    template.close();
    close();
    throw error;
  }

  /** The rows an earlier search left, put into this one's database. */
  function carryIn(db: Database): void {
    const now = iso(Date.now());
    const live = polite.backoffs.filter((r) => r.backoffUntil !== null && r.backoffUntil > now);
    if (polite.hosts.length > 0) db.orm.insert(schema.hostPacing).values(polite.hosts).run();
    if (polite.engines.length > 0) {
      db.orm.insert(schema.searchEngineBucket).values(polite.engines).run();
    }
    if (live.length > 0) db.orm.insert(schema.hostAccess).values(live).run();
    if (options.keepQueryCache && cache.length > 0) {
      db.orm.insert(schema.searchQueryCache).values(cache).run();
    }
  }
  function carryOut(db: Database): void {
    polite = {
      hosts: db.orm.select().from(schema.hostPacing).all(),
      engines: db.orm.select().from(schema.searchEngineBucket).all(),
      backoffs: db.orm
        .select()
        .from(schema.hostAccess)
        .all()
        .filter((r) => r.backoffUntil !== null),
    };
    if (options.keepQueryCache) cache = db.orm.select().from(schema.searchQueryCache).all();
    writeChecked(options.politenessFile, `${JSON.stringify(polite)}\n`, options.guardKey);
  }

  /** What the stores answered, with every stored price tied to its answers. Never rejects. */
  async function pagesOf(
    { key: recordKey, query }: Planned,
    db: Database,
    asked: Parameters<typeof keepPages>[2],
  ): Promise<KeptPages | null> {
    try {
      const listings = db.orm.select().from(schema.listing).all();
      const stores = db.orm.select().from(schema.store).all();
      const rows = db.orm
        .select()
        .from(schema.priceObservation)
        .all()
        .map((o): Observed => {
          const listing = listings.find((l) => l.id === o.listingId);
          const store = stores.find((s) => s.id === listing?.storeId);
          return {
            ...o,
            observationId: o.id,
            url: listing?.urlCanonical ?? '',
            // As the product's own hints read for a store it saved in this search (`readHints`).
            store:
              store === undefined
                ? null
                : {
                    platform: store.platform,
                    marketPrefix: store.marketPrefix,
                    country: store.country,
                    baseCurrency: 'unknown',
                    locale: null,
                  },
          };
        });
      const search = { runId: options.runId, key: recordKey, market: query.market };
      return await keepPages(search, rows, asked);
    } catch (error) {
      say(
        `${recordKey}: its pages were not kept: ${error instanceof Error ? error.name : 'error'}`,
      );
      return null;
    }
  }

  let n = 0;
  async function search(planned: Planned): Promise<Searched> {
    const { key: recordKey, query, trial } = planned;
    let wallMs: number | null = null;
    let raw: Record<string, unknown> = {};
    const entry = (failure: string | null = null) =>
      toEntry(
        planned,
        { runId: options.runId, at: iso(Date.now()), wallMs },
        failure === null ? raw : { ...raw, wire },
        clean,
        failure,
      );
    n += 1;
    const file = join(dir, `search-${n}.db`);
    const requests = { store: 0, catalog: 0, hosts: new Set<string>() };
    const recorder = recordAnswers(
      options.network ?? createHttpNetwork({ now: Date.now }),
      Date.now,
    );
    const network: HttpNetwork = {
      open(context) {
        const net = recorder.network.open(context);
        return {
          lookup: (host) => net.lookup(host),
          exchange(address, port, url) {
            if (context.globalCatalogSearch !== undefined) requests.catalog += 1;
            else {
              requests.store += 1;
              requests.hosts.add(new URL(url).hostname);
            }
            return net.exchange(address, port, url);
          },
        };
      },
    };
    wire = [];
    let db: Database | null = null;
    let runtime: ReturnType<typeof createRuntime> | null = null;
    try {
      template.backupTo(file);
      db = openDatabase(file);
      const llm = options.model === null ? null : llmOf(db, secrets);
      carryIn(db);
      runtime = createRuntime({
        db,
        dataDir: dir,
        secrets,
        market: () => query.market,
        robotsMode: () => 'ignore',
        network,
        search: {
          searxngUrl: options.searxngUrl,
          ...(llm === null ? {} : { endpointFor: (role) => llm.forRole(role) }),
        },
        onError: (error, context) =>
          say(`${context}: ${error instanceof Error ? error.name : 'error'}`),
      });
      const service = runtime.search;
      const startedAt = iso(Date.now());
      const t0 = performance.now();
      const started = service.start({ input: query.query, origin: 'user' });
      if (!started.ok) throw new Error(`${recordKey} was not started: ${started.code}`);
      const id = started.searchRunId;
      const timer =
        options.cancelAfterMs === null
          ? null
          : setTimeout(() => service.cancel(id), options.cancelAfterMs);
      await service.settled(id);
      wallMs = performance.now() - t0;
      if (timer !== null) clearTimeout(timer);
      const view = service.get(id);
      if (view === null) throw new Error(`${recordKey} left no search`);

      raw = { status: view.status, result: view.result, coverage: view.coverage };
      const events = db.orm
        .select()
        .from(schema.searchEvent)
        .all()
        .sort((a, b) => a.seq - b.seq);
      const runId = db.orm
        .select()
        .from(schema.searchRun)
        .all()
        .find((r) => r.id === id)?.runId;
      const runRow = db.orm
        .select()
        .from(schema.run)
        .all()
        .find((r) => r.id === runId);
      const steps = db.orm
        .select()
        .from(schema.runStep)
        .all()
        .filter((s) => s.runId === runId)
        .sort((a, b) => a.index - b.index);
      const listings = new Map(
        db.orm
          .select()
          .from(schema.listing)
          .all()
          .map((l) => [l.id, l]),
      );
      raw = {
        formatVersion: RECORD_VERSION,
        kind: 'search',
        runId: options.runId,
        key: recordKey,
        queryId: query.id,
        productId: query.productId,
        category: query.category,
        split: query.split,
        home: query.home,
        market: query.market,
        trial,
        query: query.query,
        startedAt,
        endedAt: view.endedAt ?? iso(Date.now()),
        wallMs,
        status: view.status,
        cancelRequestedAt: view.cancelRequestedAt,
        result: view.result,
        intent: view.intent,
        coverage: view.coverage,
        expectedSources: [
          'catalog',
          ...(options.searxngUrl === null
            ? []
            : ENGINES.map((e) => `web_search:${coverageEngineId(e)}`)),
        ],
        listings: db.orm
          .select()
          .from(schema.priceObservation)
          .all()
          .map((o) => ({
            listingId: o.listingId,
            observationId: o.id,
            url: listings.get(o.listingId)?.urlCanonical ?? '',
            title: listings.get(o.listingId)?.title ?? '',
            currency: o.currency,
            readMethod: o.readPath,
          })),
        events: events.map((e) => {
          const block = e.payload.block as { type?: string; host?: string } | undefined;
          return {
            seq: e.seq,
            event: e.event,
            block: block?.type ?? null,
            host: block?.host ?? null,
            at: e.createdAt,
          };
        }),
        reads: storeReads(events),
        run:
          runRow === undefined
            ? null
            : runFromRows(runRow, steps, stepsNotRecordedOf(runRow)?.count ?? 0),
        wire,
        requests: {
          store: requests.store,
          storeHosts: requests.hosts.size,
          catalog: requests.catalog,
        },
      };
      return { entry: entry(), pages: await pagesOf(planned, db, recorder.asked) };
    } catch (error) {
      const failure = error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error';
      return { entry: entry(failure), pages: null };
    } finally {
      // The entry stands whatever the clean-up does; `carryOut` keeps the pacing in memory first.
      const step = async (name: string, work: () => unknown) => {
        try {
          await work();
        } catch (error) {
          say(`${recordKey}: ${name}: ${error instanceof Error ? error.name : 'error'}`);
        }
      };
      const used = db;
      await step('stop', () => runtime?.stop());
      if (used !== null) {
        await step('politeness', () => carryOut(used));
        await step('close', () => used.close());
      }
      for (const suffix of ['', '-wal', '-shm']) rmSync(`${file}${suffix}`, { force: true });
    }
  }

  return {
    probeCosts,
    engineWaitMs() {
      if (options.searxngUrl === null) return 0;
      const now = Date.now();
      return Math.max(
        0,
        ...ENGINES.map((engine) => {
          const row = polite.engines.find((r) => r.engine === engine);
          if (row === undefined) return 0;
          const bucket = refillBucket(
            {
              tokens: row.tokens,
              refilledAt: Date.parse(row.refilledAt),
              backoffUntil: row.backoffUntil === null ? null : Date.parse(row.backoffUntil),
            },
            now,
            DEFAULT_BUCKET_POLICY,
          );
          const missing = TOKENS_PER_SEARCH - bucket.tokens;
          return missing <= 0 ? 0 : bucket.refilledAt + missing * BUCKET_REFILL_MS - now;
        }),
      );
    },
    search,
    close() {
      template.close();
      close();
    },
  };
}
