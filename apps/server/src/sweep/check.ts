// One listing's check, start to finish (S§5.8 "Per-listing scheduling", S§2 invariants 3, 4, 10).
// No model anywhere; the network is reached only through the injected fetcher.
//
// Order, and why:
// 1. Claim (one IMMEDIATE transaction): the listing must exist, be tracked by an active watch (else
//    its next_check_at is cleared) and be due; its next_check_at moves CLAIM_LEASE_MS ahead, so
//    another sweep does not read it meanwhile and a check that dies leaves it due again.
// 2. Resume: an observation newer than listing_check.last_read_at was written by a check that died
//    before its evaluation finished (a read's time is always strictly after last_read_at, see
//    step 4, so "newer" holds even when the clock stepped back). It is evaluated now (events are keyed by observation, so the
//    part that had run records nothing twice), then listing_check is brought up to it.
// 3. Read through the ladder under a per-check deadline, the job's signal and a request budget,
//    with the user's market (no market: the check does not run, S§2.3). The variant selector is
//    the listing's pinned variant, else its stored options, else none (rows.ts `selectorOf`).
//    A read that took a variant by default (S§5.2) is kept only as the listing's first priced
//    read, and its variant is pinned in transaction A; on a listing with prices it is a failed read.
//    An answer of the platform's own endpoint that states another product by the platform's ids, and
//    a page read whose request ended at no product's page or at that other product's (also where the
//    endpoint is silent now and called the page so before), is no read of this listing (own.ts, S§5.8
//    "Another product at the listing's address"): a failed read, whose cause says which of the two it
//    was (`refusalCause`).
// 4a. A read: transaction A writes the observation (append-only, one row per read, with the
//    condition and title this read stated: rows.ts `statedBy`), the listing
//    (last_seen_at, errors reset, fields adopted only while unknown, the default variant's pin
//    while there is none, the variants the read saw) and the store's health; then
//    every watch is evaluated (evaluate.ts, one transaction per watch); then transaction C writes
//    listing_check (last_read_at, errors cleared, next_check_at). listing_check is written last
//    on purpose: until C commits, last_read_at < the observation's time marks it unevaluated (step
//    2), and the failed-read marker the evaluation needs (last_error, last_read_at: the state before
//    this read) is still there.
// 4b. A failed read (S§2.10): no observation, nothing a user sees as a price changes, no alert is
//    evaluated. listing.consecutive_errors + 1, listing_check error columns, store health, the
//    re-discovery queue, and one structured log record with the reason, detail, fetch outcome and
//    candidates. The next check backs off with that count, but for a read that ended at another
//    product (`other_id_elsewhere`): it counts, and the next check comes after an hour at most.
//    A failed read is also judged for a gone page (gone.ts, S§5.8 "Gone listings"): the first gone
//    read since the page last answered starts listing_check.gone_since and each one adds to
//    gone_reads; at least GONE_CONFIRM_READS of them spanning at least GONE_CONFIRM_SPAN_MS confirm
//    it, in the same transaction: listing.gone_at, the next check GONE_RECHECK_MS later, the page
//    blocked for every watch that follows the listing (any role, not archived), the reference of
//    each watch that tracks it recomputed without it, and the lookup of each such watch queued
//    (the replacement search, watches/service.ts), or, when it is already queued, asked for once
//    more (`lookup_generation`), so a run already under way is followed by one that sees the gone
//    listing. A failed read whose page answered at its own URL (no price, several prices, a refused
//    default variant) or whose product endpoint answered starts the count again; an uncorroborated
//    redirect (a weak signal) and any other failed read neither count nor reset; an observed read
//    clears it. A redirect to another product page of the store is kept as listing_check.moved_to.
// 4c. A read refused before it reached the store (the host is closed: host_limit; the budget) is
//    not a failure of the listing: only next_check_at moves, to when the host opens. A read whose
//    own request the store answered 429 did reach it: it is a failed read (`rate_limited`, 4b),
//    though the pause that 429 began then refused the read's next request. Put off instead, it
//    asked a store that gives no Retry-After every minute, with no error counted (P2-S3).
// 4d. Aborted: nothing is written and the listing is left due as it was. So ends a read during which a
//    person gave the listing another product id (watches/service.ts `setProductNumber`): it was
//    judged by the id before, and the listing is due at once.
// A listing confirmed gone is read only when due (once every GONE_RECHECK_MS; a forced check does
// not read it sooner). An observed read, or a failed one whose page answered, brings it back: its
// gone_at and the blocks its confirmation caused are cleared, in the read's own transaction, so the
// evaluation that follows counts it again.

import { buildObservationRecord } from '@agentic-dasher/core';
import { type Database, schema } from '@agentic-dasher/db';
import type { Fetcher, FetcherResult } from '@agentic-dasher/fetch';
import {
  ABORT_CODE,
  bindReaderGet,
  createRequestBudget,
  MAX_HOST_PAUSE_MS,
} from '@agentic-dasher/fetch';
import {
  type FetchOutcome,
  type GoneReason,
  ListingCurrency,
  type OtherProductPage,
  type ReadFailureCause,
  type StorePlatform,
  VariantPin,
  type VariantsSeen,
} from '@agentic-dasher/shared';
import {
  createSteeringMemory,
  type EndpointReader,
  type ListingReadResult,
  type Market,
  magentoReader,
  type ReaderContext,
  type ReadRequest,
  readListing,
  type StatedProduct,
  type SteeringMemory,
  shopifyReader,
  wooReader,
} from '@agentic-dasher/sources';
import { and, asc, eq, gte, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import {
  directPlatformEvidence,
  fingerprintPlatformEvidence,
  marketPrefixOf,
} from '../directory/storefront.ts';
import {
  type EvaluationContext,
  evaluateObservation,
  refreshReference,
  type WatchEvaluation,
} from './evaluate.ts';
import {
  endedAtListingPage,
  type GoneSignal,
  goneSignal,
  NO_GONE_SIGNAL,
  PAGE_ANSWERED,
  type PageFetchSeen,
  type ProductEndpointSeen,
  pageUrlOf,
  productEndpointOf,
  sameEndpoint,
} from './gone.ts';
import { CODE_ONLY_VERSIONS, recordReadIdentity, type VerdictVersions } from './identity.ts';
import { errorSummary, type SweepLogger, stderrLogger } from './log.ts';
import { afterRead, elsewhereOf, ownSkuOf, wordEnded } from './other-product.ts';
import {
  elsewhereAfter,
  productIdToKeep,
  sameProductPage,
  skusOf,
  strangerAt,
  type Whose,
  whoseAnswer,
} from './own.ts';
import {
  CHECK_DEADLINE_MS,
  CHECK_REQUEST_BUDGET,
  CLAIM_LEASE_MS,
  checkInterval,
  DEFERRED_RETRY_MS,
  errorBackoff,
  failureCause,
  GONE_CONFIRM_READS,
  GONE_CONFIRM_SPAN_MS,
  GONE_PROOF_MAX_AGE_MS,
  GONE_RECHECK_MS,
  GONE_STOREWIDE_WINDOW_MS,
  iso,
  REDISCOVERY_AFTER_ERRORS,
  REDISCOVERY_ERROR_SPAN_MS,
  REDISCOVERY_MIN_GAP_MS,
} from './policy.ts';
import { addressOf, logRedirectedRead, noteServed, type ServedAnswer } from './redirected.ts';
import {
  activeTrackingWatchIds,
  type CheckRow,
  checkOf,
  immediate,
  type ListingRow,
  latestObservation,
  listingById,
  listingSinceOf,
  type StoreRow,
  seenOf,
  selectorOf,
  statedBy,
  steeringFailuresOf,
  storeById,
  titlesOf,
  watchById,
} from './rows.ts';

/** `readListing` of packages/sources, injectable so tests can script reads. */
export type ReadListingFn = (
  request: ReadRequest,
  endpointReaders: readonly EndpointReader[],
  context: ReaderContext,
) => Promise<ListingReadResult>;

export interface SweepDeps {
  readonly db: Database;
  /** The composed fetcher (packages/fetch createFetcher): the only way to the network. */
  readonly fetcher: Fetcher;
  /** Epoch milliseconds. */
  readonly now?: () => number;
  /** The user's market (the settings service backs it); null while none is set. */
  readonly market: () => Market | null;
  /** The check interval setting in ms (S§5.8: default 30 min, floor 5 min); null for the default. */
  readonly checkIntervalMs?: () => number | null;
  readonly readListing?: ReadListingFn;
  /** The endpoint readers of the ladder; default the platform readers (Shopify, Woo, Magento). */
  readonly endpointReaders?: readonly EndpointReader[];
  readonly logger?: SweepLogger;
  /** The versions a cached verdict must match (S§5.4); default: code verdicts only. */
  readonly verdictVersions?: () => VerdictVersions;
  readonly checkDeadlineMs?: number;
  readonly checkRequestBudget?: number;
  /** For tests and diagnostics: called after an observation's transaction commits. */
  readonly hooks?: { readonly afterObservationWritten?: (observationId: number) => void };
}

export type CheckOutcome =
  | {
      readonly kind: 'read';
      readonly observationId: number;
      readonly evaluations: readonly WatchEvaluation[];
      readonly nextCheckAt: string;
    }
  | {
      readonly kind: 'failed';
      readonly cause: ReadFailureCause;
      /** The ladder's reason, `reader_error` (the reader threw) or `not_a_record`. */
      readonly reason: string;
      /** GONE_RECHECK_MS later while the listing is confirmed gone. */
      readonly nextCheckAt: string;
      /** Watches whose lookup was queued again for re-discovery. */
      readonly rediscoveryQueued: readonly number[];
      /** What the read said of the page (gone.ts); null when nothing. */
      readonly gone: GoneOutcome | null;
    }
  | {
      readonly kind: 'deferred';
      readonly reason: 'host_closed' | 'budget';
      readonly nextCheckAt: string;
    }
  | { readonly kind: 'aborted' }
  | {
      readonly kind: 'skipped';
      readonly why: 'missing' | 'not_tracked' | 'not_due' | 'in_flight' | 'no_market' | 'gone';
    };

/**
 * What a failed read said of the page (S§5.8 "Gone listings"): a gone read, a weak signal (a
 * redirect the product endpoint did not corroborate), the other product page it moved to, or a
 * gone listing whose page answered again.
 */
export type GoneOutcome =
  | {
      readonly kind: 'gone';
      readonly reason: GoneReason;
      /** The first gone read since the page last answered. */
      readonly since: string;
      /** The gone reads since then, this one included. */
      readonly reads: number;
      /** This read confirmed it: the listing is now gone and blocked. */
      readonly confirmed: boolean;
      /** listing.gone_at after this read: null while not confirmed. */
      readonly goneAt: string | null;
      /** Why a confirmation was withheld (S§5.8 guard (ii)); null when it was not. */
      readonly withheld: 'store_wide' | null;
    }
  | { readonly kind: 'weak'; readonly reason: GoneReason }
  | { readonly kind: 'moved'; readonly to: string }
  | { readonly kind: 'back' };

export interface CheckResult {
  readonly listingId: number;
  readonly outcome: CheckOutcome;
  /** Evaluations of an observation a previous check wrote and did not finish evaluating. */
  readonly resumed: readonly WatchEvaluation[];
}

export interface CheckOptions {
  readonly signal?: AbortSignal;
  /** Check even when not due (a refresh, the first check after a lookup). */
  readonly force?: boolean;
}

const inFlight = new WeakMap<Database, Set<number>>();

/**
 * Failed currency steers held per database (S§5.2 "Currency steering", review of PR 55 L2), in
 * process memory: a restart forgets them, and each held store is asked once more after one.
 */
const steeringMemories = new WeakMap<Database, SteeringMemory>();

function steeringMemory(db: Database): SteeringMemory {
  let memory = steeringMemories.get(db);
  if (memory === undefined) {
    memory = createSteeringMemory();
    steeringMemories.set(db, memory);
  }
  return memory;
}

/** The page is there: the run of gone reads and a moved page are cleared. */
const PAGE_THERE = { goneSince: null, goneReason: null, goneReads: null, movedTo: null } as const;

/**
 * Whether the store's product endpoint answered for a product (an `api` platform_json observation
 * of any listing of the store, same host and market prefix) at or after `sinceIso`. The dated proof
 * of S§5.8 "Gone listings": an observation is only written when the endpoint answered with the
 * product, and its `observed_at` is when it did. A store recorded as another platform has none.
 */
function endpointAnsweredSince(db: Database, store: StoreRow, sinceIso: string): boolean {
  if (store.platform !== 'shopify' && store.platform !== 'unknown') return false;
  // Any origin, on purpose (not `sweepObservation`): a search's read through the endpoint is a fact about the store, not a price the rules decide on.
  const o = schema.priceObservation;
  const l = schema.listing;
  return (
    db.orm
      .select({ id: o.id })
      .from(o)
      .innerJoin(l, eq(l.id, o.listingId))
      .where(
        and(
          eq(l.storeId, store.id),
          eq(o.readPath, 'platform_json'),
          eq(o.rung, 'api'),
          gte(o.observedAt, sinceIso),
        ),
      )
      .limit(1)
      .get() !== undefined
  );
}

/**
 * Guard (i) of S§5.8 "Gone listings" (the orchestrator's rule after the third review): a product
 * endpoint's 404 corroborates a redirect only on fresh proof that the store's endpoint answers for
 * products that exist: it answered for one no more than GONE_PROOF_MAX_AGE_MS before the run of gone
 * reads began (`runStart`), or since. A platform the fingerprint inferred, or a `direct_read`
 * evidence string with no dated read behind it, is no proof: a store that went headless or behind a
 * bot wall answers 404 for every product.
 */
function endpointProven(db: Database, store: StoreRow, runStart: string): boolean {
  return endpointAnsweredSince(db, store, iso(Date.parse(runStart) - GONE_PROOF_MAX_AGE_MS));
}

/**
 * Guard (ii): another listing of the store has a run of redirect gone reads (open, or confirmed)
 * that began within GONE_STOREWIDE_WINDOW_MS of this run's start, and the store's endpoint has
 * answered for no product since this run began: the store, not the product, changed. Also read by
 * the watch view, to say why a run that meets the rule is not confirmed.
 */
export function storeWideGone(
  db: Database,
  store: StoreRow,
  listingId: number,
  runStart: string,
): boolean {
  if (endpointAnsweredSince(db, store, runStart)) return false;
  const lc = schema.listingCheck;
  const l = schema.listing;
  const start = Date.parse(runStart);
  return db.orm
    .select({ since: lc.goneSince })
    .from(lc)
    .innerJoin(l, eq(l.id, lc.listingId))
    .where(
      and(
        eq(l.storeId, store.id),
        ne(l.id, listingId),
        isNotNull(lc.goneSince),
        inArray(lc.goneReason, ['redirected_home', 'redirected_listing']),
      ),
    )
    .all()
    .some((r) => Math.abs(Date.parse(r.since as string) - start) <= GONE_STOREWIDE_WINDOW_MS);
}

/** A page's key for "the same page": host without `www.`, path without a trailing slash, any case. */
function pageKey(raw: string): string | null {
  const url = URL.parse(pageUrlOf(raw));
  if (url === null) return null;
  return `${url.hostname.toLowerCase().replace(/^www\./, '')}${url.pathname.toLowerCase().replace(/\/+$/, '')}`;
}

/** When a listing confirmed gone is read next: GONE_RECHECK_MS after its last read, not before now. */
function goneRecheckAt(check: CheckRow, goneAt: string, nowMs: number): string {
  const last = Date.parse(check.lastReadAt ?? goneAt);
  return iso(Math.max(nowMs, last + GONE_RECHECK_MS));
}

/** The identifiers a read states, merged over the listing's: the latest stated value of each. */
function identifiersAfter(
  previous: ListingRow['identifiers'],
  read: { brand: string | null; mpn: string | null; gtin: string | null },
): ListingRow['identifiers'] {
  const keep = (v: string | null, max: number): string | null => {
    const t = v?.trim() ?? '';
    return t !== '' && t.length <= max ? t : null;
  };
  const next = {
    brand: keep(read.brand, 200) ?? previous?.brand ?? null,
    mpn: keep(read.mpn, 64) ?? previous?.mpn ?? null,
    gtin: keep(read.gtin, 32) ?? previous?.gtin ?? null,
  };
  if (next.brand === null && next.mpn === null && next.gtin === null) return previous ?? null;
  return next;
}

const PLATFORM_READERS_BY_NAME: readonly (readonly [EndpointReader, StorePlatform])[] = [
  [shopifyReader, 'shopify'],
  [wooReader, 'woo'],
  [magentoReader, 'magento'],
];

/** The platform readers, each noting its platform when it reads (store.platform is learnt so). */
function platformReaders(note: (platform: StorePlatform) => void): EndpointReader[] {
  return PLATFORM_READERS_BY_NAME.map(([reader, platform]) => ({
    method: reader.method,
    applies: (request) => reader.applies(request),
    read: async (request, context) => {
      const outcome = await reader.read(request, context);
      if (outcome.kind === 'read') note(platform);
      return outcome;
    },
  }));
}

/** What the endpoint readers' answers stated of the product in one check (own.ts). */
interface EndpointProduct {
  /** The product answered with, unless it is another one's. */
  stated: StatedProduct | null;
  /** What `stated` was judged, before anything of this read was stored. */
  judged: Whose;
  /** The other product the endpoint answered with. */
  other: StatedProduct | null;
}

/**
 * The endpoint readers, each answer judged before the ladder sees it (own.ts): one that states
 * another product by the platform's ids carries no read and no figure of it. At the listing's own
 * address that ends the ladder (the page there is the other product's too); at another address the
 * listing's page is asked, which may still be its own.
 */
function judgedReaders(
  readers: readonly EndpointReader[],
  listing: ListingRow,
  titles: () => readonly string[],
  seen: EndpointProduct,
): EndpointReader[] {
  return readers.map((reader) => ({
    method: reader.method,
    applies: (request) => reader.applies(request),
    read: async (request, context) => {
      const outcome = await reader.read(request, context);
      if (outcome.kind === 'not_applicable' || outcome.product === undefined) return outcome;
      const { product } = outcome;
      const judged = whoseAnswer(listing, product, titles);
      if (judged.whose !== 'other') {
        seen.stated = product;
        seen.judged = judged;
        return outcome;
      }
      seen.other = product;
      return {
        kind: 'no_read',
        method: reader.method,
        reason: 'no_price',
        detail: `another product answers for the listing: the platform states product ${product.id} at ${addressOf(product.url)}, the listing is product ${listing.platformProductId}`,
        candidates: [],
        fetch: null,
        product,
        ...(sameProductPage(listing.urlCanonical, product.url) ? { final: true } : {}),
      };
    },
  }));
}

/**
 * The cause of a failed read whose request was answered by something else than the listing's own
 * product (S§5.8 "Another product at the listing's address"), so that the watch page can say so; null
 * for any other failure, a fetch that failed, and the listing's own page answering without a usable
 * price, which keep their own (policy.ts `failureCause`). It only names the failure: nothing else is
 * decided by it.
 */
function refusalCause(
  result: ListingReadResult | { readonly kind: 'error' },
  listing: ListingRow,
  other: Pick<StatedProduct, 'url'> | null,
  atListingPage: boolean,
  endedAt: string | null,
): ReadFailureCause | null {
  if (result.kind !== 'failed' || result.reason === 'fetch_failed') return null;
  if (atListingPage) return 'not_a_product_page';
  if (other === null) return null;
  // The listing's own page answered: what that page lacked is what failed the read.
  if (endedAt !== null && sameProductPage(listing.urlCanonical, endedAt)) return null;
  return sameProductPage(listing.urlCanonical, other.url) ? 'other_id_here' : 'other_id_elsewhere';
}

/** Checks one listing (see the header). Never throws for a store's failure; a database error throws. */
export async function checkListing(
  deps: SweepDeps,
  listingId: number,
  options: CheckOptions = {},
): Promise<CheckResult> {
  const { db } = deps;
  const busy = inFlight.get(db) ?? new Set<number>();
  inFlight.set(db, busy);
  if (busy.has(listingId))
    return { listingId, outcome: { kind: 'skipped', why: 'in_flight' }, resumed: [] };
  busy.add(listingId);
  try {
    return await runCheck(deps, listingId, options);
  } finally {
    busy.delete(listingId);
  }
}

interface Claimed {
  readonly listing: ListingRow;
  readonly store: StoreRow;
  readonly check: CheckRow;
  /** next_check_at before the claim, restored when the check is aborted. */
  readonly previousNext: string | null;
  readonly lease: string;
}

async function runCheck(
  deps: SweepDeps,
  listingId: number,
  options: CheckOptions,
): Promise<CheckResult> {
  const { db } = deps;
  const now = deps.now ?? Date.now;
  const log = deps.logger ?? stderrLogger;
  const skipped = (why: Extract<CheckOutcome, { kind: 'skipped' }>['why']): CheckResult => ({
    listingId,
    outcome: { kind: 'skipped', why },
    resumed: [],
  });

  const market = deps.market();
  if (market === null) return skipped('no_market');

  const claim = immediate(db, (): Claimed | Extract<CheckOutcome, { kind: 'skipped' }>['why'] => {
    const nowIso = iso(now());
    const listing = listingById(db, listingId);
    if (listing === undefined) return 'missing';
    const store = storeById(db, listing.storeId);
    if (store === undefined) return 'missing';
    const lc = schema.listingCheck;
    let check = checkOf(db, listingId);
    if (activeTrackingWatchIds(db, listingId).length === 0) {
      if (check !== undefined && check.nextCheckAt !== null) {
        db.orm.update(lc).set({ nextCheckAt: null }).where(eq(lc.listingId, listingId)).run();
      }
      return 'not_tracked';
    }
    if (check === undefined) {
      check = {
        listingId,
        nextCheckAt: nowIso,
        lastReadAt: null,
        firstErrorAt: null,
        lastError: null,
        ...PAGE_THERE,
      };
      db.orm.insert(lc).values(check).run();
    }
    const due = check.nextCheckAt !== null && check.nextCheckAt <= nowIso;
    // Confirmed gone: read only on its weekly re-read, which a forced check does not bring forward.
    if (listing.goneAt !== null && !due) {
      if (check.nextCheckAt === null) {
        const nextCheckAt = goneRecheckAt(check, listing.goneAt, now());
        db.orm.update(lc).set({ nextCheckAt }).where(eq(lc.listingId, listingId)).run();
      }
      return 'gone';
    }
    if (!options.force && !due) return 'not_due';
    const lease = iso(now() + CLAIM_LEASE_MS);
    db.orm.update(lc).set({ nextCheckAt: lease }).where(eq(lc.listingId, listingId)).run();
    return { listing, store, check, previousNext: check.nextCheckAt, lease };
  });
  if (typeof claim === 'string') return skipped(claim);

  const ctx: EvaluationContext = {
    db,
    now,
    market,
    versions: deps.verdictVersions?.() ?? CODE_ONLY_VERSIONS,
    log,
  };

  // 2. Resume an observation whose evaluation did not finish.
  let check = claim.check;
  let resumed: WatchEvaluation[] = [];
  const pending = latestObservation(db, listingId);
  if (
    pending !== undefined &&
    (check.lastReadAt === null || pending.observedAt > check.lastReadAt)
  ) {
    resumed = evaluateObservation(ctx, {
      listingId,
      observationId: pending.id,
      failedBeforeAt: check.lastError !== null ? check.lastReadAt : null,
    });
    check = immediate(db, () => {
      const lc = schema.listingCheck;
      const patch = {
        lastReadAt: pending.observedAt,
        firstErrorAt: null,
        lastError: null,
        ...PAGE_THERE,
      };
      db.orm.update(lc).set(patch).where(eq(lc.listingId, listingId)).run();
      return { ...check, ...patch };
    });
    log({
      level: 'warn',
      event: 'resumed_evaluation',
      at: iso(now()),
      listingId,
      observationId: pending.id,
      watches: resumed.length,
    });
  }

  // 3. The read.
  const signal = options.signal ?? new AbortController().signal;
  const interval = checkInterval(deps.checkIntervalMs?.());
  let closedUntil: number | null = null;
  let retryUntil: number | null = null;
  const optional: { wait: number | null } = { wait: null };
  /** When a stated Retry-After opens the host: an hour from now at most, as its pacing (S§5.1). */
  const reopens = (retryAfterMs: number) => now() + Math.min(retryAfterMs, MAX_HOST_PAUSE_MS);
  let learnt: StorePlatform | null = null;
  /** What each request of this read was answered, a steering request's answer included. */
  const answers: FetchOutcome[] = [];
  const served: ServedAnswer[] = [];
  const bound = bindReaderGet(deps.fetcher, {
    pageKind: 'product',
    deadline: now() + (deps.checkDeadlineMs ?? CHECK_DEADLINE_MS),
    signal,
    budget: createRequestBudget(deps.checkRequestBudget ?? CHECK_REQUEST_BUDGET),
  });
  // Treat a price as directory evidence only when its rung read from the listing's storefront.
  const directResponses = new Map<'api' | 'http', string | null>();
  // What the gone signal reads (gone.ts): the page fetch of the listing's own URL, and what the
  // platform's own product endpoint of the listing answered (an answer for the product wins over a
  // 404 of another request to it).
  let page: PageFetchSeen | null = null;
  let productEndpoint: ProductEndpointSeen = null;
  const ownPage = pageUrlOf(claim.listing.urlCanonical);
  const context: ReaderContext = {
    get: async (request) => {
      const result: FetcherResult = await bound(request);
      answers.push(result.outcome);
      noteServed(served, request, result);
      // A currency steering request (optional) gives the store no directory evidence, and its
      // wait (a 429, a closed host) counts only when the read then failed (review of PR 55, L1
      // and L2; a needed steer's passing failure is a failed read, its re-review M-A).
      if (request.optional === true) {
        if (result.closedUntil !== null) {
          optional.wait = Math.max(optional.wait ?? 0, result.closedUntil);
        }
        if (result.outcome.kind === 'rate_limited' && result.outcome.retryAfterMs !== null) {
          optional.wait = Math.max(optional.wait ?? 0, reopens(result.outcome.retryAfterMs));
        }
        return result;
      }
      // Not a steering request: the gone signal reads it (gone.ts).
      if (request.rung === 'http' && pageUrlOf(request.url) === ownPage) {
        page = { outcome: result.outcome, finalUrl: result.response?.finalUrl ?? null };
      } else if (
        request.rung === 'api' &&
        productEndpointOf(claim.listing.urlCanonical, request.url)
      ) {
        const answered =
          result.outcome.kind === 'ok' &&
          result.response !== null &&
          productEndpointOf(claim.listing.urlCanonical, result.response.finalUrl);
        if (answered) productEndpoint = 'ok';
        else if (
          // A 404 counts only at the endpoint asked: one after a redirect (another market's)
          // says nothing of this product.
          result.outcome.kind === 'not_found' &&
          result.response !== null &&
          sameEndpoint(request.url, result.response.finalUrl) &&
          productEndpoint === null
        ) {
          productEndpoint = 'not_found';
        }
      }
      if (result.outcome.kind === 'ok' && result.response !== null) {
        const received = URL.parse(result.response.finalUrl);
        const origin =
          received?.hostname === claim.store.host &&
          marketPrefixOf(received.pathname) === claim.store.marketPrefix
            ? received.origin
            : null;
        const previous = directResponses.get(request.rung);
        directResponses.set(
          request.rung,
          previous === undefined || previous === origin ? origin : null,
        );
      }
      if (result.closedUntil !== null) closedUntil = Math.max(closedUntil ?? 0, result.closedUntil);
      if (result.outcome.kind === 'rate_limited' && result.outcome.retryAfterMs !== null) {
        retryUntil = Math.max(retryUntil ?? 0, reopens(result.outcome.retryAfterMs));
      }
      return result;
    },
    now,
    steering: steeringMemory(db),
  };
  const { listing, store } = claim;
  const baseCurrency = ListingCurrency.safeParse(store.baseCurrency);
  const listingCurrency = ListingCurrency.safeParse(listing.currency);
  const listingSince = listingSinceOf(db, listing);
  const request: ReadRequest = {
    url: listing.urlCanonical,
    market,
    store: {
      platform: store.platform,
      marketPrefix: store.marketPrefix,
      country: store.country,
      baseCurrency: baseCurrency.success ? baseCurrency.data : 'unknown',
      locale: null,
    },
    variant: selectorOf(listing),
    // Currency belongs to the listing (S§2.2): a read is steered to the currency it adopted.
    listingCurrency: listingCurrency.success ? listingCurrency.data : 'unknown',
    // A listing with no currency yet gives up currency steering after repeated failed checks.
    failedChecks: steeringFailuresOf(listing),
    // …and only 24 h after a watch began tracking it (watch_listing.tracked_since, migration 0014;
    // a search may have written the listing days before), else after it was first seen.
    ...(listingSince === undefined ? {} : { listingSince }),
  };
  const endpointProduct: EndpointProduct = {
    stated: null,
    judged: { whose: 'unknown' },
    other: null,
  };
  const readers = judgedReaders(
    deps.endpointReaders ??
      platformReaders((p) => {
        learnt = p;
      }),
    listing,
    () => titlesOf(db, listing),
    endpointProduct,
  );

  let result: ListingReadResult | { readonly kind: 'error'; readonly error: unknown };
  try {
    result = await (deps.readListing ?? readListing)(request, readers, context);
  } catch (error) {
    result = { kind: 'error', error };
  }

  // A page read is refused where its request ended at a page that is no product's, or at one that the
  // endpoint calls another product's, now or by its last word of that page (own.ts).
  const endedAt = (page as PageFetchSeen | null)?.finalUrl ?? null;
  const endedElsewhere = endedAt !== null && !sameProductPage(listing.urlCanonical, endedAt);
  const ownAnswer = endpointProduct.judged.whose === 'own' ? endpointProduct.stated : null;
  const readAt = iso(now());
  const known = { ...listing, sku: ownSkuOf(listing) };
  const elsewhere = elsewhereAfter(known, elsewhereOf(listing), {
    own: ownAnswer,
    other: endpointProduct.other,
    shown:
      (ownAnswer !== null && sameProductPage(listing.urlCanonical, ownAnswer.url)) ||
      (result.kind === 'read' &&
        result.read.rung === 'http' &&
        endedAt !== null &&
        !endedElsewhere),
    at: readAt,
  });
  const named = endpointProduct.other;
  const remembered =
    endedAt === null
      ? null
      : strangerAt(
          listing,
          elsewhere,
          endedAt,
          result.kind === 'read' ? result.read.title : null,
          readAt,
        );
  const strangers =
    remembered !== null ||
    (named !== null && endedAt !== null && sameProductPage(named.url, endedAt));
  /** The other product that answered for the listing: the endpoint's of this check, else the page's. */
  const other = named ?? remembered;
  const atListingPage =
    endedAt !== null && endedAtListingPage(listing.urlCanonical, store.marketPrefix, endedAt);
  let pageRefused = false;
  if (result.kind === 'read' && result.read.rung === 'http' && endedAt !== null) {
    if (strangers || atListingPage) {
      pageRefused = true;
      result = {
        kind: 'failed',
        reason: 'no_price',
        detail: `the page read is not the listing's: its request ended at ${addressOf(endedAt)}, ${strangers ? 'which the platform says is another product' : "which is no product's page"}`,
        fetch: null,
        methods: result.methods,
        candidates: result.candidates,
      };
    }
  }

  // Asked here, before a read taken by default is refused below: that page was read, and not refused
  // as another product's.
  const refusedAs = refusalCause(result, listing, other, atListingPage, endedAt);

  const aborted =
    signal.aborted ||
    listingById(db, listingId)?.platformProductId !== listing.platformProductId ||
    (result.kind === 'failed' &&
      result.fetch?.kind === 'network_error' &&
      result.fetch.code === ABORT_CODE);
  if (aborted) {
    immediate(db, () => {
      const lc = schema.listingCheck;
      db.orm
        .update(lc)
        .set({ nextCheckAt: claim.previousNext ?? iso(now()) })
        .where(and(eq(lc.listingId, listingId), eq(lc.nextCheckAt, claim.lease)))
        .run();
    });
    return { listingId, outcome: { kind: 'aborted' }, resumed };
  }

  // The read time is strictly after the last one (a millisecond after it when the clock is behind),
  // never equal: the resume test of step 2 is "newer than last_read_at", so an observation carrying
  // exactly last_read_at (a clock stepped back, then a crash before its evaluation) would never be
  // evaluated (finding 8 of the review of 2026-11-25). Strictly increasing read times keep that
  // test exact without a schema change: an observation is unevaluated if and only if it is newer
  // than last_read_at. It also keeps a listing's observations, failed reads and alerts in one order.
  const atMs = Math.max(now(), check.lastReadAt === null ? 0 : Date.parse(check.lastReadAt) + 1);
  const at = iso(atMs);
  if (result.kind !== 'read' && optional.wait !== null) {
    retryUntil = Math.max(retryUntil ?? 0, optional.wait);
  }
  const later = (base: number) => iso(Math.max(base, closedUntil ?? 0, retryUntil ?? 0));

  if (result.kind === 'failed' && result.reason === 'fetch_failed') {
    const f = result.fetch;
    const unsent =
      f?.kind === 'refused_by_policy' && (f.reason === 'host_limit' || f.reason === 'budget');
    const limited = answers.find((a) => a.kind === 'rate_limited');
    if (unsent && limited !== undefined) {
      // The store answered this read 429, and only then was its next request refused (4c).
      result = {
        ...result,
        fetch: limited,
        detail: `${result.detail}, after the store answered 429 to this read's own request`,
      };
    } else if (unsent) {
      const nextCheckAt = later(atMs + (closedUntil === null ? DEFERRED_RETRY_MS : 0));
      immediate(db, () => {
        const lc = schema.listingCheck;
        db.orm.update(lc).set({ nextCheckAt }).where(eq(lc.listingId, listingId)).run();
      });
      log({
        level: 'info',
        event: 'deferred_read',
        at,
        listingId,
        host: store.host,
        reason: f.reason,
        nextCheckAt,
      });
      return {
        listingId,
        outcome: {
          kind: 'deferred',
          reason: f.reason === 'budget' ? 'budget' : 'host_closed',
          nextCheckAt,
        },
        resumed,
      };
    }
  }

  // A title alone made an answer with a new product id the listing's own (own.ts): the product made
  // again, or another one under the same title. The record is how the owner learns which is commoner.
  const { stated, judged } = endpointProduct;
  if (stated !== null && judged.whose === 'own' && judged.by === 'title') {
    log({
      level: 'info',
      event: 'product_id_by_title',
      at,
      listingId,
      platform: store.platform,
      skus: skusOf(listing, stated),
      wasGone: listing.goneAt !== null,
    });
  }

  // The gone signal (gone.ts) of a read the ladder itself failed; a read turned into a failure
  // below (a refused default, no record) was a product page that answered.
  // An endpoint that answered with another product did not answer for this one; and on a listing
  // confirmed gone, an answer that states no product (an HTML page, `{}`, a product without variants)
  // is no answer for it either. On a live listing a refused page read keeps the count as the read
  // would have, unless the endpoint said, now or before, that another product is there.
  const endpointSeen: ProductEndpointSeen =
    endpointProduct.other !== null
      ? 'not_found'
      : listing.goneAt !== null && productEndpoint === 'ok' && endpointProduct.stated === null
        ? null
        : productEndpoint;
  const gone: GoneSignal =
    result.kind === 'read' || (pageRefused && listing.goneAt === null && other === null)
      ? PAGE_ANSWERED
      : result.kind === 'failed'
        ? goneSignal(result, {
            url: listing.urlCanonical,
            marketPrefix: store.marketPrefix,
            page,
            productEndpoint: endpointSeen,
            endpointProven: endpointProven(db, store, check.goneSince ?? at),
          })
        : NO_GONE_SIGNAL;

  // 4a'. A variant taken by default (the cheapest; S§5.2, the owner's ruling of 2026-11-29) is
  // pinned with the sweep's first observation of the listing, with a price or without, and only
  // then (a search's observation does not count): a listing the sweep has observed has the history
  // of one variant, and a default taken now could be another one (a variant the store added, or a
  // pin that could not be kept), so that read fails as `variant_not_found` instead.
  let pin: VariantPin | null = null;
  // The variants a refused default saw, none of them tracked: recorded with the failed read so
  // the person can choose one (S§5.12).
  let refusedSeen: VariantsSeen | null = null;
  if (result.kind === 'read' && result.read.variants?.byDefault === true) {
    const chosen = result.read.variants.chosen;
    const base =
      chosen === null
        ? null
        : {
            by: 'default',
            key: chosen.key,
            selector: chosen.selector,
            label: chosen.label,
            named: chosen.named,
          };
    // The read's options go with the pin for the matcher (S§5.4), when they fit the schema.
    const options = result.read.variant;
    const withOptions =
      base === null || Object.keys(options).length === 0
        ? null
        : VariantPin.safeParse({ ...base, options });
    const parsed = withOptions?.success
      ? withOptions
      : base === null
        ? null
        : VariantPin.safeParse(base);
    const history = latestObservation(db, listingId) !== undefined;
    if (parsed?.success && !history && claim.listing.variantPin == null) pin = parsed.data;
    else {
      const seen = seenOf(result.read, at);
      refusedSeen = seen === null ? null : { ...seen, chosen: null };
      result = {
        kind: 'failed',
        reason: 'variant_not_found',
        detail: history
          ? 'the read took a variant by default, and the listing already has reads of the variant it tracks'
          : 'the read took a variant by default that cannot be pinned: it named none, or the listing is pinned already',
        fetch: null,
        methods: result.methods,
        candidates: result.candidates,
      };
    }
  }

  // 4a. A read.
  if (result.kind === 'read') {
    const read = result.read;
    const record = buildObservationRecord({ ...read, observedAt: at });
    if (record.ok) {
      const r = record.value;
      const written = immediate(db, () => {
        let cameBack: string | null = null;
        const id = db.orm
          .insert(schema.priceObservation)
          .values({
            listingId,
            observedAt: r.observedAt,
            currency: r.currency,
            sticker: r.sticker,
            referenceClaimed: r.referenceClaimed,
            coupon: r.coupon,
            memberPrice: r.memberPrice,
            shipping: r.shipping,
            shippingStatus: r.shippingStatus,
            tax: r.tax,
            taxIncluded: r.taxIncluded,
            dutyEstimate: r.dutyEstimate,
            unitPrice: r.unitPrice,
            unit: r.unit,
            effective: r.effective,
            landed: r.landed,
            missingComponents: r.missingComponents,
            availability: r.availability,
            readPath: r.readPath,
            rung: r.rung,
            rawCandidates: r.rawCandidates,
            ...statedBy(db, listingId, read),
          })
          .returning({ id: schema.priceObservation.id })
          .get().id;
        /** The platform's id of the listing's product, from an answer known to be its own (own.ts). */
        const idToKeep = (l: ListingRow, first: boolean) =>
          read.rung === 'api' && stated !== null ? productIdToKeep(l, stated, judged, first) : null;
        const found = listingById(db, listingId) as ListingRow;
        // Its first product answers again: a person's word for another one ends with this read.
        const ended = wordEnded(found, idToKeep(found, false), atMs);
        const fresh: ListingRow = { ...found, ...ended };
        const adopt: Partial<ListingRow> = {};
        if (fresh.currency === 'unknown' && r.currency !== 'unknown') adopt.currency = r.currency;
        // A pasted link is saved with its URL as a placeholder title (the lookup contacts no
        // retailer); the first read that states a title replaces it. A title a read gave stays.
        const placeholder = fresh.title.trim() === '' || fresh.title === fresh.urlCanonical;
        if (placeholder && read.title !== null && read.title.trim() !== '') {
          adopt.title = read.title.trim().slice(0, 500);
        }
        // `used` has no grade: a later statement takes its place, as it takes that of `unknown`.
        const open = fresh.condition === 'unknown' || fresh.condition === 'used';
        if (open && read.condition !== 'unknown') {
          adopt.condition = read.condition;
        }
        // Not from a page at another address once the product id is known: it can be another product's
        // that the endpoint has not named yet, and its SKU would speak for the listing (own.ts).
        const doubtful = read.rung !== 'api' && endedElsewhere && fresh.platformProductId !== null;
        if ((fresh.sku ?? '') === '' && read.identifiers.sku !== null && !doubtful)
          adopt.sku = read.identifiers.sku;
        if ((fresh.externalId ?? '') === '' && read.identifiers.externalId !== null) {
          adopt.externalId = read.identifiers.externalId;
        }
        const productId = idToKeep(
          fresh,
          pending === undefined && placeholder && (fresh.externalId ?? '') === '',
        );
        if (productId !== null) adopt.platformProductId = productId;
        // The default variant is pinned with this first observation; every later read sends it.
        // The listing is now that variant's: its title is the read's (the matcher judges it).
        if (pin !== null && fresh.variantPin == null) {
          adopt.variantPin = pin;
          if (read.title !== null && read.title.trim() !== '') {
            adopt.title = read.title.trim().slice(0, 500);
          }
        }
        const seen = seenOf(read, r.observedAt);
        if (seen !== null) adopt.variantsSeen = seen;
        const identifiers = identifiersAfter(fresh.identifiers, read.identifiers);
        if (JSON.stringify(identifiers) !== JSON.stringify(fresh.identifiers)) {
          adopt.identifiers = identifiers;
        }
        // A listing confirmed gone whose page is read again is back (S§5.8 "Gone listings"): the
        // evaluation below counts it again, and the blocks its confirmation caused are lifted.
        if (fresh.goneAt !== null) {
          adopt.goneAt = null;
          db.orm
            .delete(schema.watchBlockedUrl)
            .where(eq(schema.watchBlockedUrl.listingId, listingId))
            .run();
          cameBack = fresh.goneAt;
        }
        const l = schema.listing;
        db.orm
          .update(l)
          .set({
            lastSeenAt: at,
            consecutiveErrors: 0,
            ...ended,
            otherProduct: afterRead(fresh, null, elsewhere),
            ...adopt,
          })
          .where(eq(l.id, listingId))
          .run();
        recordReadIdentity(db, { ...fresh, ...adopt }, store, read, at);
        const s = schema.store;
        const storePatch: Partial<StoreRow> = { consecutiveErrors: 0, lastOkAt: at };
        // The listing already owns the unique host + market-prefix row created at intake.
        // Keep its origin and trust; a stock-only observation does not establish a priced shop.
        const directOrigin = directResponses.get(read.rung);
        const directPrice = r.sticker !== null && !!directOrigin;
        if (directPrice) storePatch.isShop = 'yes';
        if (store.readRoute !== read.method) storePatch.readRoute = read.method;
        if (learnt !== null && directOrigin && read.method === 'platform_json') {
          const current = storeById(db, store.id);
          if (
            current &&
            (current.platform === 'unknown' ||
              fingerprintPlatformEvidence(current.platformEvidence) ||
              (current.platform === learnt && current.platformEvidence === null))
          ) {
            storePatch.platform = learnt;
            storePatch.platformEvidence = directPlatformEvidence(directOrigin);
          }
        }
        db.orm
          .update(s)
          .set({
            ...storePatch,
            // Merge with the latest per-market cache in the observation transaction.
            ...(directPrice
              ? {
                  fingerprint: sql`json_set(coalesce(${s.fingerprint}, '{}'), '$.confirmedShop', json('true'))`,
                }
              : {}),
          })
          .where(eq(s.id, store.id))
          .run();
        if (fresh.currency !== 'unknown' && r.currency !== fresh.currency) {
          log({
            level: 'warn',
            event: 'currency_differs',
            at,
            listingId,
            observationId: id,
            listingCurrency: fresh.currency,
            readCurrency: r.currency,
          });
        }
        return { id, cameBack };
      });
      const observationId = written.id;
      const cameBack = written.cameBack;
      deps.hooks?.afterObservationWritten?.(observationId);
      if (cameBack !== null) {
        log({
          level: 'info',
          event: 'listing_back',
          at,
          listingId,
          storeId: store.id,
          host: store.host,
          url: addressOf(listing.urlCanonical),
          goneAt: cameBack,
          by: 'observation',
        });
      }
      logRedirectedRead(log, db, { at, observationId, listing, store, read, served });
      if (read.steering !== undefined) {
        // Currency steering is a detail, never a figure: logged with the read it belongs to.
        const { outcome, target, stated, via, url, detail } = read.steering;
        log({
          level: 'info',
          event: 'currency_steering',
          at,
          listingId,
          observationId,
          outcome,
          target,
          stated,
          via,
          url: addressOf(url),
          detail,
        });
      }

      const evaluations = evaluateObservation(ctx, {
        listingId,
        observationId,
        failedBeforeAt: check.lastError !== null ? check.lastReadAt : null,
      });

      const nextCheckAt = later(atMs + interval);
      immediate(db, () => {
        const lc = schema.listingCheck;
        db.orm
          .update(lc)
          .set({ lastReadAt: at, firstErrorAt: null, lastError: null, nextCheckAt, ...PAGE_THERE })
          .where(eq(lc.listingId, listingId))
          .run();
      });
      return {
        listingId,
        outcome: { kind: 'read', observationId, evaluations, nextCheckAt },
        resumed,
      };
    }
    result = {
      kind: 'failed',
      reason: 'no_price',
      detail: `the read makes no observation record: ${record.refusal.code}: ${record.refusal.detail}`,
      fetch: null,
      methods: result.methods,
      candidates: result.candidates,
    };
    return failed(
      deps,
      ctx,
      claim,
      check,
      result,
      'not_a_record',
      at,
      atMs,
      interval,
      later,
      resumed,
      null,
      gone,
    );
  }

  if (result.kind === 'error') {
    log({
      level: 'error',
      event: 'reader_error',
      at,
      listingId,
      url: addressOf(listing.urlCanonical),
      error: errorSummary(result.error),
    });
    return failed(
      deps,
      ctx,
      claim,
      check,
      {
        kind: 'failed',
        reason: 'no_price',
        detail: `the reader threw: ${errorSummary(result.error)}`,
        fetch: null,
        methods: [],
        candidates: [],
      },
      'reader_error',
      at,
      atMs,
      interval,
      later,
      resumed,
    );
  }
  return failed(
    deps,
    ctx,
    claim,
    check,
    result,
    result.reason,
    at,
    atMs,
    interval,
    later,
    resumed,
    refusedSeen,
    gone,
    answers,
    refusedAs,
    refusedAs === 'other_id_here' || refusedAs === 'other_id_elsewhere'
      ? (other?.id ?? null)
      : null,
    elsewhere,
  );
}

/** 4b: a failed read (see the header). */
function failed(
  deps: SweepDeps,
  ctx: EvaluationContext,
  claim: Claimed,
  check: CheckRow,
  result: Extract<ListingReadResult, { kind: 'failed' }>,
  reason: string,
  at: string,
  atMs: number,
  interval: number,
  later: (base: number) => string,
  resumed: WatchEvaluation[],
  /** The variants a refused default saw (4a'), recorded so the person can choose one. */
  seen: VariantsSeen | null = null,
  /** What the read said of the page (gone.ts); only a read the ladder itself failed has one. */
  signal: GoneSignal = NO_GONE_SIGNAL,
  /** What the read's own requests were answered (policy.ts `failureCause`). */
  answers: readonly FetchOutcome[] = [],
  /** The cause where something else than the listing's product answered (`refusalCause`). */
  refusedAs: ReadFailureCause | null = null,
  /** The other product's id, where that is the cause: a person can take it (other-product.ts). */
  refusedId: string | null = null,
  /** The pages known to be another product's after this read (own.ts `elsewhereAfter`). */
  elsewhere: readonly OtherProductPage[] = elsewhereOf(claim.listing),
): CheckResult {
  const { db } = deps;
  const log = deps.logger ?? stderrLogger;
  const listingId = claim.listing.id;
  const cause = refusedAs ?? failureCause(result, answers);
  const outcome = immediate(db, () => {
    const fresh = listingById(db, listingId) as ListingRow;
    const current = checkOf(db, listingId);
    const errors = fresh.consecutiveErrors + 1;
    const firstErrorAt = check.firstErrorAt ?? at;
    const wasGone = fresh.goneAt;

    // The run of gone reads since the page last answered (S§5.8 "Gone listings"): a gone read
    // starts it or adds to it; GONE_CONFIRM_READS of them spanning GONE_CONFIRM_SPAN_MS confirm it.
    // A page that answered starts it again (and brings a gone listing back); a weak signal, a wall
    // or a 503 neither counts nor resets.
    let goneSince = current?.goneSince ?? null;
    let goneReason = current?.goneReason ?? null;
    let goneReads = current?.goneReads ?? null;
    let movedTo = current?.movedTo ?? null;
    let gone: GoneOutcome | null = null;
    let confirmed = false;
    let withheld: 'store_wide' | null = null;
    let back = false;
    if (signal.kind === 'answered') {
      goneSince = null;
      goneReason = null;
      goneReads = null;
      movedTo = null;
      if (wasGone !== null) {
        back = true;
        gone = { kind: 'back' };
      }
    } else if (signal.kind === 'gone') {
      goneSince ??= at;
      goneReason = signal.reason;
      goneReads = (goneReads ?? 0) + 1;
      const due =
        wasGone === null &&
        goneReads >= GONE_CONFIRM_READS &&
        atMs - Date.parse(goneSince) >= GONE_CONFIRM_SPAN_MS;
      // Guard (ii): a confirmation by redirect is withheld while the store looks gone as a whole.
      // A 404 or 410 on the page itself is not held.
      withheld =
        due && signal.reason !== 'not_found' && storeWideGone(db, claim.store, listingId, goneSince)
          ? 'store_wide'
          : null;
      confirmed = due && withheld === null;
      gone = {
        kind: 'gone',
        reason: signal.reason,
        since: goneSince,
        reads: goneReads,
        confirmed,
        goneAt: wasGone ?? (confirmed ? at : null),
        withheld,
      };
    } else if (signal.kind === 'weak') {
      gone = { kind: 'weak', reason: signal.reason };
    } else if (signal.kind === 'moved') {
      movedTo = signal.to;
      gone = { kind: 'moved', to: signal.to };
    }
    // Gone after this read: read again GONE_RECHECK_MS later, whatever else this read said.
    const goneNow = confirmed || (wasGone !== null && !back);

    // A shop that led the check to another product answered, so it is not left in peace: its own page
    // can be back, with a sale, at any time (S§5.8, P2-S31). So no more than an hour, as after a
    // second failure; the count itself goes on, for the lookup.
    const backoffErrors = cause === 'other_id_elsewhere' ? Math.min(errors, 2) : errors;
    const nextCheckAt = goneNow
      ? later(atMs + GONE_RECHECK_MS)
      : later(atMs + errorBackoff(backoffErrors, interval));
    const l = schema.listing;
    db.orm
      .update(l)
      .set({
        consecutiveErrors: errors,
        otherProduct: afterRead(
          fresh,
          refusedId === null ? null : { id: refusedId, at },
          elsewhere,
        ),
        ...(seen !== null ? { variantsSeen: seen } : {}),
        ...(confirmed ? { goneAt: at } : {}),
        ...(back ? { goneAt: null } : {}),
      })
      .where(eq(l.id, listingId))
      .run();
    const lc = schema.listingCheck;
    db.orm
      .update(lc)
      .set({
        lastReadAt: at,
        firstErrorAt,
        lastError: cause,
        nextCheckAt,
        goneSince,
        goneReason,
        goneReads,
        movedTo,
      })
      .where(eq(lc.listingId, listingId))
      .run();
    const s = schema.store;
    const store = storeById(db, claim.store.id) as StoreRow;
    db.orm
      .update(s)
      .set({
        consecutiveErrors: (store.consecutiveErrors ?? 0) + 1,
        lastErrorAt: at,
        lastError: cause,
      })
      .where(eq(s.id, store.id))
      .run();

    const w = schema.watch;
    const queue = (watchId: number) => {
      db.orm
        .update(w)
        .set({
          lookupState: 'queued',
          lookupQueuedAt: at,
          lookupDueAt: at,
          lookupAttempts: 0,
          lookupError: null,
          lookupGeneration: sql`coalesce(${w.lookupGeneration}, 0) + 1`,
        })
        .where(eq(w.id, watchId))
        .run();
    };

    /** A queued (perhaps running) lookup is asked to run once more after its current run. */
    const askAgain = (watchId: number) => {
      db.orm
        .update(w)
        .set({ lookupGeneration: sql`coalesce(${w.lookupGeneration}, 0) + 1` })
        .where(eq(w.id, watchId))
        .run();
    };
    /** The watch tracks a listing that is not confirmed gone. */
    const tracksLiveListing = (watchId: number): boolean => {
      const wl = schema.watchListing;
      return (
        db.orm
          .select({ id: wl.id })
          .from(wl)
          .innerJoin(l, eq(l.id, wl.listingId))
          .where(and(eq(wl.watchId, watchId), eq(wl.role, 'tracked'), isNull(l.goneAt)))
          .limit(1)
          .get() !== undefined
      );
    };

    /** The watch follows (in any role) a listing of this page. */
    const followsPage = (watchId: number, key: string): boolean => {
      const wl = schema.watchListing;
      return db.orm
        .select({ url: l.urlCanonical })
        .from(wl)
        .innerJoin(l, eq(l.id, wl.listingId))
        .where(eq(wl.watchId, watchId))
        .all()
        .some((r) => pageKey(r.url) === key);
    };

    // Confirmed gone: the page is blocked for every watch that follows the listing (whatever its
    // role; an archived watch changes no more), and every such watch that tracks it looks for the
    // product again (a paused one when it resumes) with its reference recomputed without it. A
    // lookup already queued (perhaps running, with what it read before this confirmation) is asked
    // for once more: its run ends queued again instead of done. Nothing is recorded in the outbox:
    // a gone page is not a price or restock event, and the watch shows it.
    const rediscovery: number[] = [];
    const blockedFor: number[] = [];
    const lookupQueued: number[] = [];
    const lookupAskedAgain: number[] = [];
    const references: number[] = [];
    if (confirmed && gone?.kind === 'gone') {
      const wl = schema.watchListing;
      const links = db.orm
        .select({ watchId: wl.watchId, profileId: wl.profileId, role: wl.role })
        .from(wl)
        .innerJoin(w, eq(w.id, wl.watchId))
        .where(and(eq(wl.listingId, listingId), isNull(w.archivedAt)))
        .orderBy(asc(wl.watchId))
        .all();
      const page = pageUrlOf(claim.listing.urlCanonical);
      for (const link of links) {
        db.orm
          .insert(schema.watchBlockedUrl)
          .values({
            profileId: link.profileId,
            watchId: link.watchId,
            urlCanonical: page,
            listingId,
            reason: gone.reason,
            blockedAt: at,
          })
          .onConflictDoNothing()
          .run();
        blockedFor.push(link.watchId);
        if (link.role !== 'tracked') continue;
        references.push(link.watchId);
        const watch = watchById(db, link.watchId);
        if (watch === undefined) continue;
        if (watch.lookupState === 'queued') {
          askAgain(link.watchId);
          lookupAskedAgain.push(link.watchId);
          continue;
        }
        queue(link.watchId);
        lookupQueued.push(link.watchId);
      }
    } else if (wasGone !== null && !back) {
      // Still gone at its weekly re-read: a watch that tracks it looks for the product again when
      // its last lookup ended failed (a discovery error, no source, no market), when it tracks no
      // listing left that is not gone, or when the page now redirects to another product page of
      // the store that the watch does not follow yet (the moved page is offered). At most once
      // per watch per GONE_RECHECK_MS (a watch with several gone listings is queued once a week);
      // a lookup already queued is asked once more for a new moved page.
      const movedTo = signal.kind === 'moved' ? pageKey(signal.to) : null;
      for (const watchId of activeTrackingWatchIds(db, listingId)) {
        const watch = watchById(db, watchId);
        if (watch === undefined) continue;
        const moved = movedTo !== null && !followsPage(watchId, movedTo);
        if (watch.lookupState === 'queued') {
          if (moved) {
            askAgain(watchId);
            lookupAskedAgain.push(watchId);
          }
          continue;
        }
        const recently =
          watch.lookupQueuedAt !== null &&
          Date.parse(watch.lookupQueuedAt) > atMs - GONE_RECHECK_MS;
        if (recently) continue;
        if (watch.lookupState === 'failed' || moved || !tracksLiveListing(watchId)) {
          queue(watchId);
          rediscovery.push(watchId);
        }
      }
    } else if (back) {
      // Back: the blocks its confirmation caused are lifted for every watch, and it counts again.
      db.orm
        .delete(schema.watchBlockedUrl)
        .where(eq(schema.watchBlockedUrl.listingId, listingId))
        .run();
      references.push(...activeTrackingWatchIds(db, listingId));
    } else if (
      // "After 3+ consecutive errors over a day, re-discovery is queued (at most daily)" (S§5.8).
      // A gone listing's watches were queued when it was confirmed.
      !goneNow &&
      errors >= REDISCOVERY_AFTER_ERRORS &&
      Date.parse(firstErrorAt) <= atMs - REDISCOVERY_ERROR_SPAN_MS
    ) {
      for (const watchId of activeTrackingWatchIds(db, listingId)) {
        const watch = watchById(db, watchId);
        if (watch === undefined || watch.lookupState === 'queued') continue;
        if (
          watch.lookupQueuedAt !== null &&
          Date.parse(watch.lookupQueuedAt) > atMs - REDISCOVERY_MIN_GAP_MS
        ) {
          continue;
        }
        queue(watchId);
        rediscovery.push(watchId);
      }
    }
    // The reference of each watch that tracks it, without the gone listing (or with it again).
    for (const watchId of references) refreshReference(ctx, watchId);
    return {
      nextCheckAt,
      queued: rediscovery,
      gone,
      blockedFor,
      lookupQueued,
      lookupAskedAgain,
      wasGone,
    };
  });

  const url = addressOf(claim.listing.urlCanonical);
  log({
    level: 'warn',
    event: 'failed_read',
    at,
    listingId,
    storeId: claim.store.id,
    host: claim.store.host,
    url,
    cause,
    reason,
    detail: result.detail,
    fetch: result.fetch,
    candidates: result.candidates,
    methods: result.methods.map((m) => ({
      method: m.method,
      rung: m.rung,
      outcome: m.outcome.kind,
      ...(m.outcome.kind === 'no_read'
        ? { reason: m.outcome.reason, fetch: m.outcome.fetch?.kind ?? null }
        : {}),
    })),
    nextCheckAt: outcome.nextCheckAt,
    rediscoveryQueued: outcome.queued,
    gone:
      signal.kind === 'none'
        ? null
        : signal.kind === 'answered'
          ? { kind: 'answered' }
          : signal.kind === 'moved'
            ? { kind: 'moved', to: addressOf(signal.to) }
            : signal.kind === 'weak'
              ? { kind: 'weak', reason: signal.reason, finalUrl: addressOf(signal.finalUrl) }
              : {
                  kind: 'gone',
                  reason: signal.reason,
                  finalUrl: addressOf(signal.finalUrl),
                  endpointNotFound: signal.endpointNotFound,
                },
  });
  if (outcome.gone?.kind === 'gone' && outcome.gone.confirmed) {
    log({
      level: 'warn',
      event: 'listing_gone',
      at,
      listingId,
      storeId: claim.store.id,
      host: claim.store.host,
      url,
      reason: outcome.gone.reason,
      since: outcome.gone.since,
      reads: outcome.gone.reads,
      nextCheckAt: outcome.nextCheckAt,
      blockedFor: outcome.blockedFor,
      lookupQueued: outcome.lookupQueued,
      lookupAskedAgain: outcome.lookupAskedAgain,
    });
  }
  if (outcome.gone?.kind === 'gone' && outcome.gone.withheld !== null) {
    log({
      level: 'warn',
      event: 'gone_withheld',
      at,
      listingId,
      storeId: claim.store.id,
      host: claim.store.host,
      url,
      reason: outcome.gone.reason,
      since: outcome.gone.since,
      reads: outcome.gone.reads,
      withheld: outcome.gone.withheld,
      detail:
        'another listing of this store has redirect gone reads in the same week and its product endpoint answered for no product since: the store, not the product, may have changed',
    });
  }
  if (outcome.gone?.kind === 'back') {
    log({
      level: 'info',
      event: 'listing_back',
      at,
      listingId,
      storeId: claim.store.id,
      host: claim.store.host,
      url,
      goneAt: outcome.wasGone,
      by: 'page_answered',
    });
  }
  return {
    listingId,
    outcome: {
      kind: 'failed',
      cause,
      reason,
      nextCheckAt: outcome.nextCheckAt,
      rediscoveryQueued: outcome.queued,
      gone: outcome.gone,
    },
    resumed,
  };
}
