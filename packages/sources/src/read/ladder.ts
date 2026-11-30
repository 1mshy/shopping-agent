// The reader ladder (S§5.2): platform endpoints first, then one page fetch read by JSON-LD,
// microdata and OpenGraph, then the candidate rule (decide.ts). One typed result: a ListingRead
// with what each method saw, or a failed read with its reason, the page fetch outcome when the
// fetch failed (a wall, a 404, a refusal pass through untouched, never turned into "no price"),
// and every candidate.
//
// Order, precisely:
//
// 0. The selector loses every option that repeats one of the request URL's own query parameters
//    (name and value as written) whose name is a variant-naming parameter the URL rule reads
//    (`VARIANT_PARAMS`: `variant`, `sku`, `id`, …, any case). With nothing left it is no selector,
//    so the readers' URL rule reads the URL (S§5.2 variant coupling: "without one, the one the URL
//    names"). A URL watch saved before 2026-11-29 stored every query parameter as a variant option
//    (`?variant=42` became `{ variant: '42' }`), and no store names an option `variant`, so as a
//    selector they matched nothing (`variant_not_found`, the re-read of 2026-11-29). Intake now
//    stores neither those parameters nor tracking ones, but such rows remain. Any other echoed
//    option stays: intake keeps it on purpose, a schema.org page names options by property
//    (`?color=Red` against `color`), the URL rule does not read them, and dropping one would let
//    it take the variant whose own URL is the bare page (review of PR 47). A variant id, a sku, a
//    product code and options the URL does not carry are kept as well.
// 1. Each endpoint reader whose `applies` is true, in the order given, until one reads. Its read
//    is the result and the page is not fetched: the platform's own JSON answers for the exact
//    variant and costs one request (S§5.1 ladder, `api` first). Its `variant_not_found`,
//    `multiple_prices` or `converted_currency` is final too: the store's own data refused, and a
//    page tag must not answer instead (the page usually shows the default variant). Any other
//    refusal (`fetch_failed`, `no_price`, `unreadable_price`) or `not_applicable` moves on.
// 2. One GET of the request URL on the `http` rung. Anything but `ok` with a response ends the
//    ladder as `fetch_failed` with that outcome.
// 3. JSON-LD, microdata and OpenGraph each read the page (all three: they cost nothing more and
//    every method's figures are kept), and decide.ts picks the read or the refusal. They are given
//    the read's time (`readAt`, from the context's clock unless the caller set it), which the
//    default variant needs to tell a date of return from a past date (S§5.2).
// 4. A read in a known currency other than the desired one is steered (steer.ts, S§5.2 "Currency
//    steering"): through the page's own same-origin switch, then the page once more. The steered
//    read stands only when it states the desired currency itself; otherwise the read of step 3
//    stands. Either way `read.steering` says what happened. At most two more requests.
//
// The browser rung (S§5.2 "→ browser (add-on)") is not here: it arrives with the browser add-on.
//
// Where the candidates go: a read's `read.candidates` (at most 20, the deciding method's first) is
// what the caller stores as the observation's raw_candidates_json. A failed read writes no
// observation (S§4.1), so its `candidates`, `reason`, `detail` and `fetch` are logged by the caller
// as one structured log record of the failed read (with the listing and the time), which is where
// S§5.2's "each read stores its candidate list" lands for a failed read. Nothing here logs.
import type { PageResponse } from '@agentic-dasher/fetch';
import type { FetchOutcome, RawCandidate } from '@agentic-dasher/shared';
import { readJsonLd } from '../structured/jsonld.ts';
import { readMicrodata } from '../structured/microdata.ts';
import { readOpenGraph } from '../structured/opengraph.ts';
import { VARIANT_PARAMS } from '../structured/urls.ts';
import type {
  EndpointReader,
  ListingRead,
  ReaderContext,
  ReadRequest,
  VariantSelector,
} from './contract.ts';
import {
  decide,
  type FailReason,
  FINAL_REASONS,
  MAX_READ_CANDIDATES,
  type MethodRecord,
  mergeCandidates,
} from './decide.ts';
import { steerPage } from './steer.ts';

export type ListingReadResult =
  | {
      readonly kind: 'read';
      readonly read: ListingRead;
      /** What each method that ran answered, in ladder order. */
      readonly methods: readonly MethodRecord[];
      /** Every candidate any method saw, the deciding method's first. */
      readonly candidates: readonly RawCandidate[];
    }
  | {
      readonly kind: 'failed';
      /** A reader refusal, `fetch_failed`, or `no_structured_data` (no method found its kind of data). */
      readonly reason: FailReason;
      /** Code-written, for logs and Diagnostics. */
      readonly detail: string;
      /** The page fetch outcome when the page fetch failed; null otherwise. */
      readonly fetch: FetchOutcome | null;
      readonly methods: readonly MethodRecord[];
      readonly candidates: readonly RawCandidate[];
    };

const DOCUMENT_READERS = [
  ['json_ld', readJsonLd],
  ['microdata', readMicrodata],
  ['opengraph', readOpenGraph],
] as const;

/**
 * The request with every selector option that repeats one of its URL's own variant-naming query
 * parameters dropped (step 0 above); the same object when there is none.
 */
export function withoutUrlEcho(request: ReadRequest): ReadRequest {
  const selector = request.variant;
  const options = selector?.options;
  if (selector === null || options === undefined) return request;
  const url = URL.parse(request.url);
  if (url === null) return request;
  const kept: Record<string, string> = {};
  let dropped = false;
  for (const [name, value] of Object.entries(options)) {
    if (VARIANT_PARAMS.has(name.toLowerCase()) && url.searchParams.getAll(name).includes(value)) {
      dropped = true;
    } else kept[name] = value;
  }
  if (!dropped) return request;
  const next: VariantSelector = {
    ...(selector.variantId !== undefined ? { variantId: selector.variantId } : {}),
    ...(selector.sku !== undefined ? { sku: selector.sku } : {}),
    ...(selector.code !== undefined ? { code: selector.code } : {}),
    ...(Object.keys(kept).length > 0 ? { options: kept } : {}),
  };
  const empty =
    (next.variantId === undefined || next.variantId.trim() === '') &&
    (next.sku === undefined || next.sku.trim() === '') &&
    (next.code === undefined || next.code.trim() === '') &&
    next.options === undefined;
  return { ...request, variant: empty ? null : next };
}

/**
 * Reads one listing through the ladder. Makes at most one page request beyond the endpoint readers'
 * own, and two more to steer the currency (step 4).
 */
export async function readListing(
  asked: ReadRequest,
  endpointReaders: readonly EndpointReader[],
  context: ReaderContext,
): Promise<ListingReadResult> {
  const request = withoutUrlEcho(asked);
  const methods: MethodRecord[] = [];

  for (const reader of endpointReaders) {
    if (!reader.applies(request)) continue;
    const outcome = await reader.read(request, context);
    const record: MethodRecord = {
      method: reader.method,
      rung: outcome.kind === 'read' ? outcome.read.rung : 'api',
      outcome,
      unconfirmed: false,
    };
    methods.push(record);
    if (outcome.kind === 'read') {
      return {
        kind: 'read',
        read: outcome.read,
        methods,
        candidates: mergeCandidates(methods, record),
      };
    }
    if (outcome.kind === 'no_read' && FINAL_REASONS.has(outcome.reason)) {
      return {
        kind: 'failed',
        reason: outcome.reason,
        detail: `${reader.method}: ${outcome.detail}`,
        fetch: null,
        methods,
        candidates: mergeCandidates(methods, record),
      };
    }
  }

  const fetched = await context.get({ url: request.url, rung: 'http' });
  if (fetched.outcome.kind !== 'ok' || fetched.response === null) {
    return {
      kind: 'failed',
      reason: 'fetch_failed',
      detail: `the page fetch ended ${fetched.outcome.kind}`,
      fetch: fetched.outcome,
      methods,
      candidates: mergeCandidates(methods),
    };
  }

  const page = fetched.response;
  // The document readers are pure: the read's time (for a stated date of return) is passed in.
  const timed: ReadRequest =
    request.readAt === undefined ? { ...request, readAt: context.now() } : request;
  const readPage = (answer: PageResponse): MethodRecord[] =>
    DOCUMENT_READERS.map(([method, read]) => {
      const reading = read(timed, answer);
      return { method, rung: 'http', outcome: reading.outcome, unconfirmed: reading.unconfirmed };
    });
  const endpointRecords = [...methods];
  methods.push(...readPage(page));
  const decision = decide(methods);
  if (decision.kind === 'read') {
    const read = {
      ...decision.read,
      candidates: decision.candidates.slice(0, MAX_READ_CANDIDATES),
    };
    // 4. Currency steering.
    const steered = await steerPage({
      request: timed,
      page,
      read,
      context,
      endpointRecords,
      readPage,
    });
    if (steered?.kind === 'steered') {
      const { decision: again, records, steering } = steered;
      return {
        kind: 'read',
        read: {
          ...again.read,
          candidates: again.candidates.slice(0, MAX_READ_CANDIDATES),
          steering,
        },
        methods: [...endpointRecords, ...records],
        candidates: again.candidates,
      };
    }
    return {
      kind: 'read',
      read: steered === null ? read : { ...read, steering: steered.steering },
      methods,
      candidates: decision.candidates,
    };
  }
  return {
    kind: 'failed',
    reason: decision.reason,
    detail: decision.detail,
    fetch: null,
    methods,
    candidates: decision.candidates,
  };
}
