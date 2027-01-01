// The Global Catalog's wire (lab/catalog/SOURCES.md §1-§3): the value of one `search_catalog` call
// (packages/fetch builds the JSON-RPC 2.0 `tools/call` from it, global-catalog.ts there; this
// module builds no bytes that go on the wire), and the reading of its reply. No clock of its own
// (the price hints are handed the source's) and no network. Reply text is data (S§2.7): it is parsed with the bounded reader and nothing in it
// is evaluated; amounts are read from their digits and never pass through a float (S§2.2).
import type { GLOBAL_CATALOG_ENDPOINT, GlobalCatalogSearch } from '@agentic-dasher/fetch';
import type { CatalogOfferDropReason, MinorUnitCurrency } from '@agentic-dasher/shared';
import {
  asArray,
  asBoolean,
  asObject,
  asString,
  getPath,
  type JsonArray,
  JsonNumber,
  type JsonValue,
  parseJson,
} from '../platform/json.ts';
import { CatalogLead, CatalogPriceHint } from './lead.ts';

/**
 * The endpoint ([CAT] table, [GC]): packages/fetch's `GLOBAL_CATALOG_ENDPOINT`, checked against
 * its type (so the two cannot differ) without loading packages/fetch at run time.
 */
export const CATALOG_ENDPOINT: typeof GLOBAL_CATALOG_ENDPOINT =
  'https://catalog.shopify.com/api/ucp/mcp';

/**
 * The project's published agent profile (S§9 #3, decided 2026-11-23): jsDelivr's mirror of this
 * repository pinned to the tag `agent-profile-v1`, served as `application/json` with
 * `Cache-Control: public`. Overridable in settings; a profile change means a new tag.
 */
export const AGENT_PROFILE_URL =
  'https://cdn.jsdelivr.net/gh/1mshy/shopping-agent@agent-profile-v1/lab/catalog/agent-profile.json';

/**
 * Results asked for in a fast search (S§5.6 step 2). Shopify cuts the page of a request without
 * credentials to 10 and says so (`pagination_limit_clamped`, seen 2026-12-29, S§5.3).
 */
export const CATALOG_DEFAULT_LIMIT = 20;
/** Shopify's documented maximum page size ([GC] pagination); see `CATALOG_DEFAULT_LIMIT`. */
export const CATALOG_MAX_LIMIT = 50;
/** The longest reply text read; packages/fetch's byte cap already holds replies under it. */
const READ_MAX_LENGTH = 2 * 1024 * 1024;
/** The most leads one reply can give; offers past it are dropped and counted. */
export const CATALOG_MAX_LEADS = 100;
/** The longest query sent (the storefront search uses the same bound). */
export const CATALOG_MAX_QUERY_LENGTH = 512;
/** The longest agent-profile URL (packages/fetch's `GLOBAL_CATALOG_MAX_PROFILE_URL_LENGTH`). */
export const CATALOG_MAX_PROFILE_URL_LENGTH = 2048;
/** The longest outbound or checkout link kept; a longer one is no link. */
export const CATALOG_MAX_LINK_LENGTH = 2048;
/** The longest wait a reply can name; a longer one is cut to this (one hour). */
export const CATALOG_MAX_RETRY_AFTER_MS = 60 * 60 * 1000;
/** The longest server text kept, after it is made one line. */
export const CATALOG_SERVER_TEXT_MAX = 200;

/**
 * URL parameters taken off `readUrl` (never off `outboundUrl`): those [PP] documents as attribution
 * on variant URLs, and any other `utm_` parameter.
 */
const ATTRIBUTION_PARAMS = new Set(['_gsid', 'shcgid', 'shclid']);
const isAttribution = (name: string) => ATTRIBUTION_PARAMS.has(name) || name.startsWith('utm_');

/** Why an offer of a reply was not made a lead. Each is counted, never silent. */
export const CATALOG_DROP_REASONS = [
  /** Priced in another currency than the one asked (S§5.3: dropped, counted). */
  'other_currency',
  /** No absolute https product link without credentials in it. */
  'no_link',
  /** No product title to match by. */
  'no_title',
  /** The same link as an earlier lead of the reply. */
  'duplicate',
  /** Past `CATALOG_MAX_LEADS`. */
  'over_cap',
  /** A product or variant that is not a JSON object. */
  'malformed',
] as const satisfies readonly CatalogOfferDropReason[];
export type CatalogDropReason = (typeof CATALOG_DROP_REASONS)[number];
export type CatalogDropCounts = Readonly<Record<CatalogDropReason, number>>;

export function noDrops(): Record<CatalogDropReason, number> {
  return Object.fromEntries(CATALOG_DROP_REASONS.map((r) => [r, 0])) as Record<
    CatalogDropReason,
    number
  >;
}

export interface CatalogQuery {
  readonly query: string;
  readonly country: string;
  readonly currency: string;
  readonly language: string;
  readonly limit: number;
}

/**
 * True for a profile URL Shopify could fetch: at most 2,048 characters with no whitespace or
 * control character (the URL parser strips them, but the request carries the string as given),
 * absolute https, a registered domain name, no credentials, no fragment ([UCP-OV] Hosting).
 * Whether the host serves it right is Shopify's call. The same rule as packages/fetch's
 * `validProfileUrl`, kept here so this module loads nothing of packages/fetch at run time; a test
 * pins that the two agree.
 */
export function validProfileUrl(raw: unknown): boolean {
  const url =
    typeof raw === 'string' &&
    raw.length <= CATALOG_MAX_PROFILE_URL_LENGTH &&
    !/[\s\p{Cc}]/u.test(raw)
      ? URL.parse(raw)
      : null;
  if (url === null || url.protocol !== 'https:' || url.username || url.password || url.hash)
    return false;
  const host = url.hostname.toLowerCase();
  return host.includes('.') && !/^[\d.]+$/.test(host) && !host.startsWith('[');
}

/**
 * The value packages/fetch builds the request from: `catalog.context` always carries the user's
 * country, currency and language (S§2.3); the currency is only a hint and Shopify decides the
 * presentment currency ([UCP-CAT]).
 */
export function catalogSearchValue(query: CatalogQuery, profileUrl: string): GlobalCatalogSearch {
  return {
    query: query.query,
    country: query.country,
    currency: query.currency,
    language: query.language,
    limit: query.limit,
    profileUrl,
  };
}

/** What a reply says, before any lead is made of it. */
export type CatalogReply =
  /** `total`: how many products the Catalog says it has for the query; null when it does not. */
  | { readonly kind: 'products'; readonly products: JsonArray; readonly total: number | null }
  /**
   * A JSON-RPC error: the code, the UCP code in `error.data.code` (lower case; null unless it is
   * a plain code, see `codeOf`), whether `error.data` was there at all (and not null), and a retry
   * hint if any.
   */
  | {
      readonly kind: 'rpc_error';
      readonly rpcCode: number | null;
      readonly ucpCode: string | null;
      readonly dataSent: boolean;
      readonly message: string | null;
      readonly retryAfterMs: number | null;
    }
  /** A result whose `ucp.status` is `error` (e.g. `capabilities_incompatible`, [UCP-OV]). */
  | { readonly kind: 'ucp_error'; readonly ucpCode: string | null; readonly message: string | null }
  | { readonly kind: 'invalid'; readonly detail: string };

/**
 * Every control (Cc) and format (Cf) character (the bidirectional marks and isolates, zero-width
 * characters, the soft hyphen, the byte-order mark), the line and paragraph separators, and the
 * replacement character a lone surrogate became.
 */
const UNPRINTABLE = /[\p{Cc}\p{Cf}\u2028\u2029\ufffd]/gu;

/**
 * Server text as it may reach a settings error, a failure detail or a log: well-formed (a lone
 * surrogate is replaced), one line (each control or format character replaced by a space) and at
 * most `CATALOG_SERVER_TEXT_MAX` UTF-16 code units, cut on a code-point boundary. Data, shown as
 * is, never acted on (S§2.7).
 */
export function serverText(text: string | null): string | null {
  if (text === null) return null;
  const line = text
    .slice(0, CATALOG_SERVER_TEXT_MAX + 1)
    .toWellFormed()
    .replace(UNPRINTABLE, ' ');
  let out = '';
  for (const point of line) {
    if (out.length + point.length > CATALOG_SERVER_TEXT_MAX) break;
    out += point;
  }
  return out;
}

/**
 * A UCP code as sent, if it is a plain code (`[a-z0-9_.-]{1,64}`, any case), in lower case so it
 * is compared case-insensitively; else null.
 */
function codeOf(value: JsonValue | undefined): string | null {
  const code = asString(value);
  return code !== null && /^[a-z0-9_.-]{1,64}$/i.test(code) ? code.toLowerCase() : null;
}

function parsed(text: string): JsonValue | null {
  const read = parseJson(text, { maxLength: READ_MAX_LENGTH, maxValues: 1_000_000 });
  return read.ok ? read.value : null;
}

function isReply(message: JsonValue | null): boolean {
  const id = getPath(message, 'id');
  return getPath(message, 'jsonrpc') === '2.0' && id instanceof JsonNumber && id.text === '1';
}

/** The one JSON-RPC reply (id 1) of a JSON or an SSE body; null when there is not exactly one. */
function replyMessage(text: string, mime: string): JsonValue | null {
  if (mime === 'application/json') {
    const message = parsed(text);
    return isReply(message) ? message : null;
  }
  if (mime !== 'text/event-stream') return null;
  let reply: JsonValue | null = null;
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n');
    if (!data) continue;
    const message = parsed(data);
    if (!isReply(message)) continue;
    if (reply) return null;
    reply = message;
  }
  return reply;
}

function integerOf(value: JsonValue | undefined): number | null {
  if (!(value instanceof JsonNumber) || !/^-?(?:0|[1-9]\d*)$/.test(value.text)) return null;
  const n = Number(value.text);
  return Number.isSafeInteger(n) ? n : null;
}

/** Reads a reply body. Never throws. */
export function readReply(text: string, contentType: string | null): CatalogReply {
  if (text.length > READ_MAX_LENGTH) return { kind: 'invalid', detail: 'body over the cap' };
  const mime = contentType?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  const message = replyMessage(text, mime);
  if (message === null) {
    return {
      kind: 'invalid',
      detail: `no JSON-RPC reply with id 1 in a ${mime || 'typeless'} body`,
    };
  }
  const error = asObject(getPath(message, 'error'));
  if (error !== null) {
    const retrySeconds = integerOf(getPath(error, 'data', 'retry_after'));
    const data = getPath(error, 'data');
    const code = getPath(error, 'data', 'code');
    return {
      kind: 'rpc_error',
      rpcCode: integerOf(getPath(error, 'code')),
      ucpCode: codeOf(code),
      dataSent: data !== undefined && data !== null,
      message: serverText(
        asString(getPath(error, 'data', 'content')) ?? asString(getPath(error, 'message')),
      ),
      retryAfterMs:
        retrySeconds !== null && retrySeconds >= 0
          ? Math.min(retrySeconds * 1000, CATALOG_MAX_RETRY_AFTER_MS)
          : null,
    };
  }
  const result = asObject(getPath(message, 'result'));
  if (result === null) return { kind: 'invalid', detail: 'no result' };
  if (getPath(result, 'isError') === true) return { kind: 'invalid', detail: 'the tool failed' };
  let payload = getPath(result, 'structuredContent');
  if (payload === undefined) {
    const block = (asArray(getPath(result, 'content')) ?? []).find(
      (item) => getPath(item, 'type') === 'text',
    );
    payload = parsed(asString(getPath(block, 'text')) ?? '') ?? undefined;
  }
  if (getPath(payload, 'ucp', 'status') === 'error') {
    const first = (asArray(getPath(payload, 'messages')) ?? []).find((m) => asObject(m) !== null);
    return {
      kind: 'ucp_error',
      ucpCode: codeOf(getPath(first, 'code')),
      message: serverText(asString(getPath(first, 'content'))),
    };
  }
  const products = asArray(getPath(payload, 'products'));
  if (products === null) return { kind: 'invalid', detail: 'no products array' };
  const total = integerOf(getPath(payload, 'pagination', 'total_count'));
  return { kind: 'products', products, total: total !== null && total >= 0 ? total : null };
}

/**
 * UCP's documented discovery failure codes that refuse every request alike ([UCP-OV], [PROF];
 * lab/catalog/SOURCES.md §3), and nothing wider: an undocumented `profile_*` code fails its search
 * as a `catalog_error` and the next search asks again.
 */
const PROFILE_CODES = new Set([
  'invalid_profile_url',
  'profile_malformed',
  'profile_too_large',
  'version_unsupported',
  'capabilities_incompatible',
]);
export const PROFILE_REJECTION_RPC_CODE = -32001;
/** Shopify could not fetch the profile: temporary (a host outage), not a rejection (S§5.3). */
export const PROFILE_UNREACHABLE = 'profile_unreachable';

/** True for a documented code that says the agent profile itself was refused (any case). */
export function isProfileCode(code: string | null): boolean {
  return code !== null && PROFILE_CODES.has(code.toLowerCase());
}

/**
 * An absolute https link with no credentials, at most `CATALOG_MAX_LINK_LENGTH` characters, else
 * null. The rule of both the outbound and the checkout link.
 */
function linkOf(raw: string | null): URL | null {
  const url = raw === null || raw.length > CATALOG_MAX_LINK_LENGTH ? null : URL.parse(raw);
  return url !== null && url.protocol === 'https:' && !url.username && !url.password ? url : null;
}

/** The link without attribution parameters or fragment: what the engine re-reads. */
function readUrlOf(link: URL): string {
  const url = new URL(link.href);
  url.hash = '';
  const names = [...new Set(url.searchParams.keys())].filter(isAttribution);
  for (const name of names) url.searchParams.delete(name);
  return url.href;
}

function optionsOf(row: JsonValue | null): Record<string, string> {
  const options: Record<string, string> = Object.create(null);
  for (const item of asArray(getPath(row, 'options')) ?? []) {
    const name = asString(getPath(item, 'name'));
    const label = asString(getPath(item, 'label')) ?? asString(getPath(item, 'value'));
    if (name && label) options[name] = label;
  }
  return options;
}

/**
 * Leads of a reply's products: one per offer (variant, or the product when it lists none), in the
 * Catalog's order. An offer priced in another currency than `currency` is dropped and counted.
 * The price hint is kept only for an integer amount in minor units that is a safe integer; its
 * hold runs on `clock`, the source's monotonic clock. A checkout link that breaks the outbound
 * link's rule is dropped (null), the lead kept.
 */
export function leadsOf(
  products: JsonArray,
  currency: MinorUnitCurrency,
  fetchedAt: number,
  clock: () => number,
): { leads: CatalogLead[]; dropped: Record<CatalogDropReason, number> } {
  const dropped = noDrops();
  const leads: CatalogLead[] = [];
  const seen = new Set<string>();
  for (const product of products) {
    if (asObject(product) === null) {
      dropped.malformed += 1;
      continue;
    }
    const rows = asArray(getPath(product, 'variants'));
    // Read once a product: its offers may be many, and its title and link long.
    const title = asString(getPath(product, 'title'))?.trim();
    const productUrl = asString(getPath(product, 'url'));
    const productLink = linkOf(productUrl);
    for (const row of rows?.length ? rows : [null]) {
      if (row !== null && asObject(row) === null) {
        dropped.malformed += 1;
        continue;
      }
      const priceCurrency =
        asString(getPath(row, 'price', 'currency')) ??
        asString(getPath(product, 'price_range', 'min', 'currency'));
      if (priceCurrency !== null && priceCurrency !== currency) {
        dropped.other_currency += 1;
        continue;
      }
      const own = asString(getPath(row, 'url'));
      const outbound = own ?? productUrl;
      const link = own === null ? productLink : linkOf(own);
      if (outbound === null || link === null) {
        dropped.no_link += 1;
        continue;
      }
      if (!title) {
        dropped.no_title += 1;
        continue;
      }
      if (seen.has(outbound)) {
        dropped.duplicate += 1;
        continue;
      }
      if (leads.length >= CATALOG_MAX_LEADS) {
        dropped.over_cap += 1;
        continue;
      }
      seen.add(outbound);
      const minor = integerOf(getPath(row, 'price', 'amount'));
      const price =
        minor !== null && minor >= 0 && asString(getPath(row, 'price', 'currency')) === currency
          ? new CatalogPriceHint(
              {
                unverifiedMinor: minor,
                currency,
                available: asBoolean(getPath(row, 'availability', 'available')),
              },
              fetchedAt,
              clock,
            )
          : null;
      const checkout = asString(getPath(row, 'checkout_url'));
      const seller = (key: string) => asString(getPath(row, 'seller', key));
      leads.push(
        new CatalogLead({
          id: crypto.randomUUID(),
          title,
          variantTitle: asString(getPath(row, 'title'))?.trim() || null,
          shop: {
            name: seller('name'),
            id: seller('id'),
            domain: seller('domain'),
            host: link.hostname.toLowerCase(),
          },
          readUrl: readUrlOf(link),
          outboundUrl: outbound,
          checkoutUrl: linkOf(checkout) === null ? null : checkout,
          identifiers: {
            productId: asString(getPath(product, 'id')),
            variantId: asString(getPath(row, 'id')),
            brand: asString(getPath(product, 'brand')),
            gtin: asString(getPath(row, 'gtin')),
            mpn: asString(getPath(row, 'mpn')),
            sku: asString(getPath(row, 'sku')),
          },
          options: optionsOf(row),
          fetchedAt,
          price,
        }),
      );
    }
  }
  return { leads, dropped };
}
