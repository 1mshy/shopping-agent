// SYNTHETIC Catalog replies and a scripted transport. Hand-written, shaped after the documented
// examples that lab/catalog/fixtures.ts cites ([GC] search_catalog response, [PP] variant URLs,
// [UCP-OV] discovery failure, [RL] rate-limit body) and after the counts of the 2026-11-23 spike
// (docs/spikes/b-shopify-catalog.md: `_gsid`, `utm_source`, `utm_medium` on every link, about one
// offer in ten in another currency). Not recordings: no Catalog answer is in this repository.
import type { PageResult } from '@agentic-dasher/fetch';
import type { FetchOutcome } from '@agentic-dasher/shared';
import type { CatalogFetcher, CatalogFetchRequest } from '../../src/index.ts';
import { UserSearchTicket } from '../../src/index.ts';

export const T0 = Date.UTC(2026, 11, 7, 12, 0, 0);

/** A clock the test moves by hand. */
export function clock(start = T0): { now: () => number; set: (t: number) => void } {
  let t = start;
  return { now: () => t, set: (next) => (t = next) };
}

export const MARKET_CA = { country: 'CA', currency: 'CAD', language: 'en-CA' } as const;

// Links shaped like the live keyless answers: the shop's own domain, the variant selected, and
// the Catalog's attribution parameters, one of them with characters a URL parser would rewrite.
export const LINK_A =
  'https://merino-co.example/products/crew-sock-3-pack?variant=44521873211&_gsid=Kq7v-Zp_3xE%2Bt&utm_source=shopify&utm_medium=catalog';
export const CHECKOUT_A =
  'https://merino-co.example/cart/44521873211:1?_gsid=Kq7v-Zp_3xE%2Bt&utm_source=shopify&utm_medium=catalog';
// An authorized-response link ([PP]): promoted-placement parameters on top of the others.
export const LINK_B =
  'https://trailfeet.example/products/hiker-sock?variant=901&utm_source=shopify&utm_medium=catalog&_gsid=9Yh2&shcgid=cg_1A2b&shclid=cl_ZZ9+x';
export const CHECKOUT_B = 'https://trailfeet.example/cart/901:2?shcgid=cg_1A2b&shclid=cl_ZZ9+x';

export interface OfferSpec {
  readonly id?: string;
  readonly title?: string;
  readonly url?: string | null;
  readonly checkoutUrl?: string;
  readonly amount?: number | string | null;
  readonly amountRaw?: string;
  readonly currency?: string;
  readonly available?: boolean;
  readonly seller?: Record<string, string>;
}

/** One product with one variant per offer. `amountRaw` writes the amount's JSON text as given. */
export function product(
  id: string,
  title: string | null,
  offers: readonly OfferSpec[],
  extra: Record<string, unknown> = {},
): string {
  const variants = offers.map((o, i) => {
    const fields: string[] = [
      `"id": ${JSON.stringify(o.id ?? `gid://shopify/ProductVariant/${id}${i}`)}`,
    ];
    if (o.title !== undefined) fields.push(`"title": ${JSON.stringify(o.title)}`);
    if (o.url !== null)
      fields.push(`"url": ${JSON.stringify(o.url ?? `https://shop-${id}.example/products/p${i}`)}`);
    if (o.checkoutUrl !== undefined)
      fields.push(`"checkout_url": ${JSON.stringify(o.checkoutUrl)}`);
    if (o.amount !== null) {
      const amount = o.amountRaw ?? JSON.stringify(o.amount ?? 1999);
      fields.push(
        `"price": {"amount": ${amount}, "currency": ${JSON.stringify(o.currency ?? 'CAD')}}`,
      );
    }
    if (o.available !== undefined) fields.push(`"availability": {"available": ${o.available}}`);
    fields.push(
      `"seller": ${JSON.stringify(o.seller ?? { name: `Shop ${id}`, domain: `shop-${id}.example` })}`,
    );
    return `{${fields.join(', ')}}`;
  });
  const head = JSON.stringify({
    id: `gid://shopify/p/${id}`,
    ...(title === null ? {} : { title }),
    ...extra,
  });
  return `${head.slice(0, -1)}${head.length > 2 ? ', ' : ''}"variants": [${variants.join(', ')}]}`;
}

/** A `search_catalog` result of these products (JSON text of each). */
export function searchReply(products: readonly string[]): string {
  return `{"jsonrpc": "2.0", "id": 1, "result": {"structuredContent": {
    "ucp": {"version": "2026-08-25", "capabilities": {"dev.ucp.shopping.catalog.search": [{"version": "2026-08-25"}]}},
    "products": [${products.join(', ')}],
    "pagination": {"has_next_page": false, "total_count": ${products.length}},
    "messages": []
  }}}`;
}

/** Shaped after [UCP-OV] "Discovery Failure (JSON-RPC error)", as the spike's 422 answer was. */
export const PROFILE_MALFORMED_BODY = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  error: {
    code: -32001,
    message: 'UCP discovery failed',
    data: {
      code: 'profile_malformed',
      content: 'Unable to fetch agent profile: Invalid content type',
    },
  },
});

/** Shaped after [UCP-OV] "Capabilities Incompatible (JSON-RPC result)". */
export const CAPABILITIES_INCOMPATIBLE_BODY = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  result: {
    structuredContent: {
      ucp: { version: '2026-08-25', status: 'error' },
      messages: [
        {
          type: 'error',
          code: 'capabilities_incompatible',
          content: 'No compatible capabilities in the intersection',
          severity: 'unrecoverable',
        },
      ],
    },
  },
});

/** Shaped after [RL] "Rate-limit responses" (served with HTTP 429 and Retry-After). */
export const RATE_LIMIT_BODY = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  error: { code: -32000, message: 'Rate limit exceeded', data: 'Too many requests' },
});

export interface Script {
  readonly status?: number;
  readonly body?: string;
  readonly contentType?: string;
  readonly retryAfterMs?: number | null;
  /** Overrides the outcome the status would give; with no status, no response is read. */
  readonly outcome?: FetchOutcome;
  /** Answer only when the request's signal fires (as the guarded fetcher does at its deadline). */
  readonly hang?: true;
  readonly throws?: true;
}

function outcomeFor(status: number, retryAfterMs: number | null): FetchOutcome {
  if (status >= 200 && status <= 299) return { kind: 'ok', rung: 'api' };
  if (status === 404 || status === 410) return { kind: 'not_found', rung: 'api' };
  if (status === 429) return { kind: 'rate_limited', rung: 'api', retryAfterMs };
  if (status >= 500) return { kind: 'server_error', rung: 'api' };
  if (status === 403) return { kind: 'wall', rung: 'api', vendor: null, mode: 'challenge' };
  return { kind: 'network_error', rung: 'api', code: `HTTP_${status}` };
}

/** A fetcher that answers from a script, records every request and reaches no network. */
export function scripted(...scripts: Script[]): {
  fetcher: CatalogFetcher;
  sent: CatalogFetchRequest[];
} {
  const sent: CatalogFetchRequest[] = [];
  const get = async (request: CatalogFetchRequest): Promise<PageResult> => {
    sent.push(request);
    const script = scripts[Math.min(sent.length - 1, scripts.length - 1)] ?? {};
    if (script.throws) throw new Error('scripted transport failure');
    if (script.hang) {
      return new Promise<PageResult>((resolve) => {
        request.signal.addEventListener('abort', () =>
          resolve({
            outcome: { kind: 'network_error', rung: 'api', code: 'ABORT_ERR' },
            response: null,
          }),
        );
      });
    }
    if (script.status === undefined && script.outcome)
      return { outcome: script.outcome, response: null };
    const status = script.status ?? 200;
    const text = script.body ?? '';
    const contentType = script.contentType ?? 'application/json';
    return {
      outcome: script.outcome ?? outcomeFor(status, script.retryAfterMs ?? null),
      response: {
        status,
        finalUrl: request.url,
        headers: { 'content-type': contentType },
        setCookies: [],
        contentType,
        body: new TextEncoder().encode(text),
        text,
      },
    };
  };
  return { fetcher: { get }, sent };
}

/** A ticket for a fast search that ends a minute after `now`. */
export function ticket(now: number, searchRunId = 'run-1'): UserSearchTicket {
  return UserSearchTicket.issue(
    { trigger: 'user', searchRunId, runType: 'fast_search', deadline: now + 60_000 },
    now,
  );
}

/** A search request under a 40 s deadline (S§5.6) from `now`. */
export function searchRequest(now: number, extra: Record<string, unknown> = {}) {
  return {
    query: 'merino wool socks',
    market: MARKET_CA,
    deadline: now + 40_000,
    signal: new AbortController().signal,
    ...extra,
  };
}
