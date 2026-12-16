// One fast search, rules only (S§5.6, P2-6a2), after its row was saved:
//   intent (stage 1) → fan out in parallel (stage 2: the Catalog, two web searches, the
//   directory's shops) → candidates (stage 3) → reads with the HTTP reader ladder (stage 4) →
//   tiers 1-2 (stage 5) → rank and group in code (stage 6) → saved result and `end`.
// Every arm and every read gets the run's one AbortSignal and deadline and is raced against them,
// so nothing holds the run past the cut. Each read's result is fed to the coverage record the
// moment it arrives, so the cut never loses one; at the cut, the arms' last accounting runs, then
// `run_cut`. Reads start as soon as an arm names a candidate, at most `readsPerSearch` at once.
// Each arm catches its own failure: the run goes on without it, the source attempted and not
// completed, and one log record with a code says so.
//
// What the coverage record calls completed (S§2.8): a store is completed only when something it
// was asked answered (a read that ended in an observation, or a page that answered with no usable
// price, or its own search's results) and nothing it was asked failed; a read that failed on the
// network is not, nor one that timed out (timed out), nor a walled one (walled). A directory shop
// whose search was skipped was not asked: enabled, not attempted, unless a read was made there.
//
// A listing a watch follows (store.ts `followedListing`: any role, a watch not archived) is the
// sweep's alone (S§5.8), so its alert rules decide on the sweep's reads only: the search makes no
// request and no write for it. Its entry is the listing's latest observation when that is priced
// and at most FOLLOWED_MAX_AGE_MS old (verified, with that observation's id, values and time),
// else found and not verified; what tiers 1-2 compare is what the listing's rows hold. Its store
// was not asked by this run, but the coverage fold counts a listing only under a source attempted,
// so the store is recorded attempted and completed: for a followed listing the answer is the
// sweep's latest read.
//
// Catalog-derived, as this module reads the term (S§5.3): any value taken from a Catalog answer
// (a lead's title, seller, identifiers, options, price hint, links, attribution, id). The line in
// code: a lead gives the pipeline its `readUrl` (attribution already off) and that URL's host, in
// memory, and nothing else is read from it; its progress block shows only the shop's origin; a
// row, a candidate or a verdict exists for it only when the shop's own page answered that URL with
// an observation (`saveRead`), or the sweep's own observation stands for it (a followed listing),
// and every field shown or stored is that observation's. The coverage record counts the Catalog's
// leads, as S§4.2 says it does: counts are the pipeline's facts, not payload. No log record carries
// a URL, a title or an error's message (log.ts).
import {
  CANDIDATE_HOSTS,
  CANDIDATE_LINKS_PER_HOST,
  type CandidateDropReason,
  type CoverageEvent,
  type CoverageSourceRef,
  coverageRecord,
  currencyForCountry,
  decideMatch,
  feedCoverage,
  type KnownStore,
  listingKey,
  normaliseWatchInput,
  pickCandidates,
  type RankListing,
  rankResult,
  regionalListingUrl,
  type SearchHit,
  type SearchInputDecision,
  type SearchResult,
  type Storefront,
  startCoverage,
} from '@agentic-dasher/core';
import type { Database } from '@agentic-dasher/db';
import {
  bindReaderGet,
  createRequestBudget,
  type Fetcher,
  TIMEOUT_CODE,
} from '@agentic-dasher/fetch';
import {
  type CoverageRecord,
  type CoverageSource,
  ListingReadIdentifiers,
  MATCH_RELATIONS,
  type MatchRelation,
  type SearchIntent,
  StreamBlock,
  type SummarySegment,
} from '@agentic-dasher/shared';
import {
  amazonStorefront,
  catalogCoverageSource,
  coverageEngineId,
  type EndpointReader,
  type EngineReport,
  type ListingRead,
  type ListingReadResult,
  type Market,
  type SteeringMemory,
  type WebSearch,
} from '@agentic-dasher/sources';
import type { Timers } from '../scheduler/time.ts';
import type { ReadListingFn } from '../sweep/check.ts';
import { CHECK_REQUEST_BUDGET } from '../sweep/policy.ts';
import { CUT, type Deadline } from './deadline.ts';
import type { EventLog } from './events.ts';
import { plannedIntent, readIntent, typedIntent, webQueries } from './intent.ts';
import { errorName } from './log.ts';
import {
  type FollowedListing,
  followedListing,
  readHints,
  type SavedRead,
  type SaveOutcome,
  saveRead,
  storefrontOf,
  updateOpenRun,
} from './store.ts';
import {
  CATALOG_SEARCH_LIMIT,
  type CatalogDeps,
  type DirectorySearch,
  type DirectoryStore,
  FOLLOWED_MAX_AGE_MS,
  type ModelSteps,
  type SearchLogRecord,
  STORE_SEARCH_LINKS,
  type StoredResult,
} from './types.ts';

/** The web search and the Catalog end this much before the run, so their own report arrives. */
const REPORT_MARGIN_MS = 1_000;
/** S§5.9 Wave 1 marketplace adapters: not built yet, so never asked (shown so). */
const MARKETPLACES_NOT_BUILT = [
  'kijiji',
  'craigslist',
  'offerup',
  'marktplaats',
  'kleinanzeigen',
  'gumtree',
  'subito',
];
const AMAZON_COUNTRIES = ['CA', 'US', 'DE', 'GB', 'FR', 'IT', 'ES', 'JP', 'AU', 'NL'];
const CATALOG: CoverageSourceRef = { kind: 'catalog' };
/** A web search whose report never came: surfaced as one engine that did not answer. */
const UNREPORTED: CoverageSourceRef = { kind: 'web_search', engine: 'web-search' };

export interface PipelineDeps {
  readonly db: Database;
  readonly now: () => number;
  readonly timers: Timers;
  readonly webSearch: WebSearch | null;
  readonly catalog: CatalogDeps | null;
  readonly directory: DirectorySearch | null;
  readonly readListing: ReadListingFn;
  readonly endpointReaders: readonly EndpointReader[];
  readonly models: ModelSteps;
  readonly readsPerSearch: number;
  readonly steering: SteeringMemory;
  readonly log: (record: SearchLogRecord) => void;
}

export interface RunInput {
  readonly id: number;
  readonly market: Market;
  readonly input: Extract<SearchInputDecision, { ok: true }>;
  readonly deadline: Deadline;
  /** The run's guarded fetcher (deadline.ts `guardFetcher`). */
  readonly fetcher: Fetcher;
  readonly events: EventLog;
}

export interface RunOutcome {
  readonly status: 'completed' | 'cancelled' | 'failed';
  readonly intent: SearchIntent | null;
  readonly coverage: CoverageRecord;
  readonly result: StoredResult;
}

/** What a listing's page stated that tiers 1-2 compare: a fresh read's, or a followed row's. */
interface PageFacts {
  readonly title: string | null;
  readonly identifiers: {
    readonly brand: string | null;
    readonly mpn: string | null;
    readonly gtin: string | null;
  };
  readonly variant: Readonly<Record<string, string>>;
}

/** A listing to read, under every source that named it (S§5.3 listing key). */
interface Entry {
  readonly link: string;
  readonly host: string;
  readonly key: string;
  readonly origins: CoverageSourceRef[];
  /** Named by the Catalog alone: its progress block shows the shop's origin only. */
  catalogOnly: boolean;
  state: 'queued' | 'reading' | 'verified' | 'unpriced' | 'cut';
  page: PageFacts | null;
  saved: SavedRead | null;
  done: Promise<void>;
}

/** What one store was asked in this run, and what came of it (the completed rule above). */
interface HostState {
  storeId: number | null;
  /** Reads in flight. */
  inFlight: number;
  /** Its own search (the directory's) not settled. */
  searching: boolean;
  answered: boolean;
  failed: boolean;
}

function pageOfRead(read: ListingRead): PageFacts {
  return {
    title: read.title,
    identifiers: {
      brand: read.identifiers.brand,
      mpn: read.identifiers.mpn,
      gtin: read.identifiers.gtin,
    },
    variant: read.variant,
  };
}

/**
 * What a followed listing's rows hold of its page: its stored title (none when it is the URL, as
 * `saveRead` stores a page with no title), the brand, MPN and GTIN its reads stated (migration
 * 0009, null where none is stored), and its stored variant options.
 */
function pageOfRows(f: FollowedListing): PageFacts {
  const ids = ListingReadIdentifiers.safeParse(f.listing.identifiers);
  return {
    title: f.listing.title === f.listing.urlCanonical ? null : f.listing.title,
    identifiers: {
      brand: ids.success ? ids.data.brand : null,
      mpn: ids.success ? ids.data.mpn : null,
      gtin: ids.success ? ids.data.gtin : null,
    },
    variant: f.listing.variant,
  };
}

/** Amazon's regional storefronts (S§2.3), for `regionalListingUrl`; the link's own first. */
function amazonStorefronts(host: string): readonly [Storefront, ...Storefront[]] | null {
  const fronts: Storefront[] = [];
  for (const country of AMAZON_COUNTRIES) {
    const origin = amazonStorefront(country);
    const currency = currencyForCountry(country);
    if (origin !== null && currency !== null) {
      fronts.push({ host: new URL(origin).hostname.replace(/^www\./, ''), country, currency });
    }
  }
  const own = fronts.find((f) => f.host === host);
  if (own === undefined) return null;
  return [own, ...fronts.filter((f) => f !== own)];
}

function regional(url: string, market: Market): string {
  const host = URL.parse(url)
    ?.hostname.toLowerCase()
    .replace(/^www\./, '');
  const storefronts = host === undefined ? null : amazonStorefronts(host);
  if (storefronts === null) return url;
  const moved = regionalListingUrl({ url, market, storefronts, listingId: 'amazon_asin' });
  return moved.kind === 'rewritten' ? moved.url : url;
}

function link(raw: string): string | null {
  const n = normaliseWatchInput(raw);
  return n.ok && n.kind === 'product' ? n.value : null;
}

/** A small FIFO limiter: at most `limit` tasks at once; none starts once the run is cut. */
function limiter(limit: number, cut: () => boolean, signal: AbortSignal) {
  let active = 0;
  const waiting: (() => Promise<void>)[] = [];
  const idle: (() => void)[] = [];
  const pump = () => {
    if (cut()) waiting.length = 0;
    while (active < limit && waiting.length > 0) {
      const task = waiting.shift() as () => Promise<void>;
      active += 1;
      void task().finally(() => {
        active -= 1;
        pump();
      });
    }
    if (active === 0 && waiting.length === 0) for (const resolve of idle.splice(0)) resolve();
  };
  signal.addEventListener('abort', pump);
  return {
    push(task: () => Promise<void>) {
      waiting.push(task);
      pump();
    },
    idle: () =>
      new Promise<void>((resolve) => {
        idle.push(resolve);
        pump();
      }),
  };
}

export async function runPipeline(deps: PipelineDeps, run: RunInput): Promise<RunOutcome> {
  const { db, now, log } = deps;
  const { id, market, deadline, events, fetcher } = run;
  const searchRunId = id;
  const cutNow = () => deadline.cut() !== null;

  // The coverage record, fed as things happen (packages/core search/coverage.ts).
  let state = startCoverage();
  const feed = (event: CoverageEvent) => {
    const fed = feedCoverage(state, event);
    if (fed.ok) state = fed.state;
    else if (fed.refusal.code !== 'after_cut') {
      log({ level: 'warn', event: 'coverage_refused', searchRunId, code: fed.refusal.code });
    }
  };
  const attempt = (source: CoverageSourceRef) => {
    feed({ type: 'source_enabled', source });
    feed({ type: 'source_attempted', source });
  };
  const beforeCut: (() => void)[] = [];
  /** Every store this run asked something, or whose search it started (host → state). */
  const hosts = new Map<string, HostState>();
  const hostOf = (host: string, storeId: number | null): HostState => {
    let h = hosts.get(host);
    if (h === undefined) {
      h = { storeId, inFlight: 0, searching: false, answered: false, failed: false };
      hosts.set(host, h);
    } else if (h.storeId === null) h.storeId = storeId;
    return h;
  };
  const storeRef = (host: string, storeId: number | null): CoverageSourceRef => ({
    kind: 'store',
    host,
    storeId,
  });

  const entries = new Map<string, Entry>();
  const queue = limiter(deps.readsPerSearch, cutNow, deadline.signal);

  const listingEvent = (source: CoverageSourceRef, key: string, verified: boolean) =>
    feed({ type: verified ? 'listing_verified' : 'listing_unpriced', source, listingKey: key });

  const money = (o: SavedRead['observation'], amount: number | null) =>
    amount !== null && o.currency !== 'unknown'
      ? { amountMinor: amount, currency: o.currency }
      : null;

  /** The candidate block of a listing with an observation: its row's facts, as a read gives them. */
  function candidateBlock(e: Entry, saved: SavedRead): void {
    const o = saved.observation;
    events.block({
      type: 'candidate',
      listingId: saved.listingId,
      storeId: saved.storeId,
      host: saved.host,
      url: e.link,
      title: saved.title.slice(0, 500),
      condition: saved.condition,
      trustTier: saved.trustTier,
      observation: {
        id: o.id,
        observedAt: o.observedAt,
        itemPrice: money(o, o.effective),
        landed: money(o, o.landed),
        taxIncluded: o.taxIncluded,
        readPath: o.readPath,
        rung: o.rung,
      },
    });
  }

  /**
   * A listing a watch follows: no request, no write. Its latest observation stands when priced and
   * at most FOLLOWED_MAX_AGE_MS old; otherwise the entry is found, not verified. `blockId` is the
   * progress block of a read already started (the watch came while it was in flight), else null.
   */
  function settleFollowed(e: Entry, f: FollowedListing, blockId: number | null): void {
    const o = f.latest;
    const fresh =
      o !== null &&
      o.sticker !== null &&
      o.currency !== 'unknown' &&
      now() - Date.parse(o.observedAt) <= FOLLOWED_MAX_AGE_MS;
    e.page = pageOfRows(f);
    e.saved =
      fresh && o !== null
        ? {
            listingId: f.listing.id,
            storeId: f.store.id,
            host: f.store.host,
            trustTier: f.store.trustTier,
            condition: f.listing.condition,
            title: f.listing.title,
            observation: {
              id: o.id,
              observedAt: o.observedAt,
              currency: o.currency,
              effective: o.effective,
              landed: o.landed,
              availability: o.availability,
              sticker: o.sticker,
              taxIncluded: o.taxIncluded,
              readPath: o.readPath,
              rung: o.rung,
            },
          }
        : null;
    e.state = e.saved !== null ? 'verified' : 'unpriced';
    const saved = e.saved;
    const price = saved !== null ? money(saved.observation, saved.observation.sticker) : null;
    const values = {
      state: saved !== null ? ('priced' as const) : ('no_price' as const),
      storeId: f.store.id,
      observationId: saved?.observation.id ?? null,
      price,
      wallVendor: null,
    };
    if (blockId === null) {
      events.block({
        type: 'store_read',
        host: e.host,
        url: e.catalogOnly ? `https://${e.host}/` : e.link,
        ...values,
      });
    } else {
      events.patch(
        blockId,
        Object.entries(values).map(([key, value]) => ({
          op: 'replace' as const,
          path: `/${key}`,
          value,
        })),
      );
    }
    const at = storeRef(e.host, f.store.id);
    for (const source of [at, ...e.origins]) listingEvent(source, e.key, saved !== null);
    if (saved !== null) candidateBlock(e, saved);
  }

  async function readOne(e: Entry): Promise<void> {
    if (cutNow()) return;
    e.state = 'reading';
    // Followed by a watch: the sweep's alone. Its store is not asked (see the header).
    const followed = followedListing(db, e.link);
    if (followed !== null) {
      const h = hostOf(e.host, followed.store.id);
      attempt(storeRef(e.host, followed.store.id));
      h.answered = true;
      settleFollowed(e, followed, null);
      return;
    }
    const hints = readHints(db, e.link);
    const h = hostOf(e.host, hints.storeId);
    attempt(storeRef(e.host, h.storeId));
    h.inFlight += 1;
    const shownUrl = e.catalogOnly ? `https://${e.host}/` : e.link;
    const blockId = events.block({
      type: 'store_read',
      state: 'reading',
      host: e.host,
      storeId: hints.storeId,
      url: shownUrl,
      observationId: null,
      price: null,
      wallVendor: null,
    });
    const context = {
      get: bindReaderGet(fetcher, {
        pageKind: 'product',
        deadline: deadline.at,
        signal: deadline.signal,
        budget: createRequestBudget(CHECK_REQUEST_BUDGET),
      }),
      now,
      steering: deps.steering,
    };
    const { storeId: _, ...request } = hints;
    let result: ListingReadResult | typeof CUT | null;
    try {
      result = await deadline.race(
        deps.readListing({ url: e.link, market, ...request }, deps.endpointReaders, context),
      );
    } catch (error) {
      log({ level: 'warn', event: 'reader_error', searchRunId, error: errorName(error) });
      result = null;
    }
    if (result === CUT) {
      // Left in flight: the store is attempted and not completed, so the cut times it out.
      e.state = 'cut';
      return;
    }
    h.inFlight -= 1;
    let saved: SavedRead | null = null;
    let out: SaveOutcome | null = null;
    if (result?.kind === 'read') {
      e.page = pageOfRead(result.read);
      try {
        out = saveRead(db, e.link, result.read, new Date(Math.floor(now())).toISOString());
        if (out.kind === 'saved') saved = out.saved;
      } catch (error) {
        // Locked past the bound, or a row that would not write: the read stays unpriced here.
        log({ level: 'warn', event: 'read_not_saved', searchRunId, error: errorName(error) });
      }
    }
    const fetchFailure = result?.kind === 'failed' ? result.fetch : null;
    const wall = fetchFailure?.kind === 'wall' ? fetchFailure : null;
    // The page answered (an observation, or no usable price), or the read failed.
    const answered = result !== null && (result.kind === 'read' || result.fetch === null);
    if (answered) h.answered = true;
    else h.failed = true;
    const at = storeRef(e.host, saved?.storeId ?? h.storeId);
    if (wall !== null) feed({ type: 'source_walled', source: at });
    if (fetchFailure?.kind === 'network_error' && fetchFailure.code === TIMEOUT_CODE) {
      feed({ type: 'source_timed_out', source: at });
    }
    if (out?.kind === 'followed') {
      // A watch started following the listing while the read was in flight: the read is dropped.
      e.page = null;
      settleFollowed(e, out.followed, blockId);
      return;
    }
    const o = saved?.observation;
    const verified = o !== undefined && o.sticker !== null && o.currency !== 'unknown';
    e.saved = saved;
    e.state = verified ? 'verified' : 'unpriced';
    for (const source of [at, ...e.origins]) listingEvent(source, e.key, verified);
    if (blockId !== null) {
      events.patch(blockId, [
        {
          op: 'replace',
          path: '/state',
          value: verified ? 'priced' : wall ? 'walled' : 'no_price',
        },
        { op: 'replace', path: '/storeId', value: saved?.storeId ?? hints.storeId },
        { op: 'replace', path: '/observationId', value: verified ? (o?.id ?? null) : null },
        {
          op: 'replace',
          path: '/price',
          value: verified && o ? { amountMinor: o.sticker, currency: o.currency } : null,
        },
        { op: 'replace', path: '/wallVendor', value: wall?.vendor ?? null },
      ]);
    }
    if (saved !== null) candidateBlock(e, saved);
  }

  /** A candidate named by `origin`: read once per listing key, reported under every source. */
  function add(raw: string, origin: CoverageSourceRef | null): Entry | null {
    const url = link(raw);
    const key = url === null ? null : listingKey({ url, sku: null });
    if (url === null || key === null) return null;
    const host = storefrontOf(url).host;
    let e = entries.get(key);
    if (e === undefined) {
      e = {
        link: url,
        host,
        key,
        origins: [],
        catalogOnly: origin?.kind === 'catalog',
        state: 'queued',
        page: null,
        saved: null,
        done: Promise.resolve(),
      };
      entries.set(key, e);
      const entry = e;
      e.done = new Promise<void>((resolve) => {
        queue.push(() =>
          readOne(entry)
            .catch((error: unknown) => {
              // A database error around the read: logged; the run goes on without this listing.
              log({ level: 'error', event: 'read_crashed', searchRunId, error: errorName(error) });
            })
            .finally(resolve),
        );
      });
    } else if (origin?.kind !== 'catalog') {
      e.catalogOnly = false;
    }
    if (origin !== null && !e.origins.some((s) => JSON.stringify(s) === JSON.stringify(origin))) {
      e.origins.push(origin);
      if (e.state === 'verified' || e.state === 'unpriced') {
        listingEvent(origin, key, e.state === 'verified');
      } else {
        listingEvent(origin, key, false);
      }
    }
    return e;
  }

  let intent: SearchIntent | null = null;
  try {
    return await stages();
  } catch (error) {
    // A crash: nothing more starts, and the run ends failed, saying so, with the record of what
    // it had reached. The stored detail is a fixed sentence and the error's class name.
    deadline.dispose();
    log({ level: 'error', event: 'search_crashed', searchRunId, error: errorName(error) });
    feed({ type: 'run_cut' });
    return {
      status: 'failed',
      intent,
      coverage: finalCoverage(coverageRecord(state), deps.catalog !== null),
      result: {
        kind: 'failed',
        code: 'crashed',
        detail: `The search stopped on an internal error (${errorName(error)}).`,
      },
    };
  }

  async function stages(): Promise<RunOutcome> {
    // Stage 1: the intent.
    const decision = run.input;
    let queries: readonly string[] = [];
    let planQueries: readonly string[] = [];
    let query: string | null = null;
    if (decision.path === 'deterministic' && decision.input.kind === 'url') {
      const pasted = add(decision.input.url, null);
      if (pasted !== null) {
        await deadline.race(pasted.done);
        const named = readIntent(pasted.page, pasted.host, market);
        intent = named?.intent ?? null;
        if (named?.searchable) {
          query = named.intent.name;
          queries = webQueries(query, market);
        }
      }
    } else {
      const barcode =
        decision.path === 'deterministic' && decision.input.kind === 'gtin' ? decision.input : null;
      const text = barcode?.name ?? (decision.path === 'interpret' ? decision.name : '');
      const gtin = barcode?.gtin ?? null;
      const interpret = decision.path === 'interpret' ? deps.models.interpret : undefined;
      if (interpret !== undefined && !cutNow()) {
        try {
          const answer = await deadline.race(
            interpret({ text, market, signal: deadline.signal, deadline: deadline.at }),
          );
          const answered = answer === CUT ? null : plannedIntent(answer, market);
          if (answered !== null) {
            intent = answered.intent;
            planQueries = answered.queries;
            query = answered.intent.name;
            queries = webQueries(query, market);
          } else if (answer !== CUT) {
            log({ level: 'warn', event: 'interpret_refused', searchRunId });
          }
        } catch (error) {
          log({ level: 'warn', event: 'interpret_failed', searchRunId, error: errorName(error) });
        }
      }
      if (intent === null) {
        intent = typedIntent(text, market, gtin);
        query = text;
        queries = webQueries(text, market);
      }
    }
    if (intent === null) throw new Error('no intent could be built for the input');
    const planned: SearchIntent = intent;
    events.block({ type: 'plan', mode: 'fast', intent: planned, queries: [...planQueries] });
    updateOpenRun(db, id, { intent: planned });

    // Stage 2 and 3: the fan-out, each arm raced against the cut, naming candidates as it goes.
    const known: readonly DirectoryStore[] = deps.directory?.stores(market) ?? [];

    async function catalogArm(): Promise<void> {
      const catalog = deps.catalog;
      if (catalog === null) return;
      feed({ type: 'source_enabled', source: CATALOG });
      if (query === null || cutNow()) return;
      let ticket: ReturnType<CatalogDeps['issuer']['issue']>;
      try {
        ticket = catalog.issuer.issue({
          trigger: 'user',
          searchRunId: String(id),
          runType: 'fast_search',
          deadline: deadline.at,
        });
      } catch (error) {
        log({
          level: 'warn',
          event: 'catalog_ticket_refused',
          searchRunId,
          error: errorName(error),
        });
        return;
      }
      attempt(CATALOG);
      let outcome: Awaited<ReturnType<CatalogDeps['source']['search']>> | typeof CUT;
      try {
        outcome = await deadline.race(
          catalog.source.search(
            {
              query,
              market,
              limit: CATALOG_SEARCH_LIMIT,
              deadline: deadline.at - REPORT_MARGIN_MS,
              signal: deadline.signal,
            },
            ticket,
          ),
        );
      } catch (error) {
        // Attempted and not completed; the run goes on without the Catalog.
        log({ level: 'warn', event: 'catalog_failed', searchRunId, error: errorName(error) });
        return;
      }
      if (outcome === CUT) return;
      const c = outcome.coverage;
      if (c.walled) feed({ type: 'source_walled', source: CATALOG });
      if (c.completed) feed({ type: 'source_completed', source: CATALOG });
      if (c.timedOut) feed({ type: 'source_timed_out', source: CATALOG });
      if (outcome.kind !== 'leads') return;
      const perHost = new Map<string, number>();
      for (const lead of outcome.leads) {
        const url = link(lead.readUrl);
        if (url === null) continue;
        const host = storefrontOf(url).host;
        const n = perHost.get(host) ?? 0;
        if (n >= STORE_SEARCH_LINKS) continue;
        perHost.set(host, n + 1);
        add(url, CATALOG);
      }
    }

    function engineEvents(report: EngineReport): void {
      const source: CoverageSourceRef = {
        kind: 'web_search',
        engine: coverageEngineId(report.engine),
      };
      feed({ type: 'source_enabled', source });
      if (report.status === 'skipped_no_tokens' || report.status === 'skipped_backoff') return;
      feed({ type: 'source_attempted', source });
      if (report.status === 'answered' || report.status === 'empty' || report.status === 'cached') {
        feed({ type: 'source_completed', source });
      }
      if (report.status === 'throttled') feed({ type: 'source_walled', source });
      if (report.status === 'timed_out') feed({ type: 'source_timed_out', source });
    }

    async function webArm(): Promise<void> {
      const web = deps.webSearch;
      if (web === null || queries.length === 0) return;
      const found: { hit: SearchHit; engine: CoverageSourceRef & { kind: 'web_search' } }[] = [];
      const accounted = new Set<number>();
      const hostCounts = new Map<string, number>();
      const knownStores: KnownStore[] = known.map((s) => ({
        host: s.host,
        country: null,
        searchable: true,
      }));
      const drop = (hit: number, reason: CandidateDropReason) => {
        accounted.add(hit);
        const source = found[hit]?.engine;
        if (source !== undefined) feed({ type: 'hit_dropped', source, hit, reason });
      };
      // The candidate filter over every hit so far; a later pass never reads a store past the caps.
      const pick = (final: boolean) => {
        const hits = found.map((f) => ({ ...f.hit, url: regional(f.hit.url, market) }));
        const picked = pickCandidates({
          hits,
          query: queries[0] ?? '',
          market,
          known: knownStores,
        });
        for (const store of picked.stores) {
          for (const l of store.links) {
            if (accounted.has(l.hit)) continue;
            const n = hostCounts.get(store.host) ?? 0;
            if (n < CANDIDATE_LINKS_PER_HOST && (n > 0 || hostCounts.size < CANDIDATE_HOSTS)) {
              accounted.add(l.hit);
              hostCounts.set(store.host, n + 1);
              add(l.url, found[l.hit]?.engine ?? null);
            } else if (final) {
              drop(l.hit, n > 0 ? 'per_host_cap' : 'host_cap');
            }
          }
        }
        if (final) for (const d of picked.dropped) if (!accounted.has(d.hit)) drop(d.hit, d.reason);
      };
      beforeCut.push(() => pick(true));
      await Promise.all(
        queries.map(async (q) => {
          if (cutNow()) return;
          let reported = false;
          beforeCut.push(() => {
            if (!reported) attempt(UNREPORTED);
          });
          let outcome: Awaited<ReturnType<WebSearch['search']>> | typeof CUT;
          try {
            outcome = await deadline.race(
              web.search(
                q,
                { country: market.country, language: market.language },
                {
                  purpose: { kind: 'user_search' },
                  deadline: deadline.at - REPORT_MARGIN_MS,
                  signal: deadline.signal,
                },
              ),
            );
          } catch (error) {
            // Attempted and not completed; the run goes on without this search.
            reported = true;
            attempt(UNREPORTED);
            log({
              level: 'warn',
              event: 'web_search_failed',
              searchRunId,
              error: errorName(error),
            });
            return;
          }
          if (outcome === CUT) return;
          reported = true;
          for (const report of outcome.engines) engineEvents(report);
          // A hit is credited to an engine its answer reports on; any other is not credited.
          const reportedEngines = new Set(outcome.engines.map((r) => coverageEngineId(r.engine)));
          let unreported = 0;
          for (const hit of outcome.hits) {
            const engine = { kind: 'web_search' as const, engine: coverageEngineId(hit.engine) };
            if (!reportedEngines.has(engine.engine)) {
              unreported += 1;
              continue;
            }
            attempt(engine);
            found.push({ hit, engine });
          }
          if (unreported > 0) {
            log({ level: 'warn', event: 'hits_unreported_engine', searchRunId, hits: unreported });
          }
          pick(false);
        }),
      );
      if (!cutNow()) pick(true);
    }

    async function directoryArm(): Promise<void> {
      const directory = deps.directory;
      if (directory === null || query === null) return;
      const q = query;
      await Promise.all(
        known.map(async (store) => {
          const source = storeRef(store.host, store.storeId);
          feed({ type: 'source_enabled', source });
          if (cutNow()) return;
          // Attempted once it is known to have been asked (or when the cut finds it searching).
          const h = hostOf(store.host, store.storeId);
          h.searching = true;
          let report: Awaited<ReturnType<DirectorySearch['search']>> | typeof CUT;
          try {
            report = await deadline.race(
              directory.search(store, q, market, deadline.signal, deadline.at, fetcher),
            );
          } catch (error) {
            log({
              level: 'warn',
              event: 'store_search_failed',
              searchRunId,
              storeId: store.storeId,
              error: errorName(error),
            });
            report = { state: 'failed', walled: false };
          }
          if (report === CUT) return;
          h.searching = false;
          if (report.state === 'skipped') return;
          attempt(source);
          if (report.state === 'failed') {
            h.failed = true;
            if (report.walled) feed({ type: 'source_walled', source });
            return;
          }
          h.answered = true;
          for (const url of report.urls.slice(0, STORE_SEARCH_LINKS)) add(url, source);
        }),
      );
    }

    if (!cutNow()) {
      await Promise.all([catalogArm(), webArm(), directoryArm()]);
      await deadline.race(queue.idle());
    }

    // The coverage record: the arms' last accounting and the stores whose work ended, then the cut.
    for (const hook of beforeCut) hook();
    for (const [host, h] of hosts) {
      const source = storeRef(host, h.storeId);
      if (h.searching) attempt(source);
      else if (h.inFlight === 0 && h.answered && !h.failed) {
        feed({ type: 'source_completed', source });
      }
    }
    const reason = deadline.cut();
    if (reason !== null) feed({ type: 'run_cut' });

    // Stage 5: tiers 1-2 on what each listing's own page states, then the judge if one is injected.
    const asked = {
      name: planned.name,
      brand: planned.brand,
      model: planned.model,
      mpn: planned.mpn,
      gtin: planned.gtin,
      mustHave: planned.mustHave,
      packQuantity: planned.packQuantity,
    };
    const read = [...entries.values()].filter(
      (e): e is Entry & { saved: SavedRead; page: PageFacts } =>
        e.saved !== null && e.page !== null,
    );
    const verdicts = new Map<
      number,
      { relation: MatchRelation; decidedBy: 'identifier' | 'rules' | 'model' }
    >();
    for (const e of read) {
      const d = decideMatch({
        asked,
        listing: {
          title: e.page.title ?? '',
          brand: e.page.identifiers.brand,
          mpn: e.page.identifiers.mpn,
          gtin: e.page.identifiers.gtin,
          variant: e.page.variant,
          url: e.link,
        },
      });
      verdicts.set(e.saved.listingId, { relation: d.relation, decidedBy: d.decidedBy });
    }
    let rulesOnly = true;
    const judge = deps.models.judge;
    const undecided = read.filter((e) => verdicts.get(e.saved.listingId)?.relation === 'unknown');
    if (judge !== undefined && reason === null && undecided.length > 0) {
      try {
        const answer = await deadline.race(
          judge({
            intent: planned,
            listings: undecided.map((e) => ({
              listingId: e.saved.listingId,
              title: e.saved.title,
              brand: e.page.identifiers.brand,
              mpn: e.page.identifiers.mpn,
              gtin: e.page.identifiers.gtin,
              variant: e.page.variant,
            })),
            signal: deadline.signal,
            deadline: deadline.at,
          }),
        );
        if (answer !== CUT) {
          rulesOnly = false;
          for (const v of answer) {
            if (
              verdicts.get(v.listingId)?.relation === 'unknown' &&
              MATCH_RELATIONS.includes(v.relation)
            ) {
              verdicts.set(v.listingId, { relation: v.relation, decidedBy: 'model' });
            }
          }
        }
      } catch (error) {
        log({ level: 'warn', event: 'judge_failed', searchRunId, error: errorName(error) });
      }
    }

    // Stage 6: rank and group in code (packages/core rankResult).
    const listings = new Map<number, RankListing>();
    for (const e of read) {
      const s = e.saved;
      listings.set(s.listingId, {
        listingId: s.listingId,
        storeId: s.storeId,
        host: s.host,
        channel: 'retail',
        condition: s.condition,
        trustTier: s.trustTier,
        verdict: verdicts.get(s.listingId) ?? null,
        observation: s.observation,
        options: e.page.variant,
      });
    }
    const ranked = rankResult({ intent: planned, listings: [...listings.values()] });
    if (!ranked.ok) throw new Error(`ranking refused: ${ranked.refusal.code}`);
    const result = ranked.value;
    for (const row of [
      ...result.groups.exact,
      ...result.groups.substitute,
      ...result.groups.used,
      ...result.apart,
    ]) {
      events.block({
        type: 'verdict',
        listingId: row.listingId,
        relation: row.relation,
        decidedBy: row.decidedBy ?? 'rules',
        group: row.group,
        deal: null,
        shareAtOrBelow90dBp: null,
      });
    }
    const summarise = deps.models.summarise;
    if (summarise !== undefined && deadline.cut() === null) {
      try {
        const segments = await deadline.race(
          summarise({ result, signal: deadline.signal, deadline: deadline.at }),
        );
        const block = { type: 'summary' as const, segments: segments === CUT ? [] : [...segments] };
        if (StreamBlock.safeParse(block).success && valuesOfResult(block.segments, result)) {
          events.block(block);
        }
      } catch (error) {
        log({ level: 'warn', event: 'summarise_failed', searchRunId, error: errorName(error) });
      }
    }
    const coverage = finalCoverage(coverageRecord(state), deps.catalog !== null);
    events.block({ type: 'coverage', coverage });
    // The final status, from the deadline's state now, after the judge and the summary: a cancel
    // at any moment before this ends the run cancelled (and the service's end, up to its write).
    return {
      status: deadline.cut() === 'cancelled' ? 'cancelled' : 'completed',
      intent: planned,
      coverage,
      result: { kind: 'ranked', result, rulesOnly },
    };
  }
}

/**
 * Whether every value in a summary is one the result itself holds (S§2.1: numbers never come from
 * the model): a price is a row's price beside that row's observation, a store is a row's host, a
 * count is one code counted. Model text holds no figure at all: a text segment with a decimal
 * digit, in any script, fails. A summary with any other value is not shown at all.
 */
function valuesOfResult(segments: readonly SummarySegment[], result: SearchResult): boolean {
  const rows = [
    ...result.groups.exact,
    ...result.groups.substitute,
    ...result.groups.used,
    ...result.apart,
  ];
  const counts = new Set([
    rows.length,
    result.apart.length,
    result.groups.exact.length,
    result.groups.substitute.length,
    result.groups.used.length,
    result.headline?.qualifiedStores ?? 0,
  ]);
  return segments.every((s) => {
    switch (s.kind) {
      case 'text':
        return !/\p{Nd}/u.test(s.text);
      case 'money':
        return rows.some(
          (r) =>
            r.observationId === s.observationId &&
            r.price?.amountMinor === s.amount.amountMinor &&
            r.price.currency === s.amount.currency,
        );
      case 'store':
        return rows.some((r) => r.host === s.host);
      default:
        return counts.has(s.n);
    }
  });
}

/** The record with the sources this build never asks: the Catalog switched off, marketplaces. */
export function finalCoverage(record: CoverageRecord, catalogConfigured: boolean): CoverageRecord {
  const off: CoverageSource[] = MARKETPLACES_NOT_BUILT.map((adapterId) => ({
    kind: 'marketplace',
    adapterId,
    enabled: false,
    attempted: false,
    completed: false,
    walled: false,
    timedOut: false,
    foundUnverified: 0,
    verified: 0,
  }));
  return {
    sources: [
      ...(catalogConfigured ? [] : [catalogCoverageSource(null)]),
      ...record.sources,
      ...off,
    ],
  };
}
