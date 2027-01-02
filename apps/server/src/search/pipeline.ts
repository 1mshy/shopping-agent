// One fast search, rules only (S§5.6, P2-6a2), after its row was saved:
//   intent (stage 1) → fan out in parallel (stage 2: the Catalog, two web searches, the
//   directory's shops) → candidates (stage 3) → reads with the HTTP reader ladder (stage 4) →
//   tiers 1-2 (stage 5) → rank and group in code (stage 6) → saved result and `end`.
// Every arm and every read gets the run's one AbortSignal and deadline and is raced against them,
// so nothing holds the run past the cut. Each read's result is fed to the coverage record the
// moment it arrives, so the cut never loses one; at the cut, the arms' last accounting runs, then
// `run_cut` (`cutRun`). Reads start as soon as an arm names a candidate, at most
// `readsPerSearch` at once.
// Each arm catches its own failure, the handling of its answer included (a malformed answer is
// the arm's failure): the run goes on without it, the source attempted and not completed, and one
// log record with a code says so.
//
// What the coverage record calls completed (S§2.8): a store is completed only when something it
// was asked answered (a read that ended in an observation, or a page that answered with no usable
// price, or its own search's results) and nothing it was asked failed; a read that failed on the
// network is not, nor one that timed out (timed out), nor a walled one (walled). A directory shop
// whose search asked nothing (directory.ts: no request made in this run) is enabled and not
// attempted, unless a read was made there. One host is one store source: the first store id this
// run used for the host stands for it, and the listings of every market prefix count under it.
//
// P2-W3b, P2-W4a: at the cut, a source with something it was asked still under way is timed out (the
// deadline) or `stopped` (a cancel), and the others stay as they ended.
//
// Every candidate is read fresh, a listing a watch follows included, and its own observation is
// shown; `saveRead` marks it as the search's, so the watch path never reads it (S§5.8).
//
// P2-6b: at the cut, every `store_read` block still `reading` is patched to `cut` before the end;
// after ranking, the S§5.4 chip (`clarifyChip`) is a `clarify` block before the coverage block,
// and its decision is kept in the stored result; a ready intent (a refined search) skips stage 1.
//
// P2-F7: the record says what gave nothing. A read whose request gave no page ends `failed` with a
// reason (`failureOf`), never `no_price`, which is a page that was read, and so does a page refused
// unread for its work (`too_much_work`, P2-W3b); the reasons of a store's reads are in its entry
// too. A model step that was due and gave no answer is in `modelSteps`: `cut` when the run was cut
// by then (a step the cut left no time to start included), else `failed`.
//
// Catalog-derived, as this module reads the term (S§5.3): any value taken from a Catalog answer
// (a lead's title, seller, identifiers, options, price hint, links, attribution, id). The line in
// code: a lead gives the pipeline its `readUrl` (attribution already off) and that URL's host, in
// memory, and nothing else is read from it; its progress block shows only the shop's origin; a
// row, a candidate or a verdict exists for it only when the shop's own page answered that URL with
// an observation (`saveRead`), and every field shown or stored is that read's, but for the listing's
// stored title and a condition this read did not state, which are an earlier read's of the same page
// (S§5.6 "The condition of a row"). The coverage record counts the Catalog's leads, as S§4.2 says it
// does: counts are the pipeline's facts, not payload. No log record carries a URL, a title or an
// error's message (log.ts).
import { onMachineClock } from '@agentic-dasher/agent';
import {
  attributeKey,
  CANDIDATE_HOSTS,
  CANDIDATE_LINKS_PER_HOST,
  type CandidateDropReason,
  type ClarifyDecision,
  type CoverageEvent,
  type CoverageSourceRef,
  clarifyChip,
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
  statedConditionOf,
  type TitleCondition,
} from '@agentic-dasher/core';
import type { Database } from '@agentic-dasher/db';
import {
  bindReaderGet,
  createRequestBudget,
  type Fetcher,
  type FetcherResult,
  RATE_LIMITED_DEFAULT_PAUSE_MS,
  type ReaderGetRequest,
  TIMEOUT_CODE,
  TOO_MANY_REDIRECTS,
} from '@agentic-dasher/fetch';
import {
  type CatalogAnswer,
  type ClarifyRecord,
  CoverageRecord,
  CoverageSource,
  coverageSourceKey,
  type FetchOutcome,
  type LostStep,
  MAX_COVERAGE_SOURCES,
  type OnlyPastedReason,
  SearchIntent,
  STORE_READ_FAILURES,
  type StoreReadFailure,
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
  type ReaderOutcome,
  type SteeringMemory,
  type WebSearch,
} from '@agentic-dasher/sources';
import type { Timers } from '../scheduler/time.ts';
import type { ReadListingFn } from '../sweep/check.ts';
import { CHECK_REQUEST_BUDGET } from '../sweep/policy.ts';
import { CUT, type CutReason, type Deadline } from './deadline.ts';
import type { EventLog } from './events.ts';
import {
  nameOf,
  plainName,
  plannedIntent,
  readIntent,
  sentText,
  typedIntent,
  webQueries,
} from './intent.ts';
import { dueAs, dueForJudge, type RowVerdict, withAnswers } from './judged.ts';
import { errorName } from './log.ts';
import { personVerdict, specOf } from './model/judge.ts';
import { readHints, type SavedRead, saveRead, storefrontOf, updateOpenRun } from './store.ts';
import {
  CATALOG_SEARCH_LIMIT,
  type CatalogDeps,
  type DirectorySearch,
  type DirectoryStore,
  type Judged,
  type JudgeListing,
  type ModelSteps,
  type SearchLogRecord,
  STORE_SEARCH_LINKS,
  type StoredResult,
  type StoreSearchReport,
} from './types.ts';

/** A read whose time or turn runs out this close to the search's deadline ran out of its time. */
const TIMER_SLACK_MS = 5;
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
  /** The machine's clock: what a read is dated by, and what sources and the fetcher read. */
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
  /** The search's own clock (service.ts "Time"), which its deadline is on. */
  readonly now: () => number;
  readonly market: Market;
  readonly input: Extract<SearchInputDecision, { ok: true }>;
  /** A ready intent (a refined search): stage 1 is skipped, no interpret step. */
  readonly intent?: SearchIntent | null;
  readonly deadline: Deadline;
  /** The run's guarded fetcher (deadline.ts `guardFetcher`). */
  readonly fetcher: Fetcher;
  readonly events: EventLog;
  /** P2-6c: this run's own model steps (service.ts `modelsFor`), in place of `deps.models`. */
  readonly models?: ModelSteps;
}

export interface RunOutcome {
  readonly status: 'completed' | 'cancelled' | 'failed';
  readonly intent: SearchIntent | null;
  readonly coverage: CoverageRecord;
  readonly result: StoredResult;
}

/** What a listing's page stated that tiers 1-2 compare: its read's. */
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
  /** Its `store_read` block, while that block may still be patched to `cut`. */
  blockId: number | null;
  page: PageFacts | null;
  /**
   * Its page was read, or an answer of the shop held the product (or was Magento's error for the
   * product query, `noting`), and no usable price came of it. Kept as it becomes known, so it stands
   * for a read the deadline cut (P2-F7-f2).
   */
  noPrice: boolean;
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
  /** Requests its own search asked of the run's fetcher. */
  asked: number;
  answered: boolean;
  failed: boolean;
  /** Why reads here gave no page, each reason once. */
  readonly failures: Set<StoreReadFailure>;
}

/**
 * What the titles and the options say of the condition, beside what the page states: the title this
 * run read, the stored one (what a screen shows, and no read refreshes it) and the options of the
 * variant this run read each can give a class. An address standing in for a title is none.
 */
function titleSignal(page: PageFacts, stored: string, url: string): TitleCondition | null {
  const titles = [page.title ?? '', stored].filter((t) => t.trim() !== url);
  return statedConditionOf(titles, page.variant);
}

/** What one request of a read was answered, when, and what closed the host if that refused it. */
interface Answer {
  readonly outcome: FetchOutcome;
  readonly at: number;
  readonly closedBy?: FetcherResult['closedBy'];
}

/** Whether an outcome is what a request of this read was answered, not one an earlier read met. */
const isOwn = (fetch: FetchOutcome, answers: readonly Answer[]) =>
  answers.some((a) => a.outcome === fetch);

/**
 * Why a read gave no page, from the fetch behind it (null: the reader itself threw) and what the
 * read's requests had been answered. The fetcher has no kind for some answers and gives them as a
 * network error with a code of their own; here they are what they are, an HTTP answer.
 *
 * `rate_limited` is a 429 this read was answered (P2-F7-f1): the reader can also give one an earlier
 * read met, or a wall (P2-F7-f2), for a request it then did not make (packages/sources
 * read/steer.ts), and that is our refusal. A wall of the read's own is no failure but `walled`.
 */
function failureOf(
  fetch: FetchOutcome | null,
  answers: readonly Answer[],
  deadline: number,
  /** The failed request asked for the price in the currency the read needs (`forCurrency`). */
  currency: boolean,
): StoreReadFailure {
  if (fetch === null) return 'reader_error';
  if (fetch.kind === 'wall') return 'refused_by_policy';
  // The shop had answered with the product: it does not say that there is no such page, nor was
  // there nothing to read in its answers. Every other end is as true of this request as of a page's.
  if (currency && (fetch.kind === 'not_found' || fetch.kind === 'empty')) {
    return 'currency_not_given';
  }
  if (fetch.kind === 'network_error') {
    if (fetch.code === TIMEOUT_CODE) return 'timed_out';
    // No answer and no lack of one: asking threw, in this app (packages/sources platform/common.ts).
    if (fetch.code === 'READER_GET_THREW') return 'reader_error';
    const answered = fetch.code.startsWith('HTTP_') || fetch.code === TOO_MANY_REDIRECTS;
    return answered ? 'http_error' : 'network_error';
  }
  if (fetch.kind === 'rate_limited') {
    return isOwn(fetch, answers) ? 'rate_limited' : 'refused_by_policy';
  }
  if (ownPause(fetch, answers, deadline)) return 'rate_limited';
  // Answered, with nothing in it to read.
  return fetch.kind === 'ok' ? 'empty' : fetch.kind;
}

/**
 * Whether pacing refused this request, and our pause for a 429 this read was answered is enough for
 * that: it lasts past the deadline. Not a back-off after a wall, nor another read's pause after a
 * short one of this read's.
 */
function ownPause(fetch: FetchOutcome, answers: readonly Answer[], deadline: number): boolean {
  return (
    answers.some((a) => a.outcome === fetch && a.closedBy === 'pacing') &&
    answers.some(
      ({ outcome, at }) =>
        outcome.kind === 'rate_limited' &&
        at + (outcome.retryAfterMs ?? RATE_LIMITED_DEFAULT_PAUSE_MS) >= deadline,
    )
  );
}

/**
 * An end that running out of time gives: a timeout, or no turn at the host before the deadline. Not
 * a back-off, nor the pause of the read's own 429 (P2-F7-f2): those refused it, not the time.
 */
function ranOut(fetch: FetchOutcome, answers: readonly Answer[], deadline: number): boolean {
  if (fetch.kind === 'network_error') return fetch.code === TIMEOUT_CODE;
  if (fetch.kind !== 'refused_by_policy' || fetch.reason !== 'host_limit') return false;
  const backOff = answers.some((a) => a.outcome === fetch && a.closedBy === 'back_off');
  return !backOff && !ownPause(fetch, answers, deadline);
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

/** The refusal of a read whose price came in another currency and whose request for its own failed. */
const forCurrency = (o: ReaderOutcome) => o.kind === 'no_read' && o.final === true;

/**
 * The reader, saying when an answer to it held the product (P2-F7-f2). A reader refuses for a reason
 * other than a failed request only on such an answer, or on Magento's own error for the product query,
 * which holds none and counts as one; and it makes a second request (for a currency, a variation) only
 * after one: known at once, so it holds for a read the deadline then cuts.
 */
function noting(reader: EndpointReader, held: () => void): EndpointReader {
  return {
    method: reader.method,
    applies: (request) => reader.applies(request),
    read: async (request, context) => {
      let asked = 0;
      const outcome = await reader.read(request, {
        ...context,
        get: (r) => {
          asked += 1;
          if (asked > 1) held();
          return context.get(r);
        },
      });
      if (outcome.kind === 'no_read' && (outcome.reason !== 'fetch_failed' || forCurrency(outcome)))
        held();
      return outcome;
    },
  };
}

/**
 * Whether a read that ended gave no usable price; `held`: an answer of the shop held the product. Not
 * the block's state: a read is also `no_price` when its price was not saved, and `failed` when its
 * page was read but the price there not taken, the platform's own currency request having failed
 * (packages/sources read/ladder.ts).
 */
function gaveNoPrice(result: ListingReadResult | null, held: boolean): boolean {
  // A read in a currency that is not known has no sticker either (the reader contract).
  if (result?.kind === 'read') return result.read.sticker === null;
  // Refused unread: the page itself said nothing.
  if (held || result === null || result.reason === 'too_much_work') return held;
  // In a failed read, a method on the `http` rung is a reader that was given the page.
  return result.fetch === null || result.methods.some((m) => m.rung === 'http');
}

/** Why a pasted page, whose read has ended, gave no name to search for (S§5.6). */
function whyOnlyPasted({ page, noPrice }: Pick<Entry, 'page' | 'noPrice'>): OnlyPastedReason {
  if (page !== null && sentText(page.title ?? '') !== '') return 'page_title_not_plain';
  if (noPrice) return 'page_gave_no_price';
  return page === null ? 'page_not_read' : 'page_has_no_title';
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

/**
 * A link to read, or null. A host's trailing dot is dropped (`shop.example.` is the same name), and so
 * are several, which no name has (P2-F7-f3): no block or coverage entry can hold them, so such a read
 * left no record (P2-F7-f2). A host whose last part is a number is kept as it came when it is no address
 * without its dots (`shop.1..`): what follows would stop on it.
 */
function link(raw: string): string | null {
  const n = normaliseWatchInput(raw);
  if (!n.ok || n.kind !== 'product') return null;
  const bare = n.value.replace(/^(https?:\/\/[^/:]*[^/:.])\.+(?=[/:])/, '$1');
  return URL.canParse(bare) ? bare : n.value;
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
  const models = run.models ?? deps.models;
  const cutNow = () => deadline.cut() !== null;
  /** The deadline for what reads the machine's clock: a source, a request (P2-S13a). */
  const machineDeadline = () => onMachineClock(deadline.at, run, deps);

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
      h = {
        storeId,
        inFlight: 0,
        searching: false,
        asked: 0,
        answered: false,
        failed: false,
        failures: new Set(),
      };
      hosts.set(host, h);
    } else if (h.storeId === null) h.storeId = storeId;
    return h;
  };
  /** One host is one store source: the first store id this run used for it stands for it. */
  const sourceOf = (host: string): CoverageSourceRef => ({
    kind: 'store',
    host,
    storeId: hosts.get(host)?.storeId ?? null,
  });

  /** What is asked of a source and not answered yet, a store's reads and search aside (`hosts`). */
  const asking = new Set<{ readonly source: CoverageSourceRef }>();
  /** The answer of `source`, raced against the cut; one the cut came before stays in `asking`. */
  async function answerOf<T>(source: CoverageSourceRef, work: Promise<T>): Promise<T | typeof CUT> {
    const asked = { source };
    asking.add(asked);
    let cut = false;
    try {
      const answer = await deadline.race(work);
      cut = answer === CUT;
      return answer;
    } finally {
      if (!cut) asking.delete(asked);
    }
  }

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

  async function readOne(e: Entry): Promise<void> {
    if (cutNow()) return;
    e.state = 'reading';
    const hints = readHints(db, e.link);
    const h = hostOf(e.host, hints.storeId);
    attempt(sourceOf(e.host));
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
    e.blockId = blockId;
    const ask = bindReaderGet(fetcher, {
      pageKind: 'product',
      deadline: machineDeadline(),
      signal: deadline.signal,
      budget: createRequestBudget(CHECK_REQUEST_BUDGET),
    });
    /** What this read's requests were answered, its own request for robots.txt included. */
    const answers: Answer[] = [];
    const context = {
      get: async (request: ReaderGetRequest) => {
        const answer = await ask(request);
        const { outcome, robots, closedBy } = answer;
        const at = run.now();
        answers.push({ outcome, at, closedBy });
        if (robots?.cached === false) answers.push({ outcome: robots.outcome, at });
        return answer;
      },
      now,
      steering: deps.steering,
    };
    const { storeId: _, ...request } = hints;
    const readers = deps.endpointReaders.map((reader) =>
      noting(reader, () => {
        e.noPrice = true;
      }),
    );
    let result: ListingReadResult | typeof CUT | null;
    try {
      result = await deadline.race(
        deps.readListing({ url: e.link, market, ...request }, readers, context),
      );
    } catch (error) {
      log({ level: 'warn', event: 'reader_error', searchRunId, error: errorName(error) });
      result = null;
    }
    // Its requests had until the search's deadline: one that ran out of that time, in flight or still
    // waiting for its host's turn, was cut, whichever timer fired first (the request's, the pacer's
    // queue's or the run's). The run's own is due within the slack, so this waits for it.
    if (
      result !== CUT &&
      result?.kind === 'failed' &&
      result.fetch !== null &&
      ranOut(result.fetch, answers, deadline.at) &&
      deadline.at - run.now() <= TIMER_SLACK_MS
    ) {
      result = await deadline.race(new Promise<never>(() => {}));
    }
    if (result === CUT) {
      // Left in flight: the store is attempted and not completed, and the cut says why (`cutRun`).
      e.state = 'cut';
      return;
    }
    h.inFlight -= 1;
    e.noPrice = gaveNoPrice(result, e.noPrice);
    let saved: SavedRead | null = null;
    if (result?.kind === 'read') {
      e.page = pageOfRead(result.read);
      try {
        const out = saveRead(db, e.link, result.read, new Date(Math.floor(now())).toISOString());
        if (out.kind === 'saved') saved = out.saved;
      } catch (error) {
        // Locked past the bound, or a row that would not write: the read stays unpriced here.
        log({ level: 'warn', event: 'read_not_saved', searchRunId, error: errorName(error) });
      }
    }
    const fetchFailure = result?.kind === 'failed' ? result.fetch : null;
    const tooMuch = result?.kind === 'failed' && result.reason === 'too_much_work';
    // The page answered (an observation, or no usable price), or the read failed.
    const answered =
      result !== null && !tooMuch && (result.kind === 'read' || result.fetch === null);
    if (answered) h.answered = true;
    else h.failed = true;
    const wall =
      fetchFailure?.kind === 'wall' && isOwn(fetchFailure, answers) ? fetchFailure : null;
    const failure =
      answered || wall !== null
        ? null
        : tooMuch
          ? 'too_much_work'
          : failureOf(
              fetchFailure,
              answers,
              deadline.at,
              result?.kind === 'failed' && result.methods.some((m) => forCurrency(m.outcome)),
            );
    if (failure !== null) h.failures.add(failure);
    if (h.storeId === null && saved !== null) h.storeId = saved.storeId;
    const at = sourceOf(e.host);
    if (wall !== null) feed({ type: 'source_walled', source: at });
    if (failure === 'timed_out') feed({ type: 'source_timed_out', source: at });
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
          value: verified ? 'priced' : wall ? 'walled' : failure ? 'failed' : 'no_price',
        },
        ...(failure === null ? [] : [{ op: 'add' as const, path: '/failure', value: failure }]),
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
        blockId: null,
        page: null,
        noPrice: false,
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

  /** The reads the cut left unfinished: their blocks say `cut` (S§5.6), before the end. */
  function cutReads(): void {
    for (const e of entries.values()) {
      if (e.blockId === null || (e.state !== 'reading' && e.state !== 'cut')) continue;
      events.patch(e.blockId, [{ op: 'replace', path: '/state', value: 'cut' }]);
      e.blockId = null;
    }
  }

  /** The stores whose work has ended, and not in a failure, are completed: told before the cut. */
  function storesEnded(): void {
    for (const [host, h] of hosts) {
      const source = sourceOf(host);
      if (h.searching && h.asked > 0) attempt(source);
      else if (h.inFlight === 0 && h.answered && !h.failed) {
        feed({ type: 'source_completed', source });
      }
    }
  }

  /**
   * The run's cut, last in the record. It stopped or timed out only what was under way, and what had
   * ended by then stays as it ended (P2-W3b, P2-W4a). `why` null: the run crashed, and what that left
   * unfinished is told as timed out, for want of a word of its own.
   */
  function cutRun(why: CutReason | null): void {
    const type = why === 'cancelled' ? 'source_stopped' : 'source_timed_out';
    const open = [...asking].map((a) => a.source);
    for (const [host, h] of hosts) {
      if (h.inFlight > 0 || (h.searching && h.asked > 0)) open.push(sourceOf(host));
    }
    for (const source of open) {
      attempt(source);
      feed({ type, source });
    }
    feed({ type: 'run_cut' });
    cutReads();
  }

  /** What the Catalog answered and what became of each offer (P2-V3); null: no answer. */
  let catalogAnswer: CatalogAnswer | null = null;
  const lostSteps: LostStep[] = [];
  /** A model step that was due and gave no answer: cut when the run is by now, else failed. */
  const lost = (step: LostStep['step']) =>
    lostSteps.push({ step, ended: cutNow() ? 'cut' : 'failed' });

  /**
   * The record as it stands: its sources, what the Catalog answered, why reads at a store failed, and
   * the steps lost. What the schema refuses of it is left out and logged (P2-V3-f1, P2-V3-f2).
   */
  function recordNow(): CoverageRecord {
    const { sources } = finalCoverage(coverageRecord(state), deps.catalog !== null);
    const whole: CoverageRecord = {
      sources: sources.map((s) => {
        if (s.kind === 'catalog' && catalogAnswer !== null) return { ...s, answer: catalogAnswer };
        const failures = s.kind === 'store' ? hosts.get(s.host)?.failures : undefined;
        if (s.kind !== 'store' || !failures?.size) return s;
        return { ...s, readFailures: STORE_READ_FAILURES.filter((f) => failures.has(f)) };
      }),
      ...(lostSteps.length > 0 ? { modelSteps: lostSteps } : {}),
    };
    const sound = soundCoverage(whole, (part) =>
      log({ level: 'error', event: 'coverage_part_refused', searchRunId, part }),
    );
    const count = sound.sourcesLeftOut;
    if (count !== undefined) {
      log({ level: 'error', event: 'coverage_sources_left_out', searchRunId, count });
    }
    return sound;
  }

  let intent: SearchIntent | null = null;
  try {
    return await stages();
  } catch (error) {
    // A crash: nothing more starts, and the run ends failed, saying so, with the record of what
    // it had reached. The stored detail is a fixed sentence and the error's class name.
    const why = deadline.cut();
    deadline.dispose();
    log({ level: 'error', event: 'search_crashed', searchRunId, error: errorName(error) });
    storesEnded();
    cutRun(why);
    return {
      status: 'failed',
      intent,
      coverage: recordNow(),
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
    let planQueries: readonly string[] = [];
    let query: string | null = null;
    /** Why no other source is asked: set for a pasted link exactly when `query` stays null. */
    let onlyPasted: OnlyPastedReason | null = null;
    /** What goes out for a typed name's intent: its name, else the typed text (plainName). */
    const sentFor = (from: SearchIntent, typed: string): string => {
      if (from.name === nameOf(typed)) return sentText(typed);
      const name = plainName(from.name, [typed]);
      if (name === null) log({ level: 'warn', event: 'planned_name_not_plain', searchRunId });
      return name ?? sentText(typed);
    };
    /**
     * What goes out for a pasted page's title, which the shop wrote; null: nothing does. Of the link
     * only its host is the person's text, with or without `www.` (P2-F7-f1): its path and its query
     * were chosen by whoever made it, who usually wrote the title too.
     */
    const sentForPage = (title: string, link: string): string | null => {
      const { host } = storefrontOf(link);
      const name = plainName(title, [host]);
      if (name === null) log({ level: 'warn', event: 'page_title_not_plain', searchRunId });
      return name;
    };
    const pastedLink =
      decision.path === 'deterministic' && decision.input.kind === 'url'
        ? decision.input.url
        : null;
    if (run.intent) {
      intent = run.intent;
      // A refined search holds the first one's name: the planner's, or a pasted page's title.
      if (pastedLink !== null) query = sentForPage(intent.name, pastedLink);
      else query = decision.path === 'interpret' ? sentFor(intent, decision.name) : intent.name;
      if (query === null && pastedLink !== null) {
        // Not read yet: what stops the search is the title an earlier search read there.
        onlyPasted = 'page_title_not_plain';
        add(pastedLink, null);
      }
    } else if (pastedLink !== null) {
      const pasted = add(pastedLink, null);
      if (pasted !== null) {
        await deadline.race(pasted.done);
        const named = readIntent(pasted.page, pasted.host, market);
        intent = named?.intent ?? null;
        if (named?.searchable) query = sentForPage(named.intent.name, pastedLink);
        if (query === null) onlyPasted = whyOnlyPasted(pasted);
      }
    } else {
      const barcode =
        decision.path === 'deterministic' && decision.input.kind === 'gtin' ? decision.input : null;
      const text = barcode?.name ?? (decision.path === 'interpret' ? decision.name : '');
      const gtin = barcode?.gtin ?? null;
      const interpret = decision.path === 'interpret' ? models.interpret : undefined;
      if (interpret !== undefined && !cutNow()) {
        try {
          const answer = await deadline.race(
            interpret({ text, market, signal: deadline.signal, deadline: deadline.at }),
          );
          // Null: the step is absent for this run and logged its own record (P2-6c).
          const answered = answer === CUT || answer === null ? null : plannedIntent(answer, market);
          if (answered !== null) {
            intent = answered.intent;
            planQueries = answered.queries;
            query = sentFor(answered.intent, text);
          } else if (answer !== CUT && answer !== null) {
            log({ level: 'warn', event: 'interpret_refused', searchRunId });
          }
        } catch (error) {
          log({ level: 'warn', event: 'interpret_failed', searchRunId, error: errorName(error) });
        }
      }
      if (interpret !== undefined && intent === null) lost('interpret');
      if (intent === null) {
        intent = typedIntent(text, market, gtin);
        query = sentText(text);
      }
    }
    const queries = query === null ? [] : webQueries(query, market);
    if (intent === null) throw new Error('no intent could be built for the input');
    const planned: SearchIntent = intent;
    events.block({
      type: 'plan',
      mode: 'fast',
      intent: planned,
      queries: [...planQueries],
      ...(onlyPasted === null ? {} : { onlyPasted }),
    });
    updateOpenRun(db, id, { intent: planned });

    // Stage 2 and 3: the fan-out, each arm raced against the cut, naming candidates as it goes.
    // The directory's stores: a failure to list them is the directory arm's, not the run's.
    let known: readonly DirectoryStore[] = [];
    let directoryFailed = false;
    const directoryFailure = (error: unknown) => {
      log({ level: 'warn', event: 'directory_failed', searchRunId, error: errorName(error) });
    };
    try {
      const listed = deps.directory?.stores(market) ?? [];
      if (!Array.isArray(listed)) throw new TypeError('not a list of stores');
      known = listed;
    } catch (error) {
      directoryFailed = true;
      directoryFailure(error);
    }

    /** The Catalog arm: every failure in it, the handling of its answer included, is its own. */
    async function catalogArm(): Promise<void> {
      try {
        await catalogAsk();
      } catch (error) {
        // Attempted and not completed; the run goes on without the Catalog.
        if (!cutNow()) attempt(CATALOG);
        log({ level: 'warn', event: 'catalog_failed', searchRunId, error: errorName(error) });
      }
    }

    async function catalogAsk(): Promise<void> {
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
          deadline: machineDeadline(),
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
      const outcome = await answerOf(
        CATALOG,
        catalog.source.search(
          {
            query,
            market,
            limit: CATALOG_SEARCH_LIMIT,
            deadline: machineDeadline() - REPORT_MARGIN_MS,
            signal: deadline.signal,
          },
          ticket,
        ),
      );
      if (outcome === CUT) return;
      const c = outcome.coverage;
      if (c.walled) feed({ type: 'source_walled', source: CATALOG });
      if (c.completed) feed({ type: 'source_completed', source: CATALOG });
      if (c.timedOut) feed({ type: 'source_timed_out', source: CATALOG });
      if (c.returned === null) return;
      const dropped = { ...c.dropped, not_a_link: 0, per_host_cap: 0 };
      const handedOn = new Set<string>();
      const perHost = new Map<string, number>();
      const leads = outcome.kind === 'leads' ? outcome.leads : [];
      for (const lead of leads) {
        const url = link(lead.readUrl);
        if (url === null) {
          dropped.not_a_link += 1;
          continue;
        }
        const host = storefrontOf(url).host;
        const n = perHost.get(host) ?? 0;
        if (n >= STORE_SEARCH_LINKS) {
          dropped.per_host_cap += 1;
          continue;
        }
        perHost.set(host, n + 1);
        const e = add(url, CATALOG);
        if (e === null) dropped.not_a_link += 1;
        else if (handedOn.has(e.key)) dropped.duplicate += 1;
        else handedOn.add(e.key);
      }
      const atSource = Object.values(c.dropped).reduce((sum, count) => sum + count, 0);
      catalogAnswer = {
        asked: CATALOG_SEARCH_LIMIT,
        ...c.returned,
        offers: leads.length + atSource,
        dropped,
        handedOn: handedOn.size,
      };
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

    /** The web arm: every failure in it, the handling of its answers included, is its own. */
    function webFailed(error: unknown): void {
      if (!cutNow()) attempt(UNREPORTED);
      log({ level: 'warn', event: 'web_search_failed', searchRunId, error: errorName(error) });
    }

    async function webArm(): Promise<void> {
      try {
        await webAsk();
      } catch (error) {
        webFailed(error);
      }
    }

    async function webAsk(): Promise<void> {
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
      beforeCut.push(() => {
        try {
          pick(true);
        } catch (error) {
          webFailed(error);
        }
      });
      // One query of the two; a failure of either is the arm's, and the other goes on.
      const askOne = async (q: string): Promise<void> => {
        if (cutNow()) return;
        let reported = false;
        beforeCut.push(() => {
          if (!reported) attempt(UNREPORTED);
        });
        const outcome = await answerOf(
          UNREPORTED,
          web.search(
            q,
            { country: market.country, language: market.language },
            {
              purpose: { kind: 'user_search' },
              deadline: machineDeadline() - REPORT_MARGIN_MS,
              signal: deadline.signal,
            },
          ),
        );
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
      };
      await Promise.all(queries.map((q) => askOne(q).catch(webFailed)));
      if (!cutNow()) pick(true);
    }

    /** The directory arm: every failure in it, each shop's answer handled included, is its own. */
    async function directoryArm(): Promise<void> {
      try {
        await directoryAsk();
      } catch (error) {
        directoryFailure(error);
      }
    }

    async function directoryAsk(): Promise<void> {
      const directory = deps.directory;
      if (directory === null || query === null || directoryFailed) return;
      const q = query;
      // One shop of the list; a failure anywhere in it is that shop's: asked and not completed.
      const searchOne = async (store: DirectoryStore): Promise<void> => {
        let h: HostState | null = null;
        try {
          h = hostOf(store.host, store.storeId);
          await askShop(store, h);
        } catch (error) {
          const storeId = Number.isSafeInteger(store?.storeId) ? store.storeId : null;
          log({
            level: 'warn',
            event: 'store_search_failed',
            searchRunId,
            storeId,
            error: errorName(error),
          });
          if (h === null) return;
          h.searching = false;
          if (cutNow()) return;
          attempt(sourceOf(store.host));
          h.failed = true;
        }
      };
      const askShop = async (store: DirectoryStore, h: HostState): Promise<void> => {
        const source = sourceOf(store.host);
        feed({ type: 'source_enabled', source });
        if (cutNow()) return;
        // Attempted when something was asked of it in this run: by its report, or, when the cut
        // finds it still searching, by the requests its search made (counted here).
        h.searching = true;
        const answers: Answer[] = [];
        const counted: Fetcher = {
          get: async (request) => {
            h.asked += 1;
            const answer = await fetcher.get(request);
            const { outcome, closedBy } = answer;
            answers.push({ outcome, at: run.now(), closedBy });
            return answer;
          },
        };
        let report: StoreSearchReport | typeof CUT = await deadline.race(
          directory.search(store, q, market, deadline.signal, machineDeadline(), counted),
        );
        // As a read's: one whose request ran out of the search's own time was cut, not failed.
        const late =
          report !== CUT &&
          report.state === 'failed' &&
          !report.walled &&
          answers.some((a) => ranOut(a.outcome, answers, deadline.at));
        if (late && deadline.at - run.now() <= TIMER_SLACK_MS) {
          report = await deadline.race(new Promise<never>(() => {}));
        }
        if (report === CUT) return;
        h.searching = false;
        if (report.state === 'skipped') return;
        attempt(source);
        if (report.state === 'failed') {
          h.failed = true;
          if (report.walled) feed({ type: 'source_walled', source });
          else if (answers.some(({ outcome: o }) => 'code' in o && o.code === TIMEOUT_CODE)) {
            feed({ type: 'source_timed_out', source });
          }
          return;
        }
        h.answered = true;
        for (const url of report.urls.slice(0, STORE_SEARCH_LINKS)) add(url, source);
      };
      await Promise.all(known.map((store) => searchOne(store)));
    }

    if (!cutNow()) {
      await Promise.all([catalogArm(), webArm(), directoryArm()]);
      await deadline.race(queue.idle());
    }

    // The coverage record: the arms' last accounting and the stores whose work ended, then the cut.
    for (const hook of beforeCut) hook();
    storesEnded();
    const reason = deadline.cut();
    if (reason !== null) cutRun(reason);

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
    const byCode = new Map<number, RowVerdict>();
    for (const e of read) {
      const input = {
        asked,
        listing: {
          title: e.page.title ?? '',
          brand: e.page.identifiers.brand,
          mpn: e.page.identifiers.mpn,
          gtin: e.page.identifiers.gtin,
          variant: e.page.variant,
          url: e.link,
        },
      };
      // Only here: what a lenient reading takes for the product goes to the judge (S§5.4).
      const d = decideMatch(input, { openRejections: true });
      const { relation, decidedBy, rule } = d;
      byCode.set(e.saved.listingId, { relation, decidedBy, rule });
    }
    let verdicts = new Map(byCode);
    // A person's verdict from the verdict cache replaces the code tier's, with or without a model
    // (P2-6c fix round 1): a read in code, so `rulesOnly` stands; such a listing is not judged.
    // One lookup that fails skips only its listing; the failures are one log record.
    let personFailed = 0;
    let personError: string | null = null;
    const specFp = specOf(planned);
    for (const e of read) {
      try {
        const person = personVerdict(db, specFp, e.saved.listingId);
        if (person !== null) {
          verdicts.set(e.saved.listingId, { relation: person, decidedBy: 'person' });
        }
      } catch (error) {
        personFailed += 1;
        personError ??= errorName(error);
      }
    }
    if (personFailed > 0) {
      log({
        level: 'warn',
        event: 'person_verdicts_unread',
        searchRunId,
        failed: personFailed,
        error: personError,
      });
    }
    // Rules only until a verdict the model decided (of this search, or kept from another) is taken. A
    // row with no answer keeps the rules' verdict, an `exact` included (S§5.4).
    let rulesOnly = true;
    const take = (answers: readonly Judged[]) => {
      const taken = withAnswers(verdicts, answers);
      verdicts = taken.verdicts;
      if (taken.byModel) rulesOnly = false;
    };
    // What the judge is shown is what the matcher read above, never the stored row's own title.
    const shown = ({ saved, page }: (typeof read)[number]): JudgeListing => ({
      listingId: saved.listingId,
      title: page.title ?? '',
      brand: page.identifiers.brand,
      mpn: page.identifiers.mpn,
      gtin: page.identifiers.gtin,
      variant: page.variant,
    });
    // The verdicts already held come first, for every row that is due and though the run was cut: a
    // row that has one needs none of the judge's places and none of the time left.
    const { recall, judge } = models;
    if (recall !== undefined) {
      const open = read.filter((e) => dueAs(verdicts.get(e.saved.listingId)) !== null);
      take(recall({ intent: planned, listings: open.map(shown) }));
    }
    // What the rules leave undecided, and what they call `exact` by the title alone (judged.ts).
    const due = dueForJudge(read, ({ saved: { listingId: id } }) => ({
      id,
      verdict: verdicts.get(id),
    }));
    let judged = false;
    if (judge !== undefined && reason === null && due.rows.length > 0) {
      let standing: readonly Judged[] = [];
      try {
        const answer = await deadline.race(
          judge({
            intent: planned,
            listings: due.rows.map(shown),
            keep: due.keep,
            onStanding: (answers) => {
              standing = answers;
            },
            signal: deadline.signal,
            deadline: deadline.at,
          }),
        );
        // Null: the step is absent for this run (P2-6c). Cut: what a first reply had settled counts.
        if (answer === CUT) take(standing);
        else if (answer !== null) {
          take(answer);
          judged = true;
        }
      } catch (error) {
        log({ level: 'warn', event: 'judge_failed', searchRunId, error: errorName(error) });
      }
    }
    if (judge !== undefined && due.rows.length > 0 && !judged) lost('judge');

    // Stage 6: rank and group in code (packages/core rankResult).
    const listings = new Map<number, RankListing>();
    for (const e of read) {
      const s = e.saved;
      listings.set(s.listingId, {
        listingId: s.listingId,
        storeId: s.storeId,
        host: s.host,
        link: e.link,
        channel: 'retail',
        condition: s.condition,
        titleCondition: titleSignal(e.page, s.title, e.link),
        trustTier: s.trustTier,
        verdict: verdicts.get(s.listingId) ?? null,
        // For the outlier rule: a model's doubt of an `exact` still contradicts a price (S§5.5).
        codeRelation: byCode.get(s.listingId)?.relation,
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
    const summarise = models.summarise;
    let summarised = false;
    if (summarise !== undefined && deadline.cut() === null) {
      try {
        const segments = await deadline.race(
          summarise({ result, signal: deadline.signal, deadline: deadline.at }),
        );
        // Null (P2-6c), like a cut: no segments, so the block does not validate and is not shown.
        const block = {
          type: 'summary' as const,
          segments: segments === CUT || segments === null ? [] : [...segments],
        };
        if (StreamBlock.safeParse(block).success && valuesOfResult(block.segments, result)) {
          events.block(block);
          summarised = true;
        }
      } catch (error) {
        log({ level: 'warn', event: 'summarise_failed', searchRunId, error: errorName(error) });
      }
    }
    if (summarise !== undefined && !summarised) lost('summary');
    const clarify = clarifyRecord(
      clarifyChip({
        intent: planned,
        listings: [...listings.values()],
        result,
        offerable: offerableIn(planned),
      }),
      listings,
      log,
      searchRunId,
    );
    if (clarify.ask) {
      const { ask: _, ...chip } = clarify;
      events.block({ type: 'clarify', ...chip });
    }
    const coverage = recordNow();
    events.block({ type: 'coverage', coverage });
    // The final status, from the deadline's state now, after the judge and the summary: a cancel
    // at any moment before this ends the run cancelled (and the service's end, up to its write).
    return {
      status: deadline.cut() === 'cancelled' ? 'cancelled' : 'completed',
      intent: planned,
      coverage,
      result: { kind: 'ranked', result, rulesOnly, clarify },
    };
  }
}

/**
 * Whether the chip may offer a value (P2-F5): the check the refine route makes, the stored intent
 * with `{ attribute, value: label }` added as a must-have, parsed as SearchIntent. `value` when
 * every issue is on the new entry's `value` (too long, a currency or percent sign, empty);
 * `intent` for any other issue (the entry's attribute name, the list's length, an attribute named
 * twice), so a label that fails both ways is `intent`.
 */
export function offerableIn(intent: SearchIntent) {
  const at = intent.mustHave.length;
  return (attribute: string, label: string): 'ok' | 'value' | 'intent' => {
    const parsed = SearchIntent.safeParse({
      ...intent,
      mustHave: [...intent.mustHave, { attribute, value: label }],
    });
    if (parsed.success) return 'ok';
    const onValue = ({ path }: { readonly path: readonly PropertyKey[] }) =>
      path.length === 3 && path[0] === 'mustHave' && path[1] === at && path[2] === 'value';
    return parsed.error.issues.every(onValue) ? 'value' : 'intent';
  };
}

/**
 * The chip's decision as the stream shows it and the result keeps it (S§5.4): the attribute as the
 * listings state it (the first such name in code-unit order), and per option its value, its offers,
 * its distinct stores and its median (Money, computed by code). A refusal is logged with its code.
 *
 * Nothing is cut (P2-6b fix rounds 1-2): a value is what a refine sends back as a must-have, so a
 * cut one would search for something no store wrote. Which values can be offered is the core's
 * decision, through `offerableIn` (P2-F5): this filters nothing and offers what the chip holds; the
 * refine route checks again. A stated attribute name longer than 200 gives way to the next, else
 * the key.
 */
export function clarifyRecord(
  decision: ClarifyDecision,
  listings: ReadonlyMap<number, RankListing>,
  log: (record: SearchLogRecord) => void,
  searchRunId: number,
): ClarifyRecord {
  if (!decision.ask) {
    if (decision.reason === 'invalid_intent' || decision.reason === 'invalid_input') {
      log({ level: 'warn', event: 'clarify_refused', searchRunId, code: decision.reason });
    }
    return { ask: false, reason: decision.reason };
  }
  const { chip } = decision;
  // The displayed attribute name holds at most 200 (StatedText in packages/shared).
  const whole = (text: string) => text.length <= 200;
  const ids = chip.options.flatMap((o) => o.listingIds);
  const stated = ids
    .flatMap((id) => Object.keys(listings.get(id)?.options ?? {}))
    .filter((name) => {
      const shown = name.trim();
      return attributeKey(name) === chip.attribute && shown !== '' && whole(shown);
    })
    .sort()[0];
  return {
    ask: true,
    attribute: stated?.trim() ?? chip.attribute,
    attributeKey: chip.attribute,
    options: chip.options.map((o) => ({
      value: o.label,
      offers: o.listingIds.length,
      stores: new Set(o.listingIds.map((id) => listings.get(id)?.storeId ?? -id)).size,
      median: o.median,
    })),
    spreadBp: chip.spreadBp,
    default: chip.default,
  };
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

const OPTIONAL_PARTS = ['answer', 'droppedHits', 'readFailures'] as const;
type OptionalPart = (typeof OPTIONAL_PARTS)[number] | 'modelSteps';

/**
 * The source as the schema takes it: whole, or without its optional part (it has at most one, the
 * flag `stopped` aside), which is named to `leftOut` only when it alone was at fault; null when the
 * rest is refused too.
 */
function soundSource(
  source: CoverageSource,
  leftOut: (part: OptionalPart) => void,
): CoverageSource | null {
  if (CoverageSource.safeParse(source).success) return source;
  const part = OPTIONAL_PARTS.find((p) => p in source);
  if (part === undefined) return null;
  const { [part]: _, ...rest } = source as CoverageSource & Record<typeof part, unknown>;
  if (!CoverageSource.safeParse(rest).success) return null;
  leftOut(part);
  return rest as CoverageSource;
}

/**
 * The record without what its schema refuses. One that does not validate cannot be written with the
 * run's end, which would leave the search open, so a fault costs the least it can: an optional part,
 * named to `leftOut` (P2-V3-f1), else its source (P2-V3-f2). Past the most the record holds, engine
 * names go first, the last of them before the others: an instance chooses those, and what a person is
 * shown counts the shops. `sourcesLeftOut` says how many sources went.
 */
export function soundCoverage(
  record: CoverageRecord,
  leftOut: (part: OptionalPart) => void,
): CoverageRecord {
  const valid = new Map<string, CoverageSource>();
  for (const whole of record.sources) {
    const source = soundSource(whole, leftOut);
    if (source === null) continue;
    const key = coverageSourceKey(source);
    if (!valid.has(key)) valid.set(key, source);
  }
  let sources = [...valid.values()];
  if (sources.length > MAX_COVERAGE_SOURCES) {
    const isEngine = (s: CoverageSource) => s.kind === 'web_search';
    const byNeed = [...sources.filter((s) => !isEngine(s)), ...sources.filter(isEngine)];
    const kept = new Set(byNeed.slice(0, MAX_COVERAGE_SOURCES));
    sources = sources.filter((s) => kept.has(s));
  }
  const { modelSteps } = record;
  const stepsSound = CoverageRecord.shape.modelSteps.safeParse(modelSteps).success;
  if (!stepsSound) leftOut('modelSteps');
  const missing = record.sources.length - sources.length;
  return {
    sources,
    ...(stepsSound && modelSteps !== undefined ? { modelSteps } : {}),
    ...(missing > 0 ? { sourcesLeftOut: missing } : {}),
  };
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
