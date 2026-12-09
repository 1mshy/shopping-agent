// The second non-GET operation packages/fetch supports, beside the per-store one
// (store-catalog.ts): Shopify's Global Catalog search (S§5.3, lab/catalog/SOURCES.md). The rule is
// the same: the caller supplies a small value, never a method, a header, a tool name or an RPC
// body, and packages/fetch builds the one request that value allows, to the one endpoint.
//
// The value is read once. At the door (`claimGlobalCatalogDoor`, fetcher.ts) each field is read
// exactly once, from an own data property, into a frozen snapshot of primitives
// (`snapshotGlobalCatalogSearch`); the snapshot is validated, and every later layer (fetchPage,
// the transport, the engine) receives the snapshot and builds the body from it alone. So a getter
// or a proxy cannot answer one thing to the check and another to the body. A value with any own
// key besides those of `GlobalCatalogSearch` (enumerable or not, a symbol included) or with an
// accessor is refused, not stripped. Every string is bounded.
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

/** The longest agent-profile URL sent (and accepted by `validProfileUrl`). */
export const GLOBAL_CATALOG_MAX_PROFILE_URL_LENGTH = 2048;

const MAX_QUERY_LENGTH = 512;
/** `LanguageTag`'s own bound; the country and currency codes are 2 and 3 letters. */
const MAX_LANGUAGE_LENGTH = 35;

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

declare const snapshotted: unique symbol;

/**
 * A `GlobalCatalogSearch` read once and validated: a frozen object of primitives that only
 * `snapshotGlobalCatalogSearch` makes (checked at run time by `isGlobalCatalogSnapshot`). Not
 * exported from the package: fetchPage and the transport accept no other value.
 */
export type GlobalCatalogSnapshot = GlobalCatalogSearch & { readonly [snapshotted]: true };

const KEYS: readonly string[] = ['country', 'currency', 'language', 'limit', 'profileUrl', 'query'];

const snapshots = new WeakSet<object>();

/** True only for `GLOBAL_CATALOG_ENDPOINT` itself: no other scheme, host, port, path or query. */
export function isGlobalCatalogEndpoint(raw: unknown): boolean {
  return raw === GLOBAL_CATALOG_ENDPOINT;
}

/**
 * True for a profile URL Shopify could fetch: at most `GLOBAL_CATALOG_MAX_PROFILE_URL_LENGTH`
 * characters with no whitespace or control character (the URL parser strips them, but the body
 * carries the string as given), absolute https, a registered domain name (not an address, not a
 * single label), no user-info, no fragment ([UCP-OV] Hosting). packages/sources keeps the same
 * rule; a test there pins that the two agree.
 */
export function validProfileUrl(raw: unknown): boolean {
  if (typeof raw !== 'string' || raw.length > GLOBAL_CATALOG_MAX_PROFILE_URL_LENGTH) return false;
  if (/[\s\p{Cc}]/u.test(raw)) return false;
  const url = URL.parse(raw);
  if (url === null || url.protocol !== 'https:' || url.username || url.password || url.hash)
    return false;
  const host = url.hostname.toLowerCase();
  return host.includes('.') && !/^[\d.]+$/.test(host) && !host.startsWith('[');
}

/** The value's own data properties, each read once; null for any other key or an accessor. */
function ownFields(input: object): Map<string, unknown> | null {
  const keys = Reflect.ownKeys(input);
  if (keys.length !== KEYS.length) return null;
  const fields = new Map<string, unknown>();
  for (const key of keys) {
    if (typeof key !== 'string' || !KEYS.includes(key) || fields.has(key)) return null;
    const descriptor = Reflect.getOwnPropertyDescriptor(input, key);
    if (descriptor === undefined || !('value' in descriptor)) return null;
    fields.set(key, descriptor.value);
  }
  return fields;
}

/**
 * Reads `input` once into a frozen, validated snapshot of primitives; null when it is not exactly a
 * valid `GlobalCatalogSearch` (see the module comment). A snapshot is returned as it is.
 */
export function snapshotGlobalCatalogSearch(input: unknown): GlobalCatalogSnapshot | null {
  if (typeof input !== 'object' || input === null) return null;
  if (snapshots.has(input)) return input as GlobalCatalogSnapshot;
  let fields: Map<string, unknown> | null;
  try {
    fields = ownFields(input);
  } catch {
    return null; // a proxy whose traps throw
  }
  if (fields === null) return null;
  const query = fields.get('query');
  const country = fields.get('country');
  const currency = fields.get('currency');
  const language = fields.get('language');
  const limit = fields.get('limit');
  const profileUrl = fields.get('profileUrl');
  if (
    typeof query !== 'string' ||
    typeof country !== 'string' ||
    typeof currency !== 'string' ||
    typeof language !== 'string' ||
    typeof limit !== 'number' ||
    typeof profileUrl !== 'string'
  )
    return null;
  const valid =
    query.length <= MAX_QUERY_LENGTH &&
    query.trim().length > 0 &&
    country.length === 2 &&
    currency.length === 3 &&
    language.length <= MAX_LANGUAGE_LENGTH &&
    Number.isInteger(limit) &&
    limit >= 1 &&
    limit <= GLOBAL_CATALOG_MAX_LIMIT &&
    CountryCode.safeParse(country).success &&
    MinorUnitCurrency.safeParse(currency).success &&
    LanguageTag.safeParse(language).success &&
    validProfileUrl(profileUrl);
  if (!valid) return null;
  const snapshot = Object.freeze({ query, country, currency, language, limit, profileUrl });
  snapshots.add(snapshot);
  return snapshot as GlobalCatalogSnapshot;
}

/** True only for a snapshot `snapshotGlobalCatalogSearch` made. */
export function isGlobalCatalogSnapshot(value: unknown): value is GlobalCatalogSnapshot {
  return typeof value === 'object' && value !== null && snapshots.has(value);
}

/** True for a value with exactly the documented own data properties, each valid. */
export function validGlobalCatalogSearch(search: unknown): search is GlobalCatalogSearch {
  return snapshotGlobalCatalogSearch(search) !== null;
}

function bodyOf(snapshot: GlobalCatalogSnapshot): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'search_catalog',
      arguments: {
        meta: { 'ucp-agent': { profile: snapshot.profileUrl } },
        catalog: {
          query: snapshot.query.trim(),
          context: {
            address_country: snapshot.country,
            currency: snapshot.currency,
            language: snapshot.language,
          },
          pagination: { limit: snapshot.limit },
        },
      },
    },
  });
}

/**
 * The JSON-RPC body of the one request the value allows (read once, as at the door); a RangeError
 * for anything else.
 */
export function globalCatalogBody(endpoint: string, search: unknown): string {
  const snapshot = snapshotGlobalCatalogSearch(search);
  if (!isGlobalCatalogEndpoint(endpoint) || snapshot === null)
    throw new RangeError('Invalid global catalog search');
  return bodyOf(snapshot);
}

/** The engine's body: only from a snapshot the door made (a RangeError for anything else). */
export function globalCatalogSnapshotBody(endpoint: string, snapshot: unknown): string {
  if (!isGlobalCatalogEndpoint(endpoint) || !isGlobalCatalogSnapshot(snapshot))
    throw new RangeError('Invalid global catalog search');
  return bodyOf(snapshot);
}
