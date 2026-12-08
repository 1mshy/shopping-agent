// The second non-GET operation the public fetcher supports, beside the per-store one
// (store-catalog.ts): Shopify's Global Catalog search (S§5.3, lab/catalog/SOURCES.md). The rule is
// the same: the caller supplies a small validated value, never a method, a header, a tool name or
// an RPC body, and packages/fetch builds the one request that value allows, to the one endpoint.
// A value with any key besides those of `GlobalCatalogSearch` is refused, not stripped.
//
// No credentials: there is no Authorization header and no token exchange (S§5.3; the exchange's
// documentation in SOURCES.md is too thin to build from).
import { CountryCode, LanguageTag, MinorUnitCurrency } from '@agentic-dasher/shared';

/** The endpoint ([CAT], [GC]): exactly this string, nothing derived from it. */
export const GLOBAL_CATALOG_ENDPOINT = 'https://catalog.shopify.com/api/ucp/mcp';

/** Shopify's maximum page size ([GC] pagination). */
export const GLOBAL_CATALOG_MAX_LIMIT = 50;

/**
 * The reply body cap. Two live keyless answers of 20 products each, read through this door on
 * 2026-12-07, were 121,474 and 123,714 bytes (about 6 KB a product); 50 products, Shopify's
 * maximum, would be about 310 KB at that rate. 1 MiB leaves more than three times that for
 * products with many variants, and stays under `JSON_MAX_BODY_BYTES`.
 */
export const GLOBAL_CATALOG_MAX_BYTES = 1024 * 1024;

const MAX_QUERY_LENGTH = 512;

export interface GlobalCatalogSearch {
  readonly query: string;
  /** ISO 3166-1 alpha-2, upper case. */
  readonly country: string;
  /** ISO 4217 with a minor unit. */
  readonly currency: string;
  /** BCP 47. */
  readonly language: string;
  /** 1..`GLOBAL_CATALOG_MAX_LIMIT`. */
  readonly limit: number;
  /** The agent profile Shopify fetches (`validProfileUrl`). */
  readonly profileUrl: string;
}

const KEYS = ['country', 'currency', 'language', 'limit', 'profileUrl', 'query'];

/** True only for `GLOBAL_CATALOG_ENDPOINT` itself: no other scheme, host, port, path or query. */
export function isGlobalCatalogEndpoint(raw: string): boolean {
  return raw === GLOBAL_CATALOG_ENDPOINT;
}

/**
 * True for a profile URL Shopify could fetch: absolute https, a registered domain name (not an
 * address, not a single label), no user-info, no fragment ([UCP-OV] Hosting). packages/sources
 * keeps the same rule; a test there pins that the two agree.
 */
export function validProfileUrl(raw: string): boolean {
  const url = typeof raw === 'string' ? URL.parse(raw) : null;
  if (url === null || url.protocol !== 'https:' || url.username || url.password || url.hash)
    return false;
  const host = url.hostname.toLowerCase();
  return host.includes('.') && !/^[\d.]+$/.test(host) && !host.startsWith('[');
}

/** True for a value with exactly the documented keys, each valid. */
export function validGlobalCatalogSearch(search: unknown): search is GlobalCatalogSearch {
  if (typeof search !== 'object' || search === null || Array.isArray(search)) return false;
  const keys = Object.keys(search).sort();
  if (keys.length !== KEYS.length || keys.some((key, i) => key !== KEYS[i])) return false;
  const s = search as GlobalCatalogSearch;
  return (
    typeof s.query === 'string' &&
    s.query.length <= MAX_QUERY_LENGTH &&
    s.query.trim().length > 0 &&
    CountryCode.safeParse(s.country).success &&
    MinorUnitCurrency.safeParse(s.currency).success &&
    LanguageTag.safeParse(s.language).success &&
    Number.isInteger(s.limit) &&
    s.limit >= 1 &&
    s.limit <= GLOBAL_CATALOG_MAX_LIMIT &&
    validProfileUrl(s.profileUrl)
  );
}

/** The JSON-RPC body of the one request the value allows; a RangeError for anything else. */
export function globalCatalogBody(endpoint: string, search: GlobalCatalogSearch): string {
  if (!isGlobalCatalogEndpoint(endpoint) || !validGlobalCatalogSearch(search))
    throw new RangeError('Invalid global catalog search');
  return JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'search_catalog',
      arguments: {
        meta: { 'ucp-agent': { profile: search.profileUrl } },
        catalog: {
          query: search.query.trim(),
          context: {
            address_country: search.country,
            currency: search.currency,
            language: search.language,
          },
          pagination: { limit: search.limit },
        },
      },
    },
  });
}
