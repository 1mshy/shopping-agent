// The Shopify platform reader (S§5.1 `api` rung, S§5.2 reader ladder, first rung): one listing's
// price from the storefront's own Ajax product endpoint, `/products/<handle>.js`, read under the
// storefront's market prefix (S§2.3).
//
// Units. The `.js` integers are hundredths of the currency's major unit for every currency
// (Shopify's "cents"): 3699 is 36.99 in a two-decimal currency, and 2288000 is ¥22,880 in a
// zero-decimal one. Shopify documents that for currencies without subunits "tenths and hundredths
// of a unit are appended", and a real JPY product read on 2026-11-24 (fixture
// `shopify/real-jpy.js.json`) showed `.js` 2288000 beside its decimal `.json` view's "22880" JPY.
// A zero-decimal figure that is not a whole number of units is refused. Three-decimal currencies
// (KWD, BHD, …) are refused: hundredths cannot carry their third decimal, and whether Shopify
// drops or rounds it is not established.
//
// Currency. The `.js` payload states no currency. The platform states it, for the same session and
// market as the price, in three places, asked in this order:
//   1. the `cart_currency` cookie Shopify sets on the product response itself (no extra request;
//      set on 142 of the 190 `.js` answers spike C stored);
//   2. the product's decimal `.json` view under the same prefix, whose variants carry
//      `price_currency` beside a decimal `price`; that price must equal the `.js` figure, or the
//      two answers disagree and neither is believed. A view variant with no price agrees with
//      nothing, so it is no evidence and the next source is asked;
//   3. `/cart.js` under the same prefix, the documented fallback only (S§5.2: Shopify's robots
//      disallows it for agents).
// A read with no `.js` figure (a sold-out variant with no price) asks neither follow-up: there is
// nothing for the view to agree with, and a fallback request is not spent on a read with no price.
// Its currency is the cookie's, else `unknown`.
//
// Market. Every answer must come from the host and market prefix it asked (a leading `www.` aside:
// the same store either way). A `.js` redirected to another market (`/en-ca/…` → `/en-us/…`, the
// unprefixed default market, another host) answers with that market's price list, a figure for a
// visitor of another market: the read is refused as `converted_currency` (S§2.3), which also keeps
// the page, redirected the same way, from answering instead. A follow-up redirected so is no
// evidence, and the next source is asked.
// The statement goes through `resolveCurrency` as a platform answer. Nothing else is used: a
// presentment currency depends on the market and the session, so the host, the locale and the
// store's base currency are no evidence, and with no statement the read keeps currency `unknown`
// with the figures as candidates. A Markets presentment price is the shop's own price for that
// market, not a conversion (owner's ruling of 2026-11-23).
//
// Steering (S§5.2 "Currency steering", the owner's rulings of 2026-11-29: "add functionality to
// dynamically set the currency", then "proven billing only"). A read whose stated currency is known
// and is not its target (`targetCurrency`: the listing's own currency, else the desired one) is
// made once more with Shopify's own `?currency=<target>` on the same `.js` and `.json` URLs, under
// the same market prefix. It stands only when Shopify's own answer proves the target: the
// `cart_currency` cookie the steered `.js` response itself sets, else the `.json` view's
// `price_currency` beside a price that agrees with the `.js` figure. `/cart.js` is not asked: in
// the steered session it reports the currency the parameter just set, not the one the figure is in.
// Never a relabel: the figure is always the one Shopify answered beside the currency it stated.
// - The steered requests carry a cookie session of their own, which the fetcher seeds with a
//   read-only copy of the host's cookies, marked optional: what `?currency=` sets never reaches
//   the host's shared session, so no other listing's read, and no later read of this one, sees it.
// - Never under another market's locale prefix than the user's (`/en-us/…` for a CA user, the
//   directory's pinned prefix aside): that market's price list shown in the target currency is a
//   conversion (`other_market`).
// - How a steer that did not take ends, the back-off and giving up: read/steer.ts, step 4. A
//   passing failure is a failed read (`final`, so the page does not answer instead), and a passing
//   failure of the unsteered `.js` is marked `steerable` for the ladder.
//
// Variants. The selector's variant, else the one `?variant=` names. With neither and several
// variants, the plain product by default (S§5.2, the owner's rulings of 2026-11-29): the cheapest
// `.js` integer (every variant of one answer is in the same market's currency) among the available
// variants (the payload states no restock date; with none available, among all), between equal
// prices the first available variant (the page's own default, `selected_or_first_available_variant`),
// then the store's order. Never when the URL names a variant another way (`?id=`, `?sku=`, an
// option-named parameter) or a competing variant's price does not read: `variant_not_found`, as
// before. The read names the variant priced and every variant by its id, so the caller can pin it.
import { marketResultUrl, minorUnitExponent } from '@agentic-dasher/core';
import { CookieJars, type PageResponse } from '@agentic-dasher/fetch';
import type { FetchOutcome, MinorUnitCurrency, RawCandidate } from '@agentic-dasher/shared';
import type {
  CurrencySteering,
  EndpointReader,
  ListingRead,
  ReaderContext,
  ReaderOutcome,
  ReadRequest,
  ReadVariants,
  VariantSelector,
} from '../read/contract.ts';
import {
  adoptedCurrency,
  clip,
  gaveUpDetail,
  iso,
  outcomeText,
  passingFailure,
  robotsRefusal,
  STEER_BACKOFF_MS,
  STEERING_HOLD_MS,
  steeringGivenUp,
  steeringKey,
  targetCurrency,
} from '../read/steer.ts';
import { titleText } from '../read/title.ts';
import { urlNamesVariant } from '../structured/urls.ts';
import {
  type Amount,
  amountOf,
  Candidates,
  CONFIDENCE,
  cleanText,
  decimalFromScaled,
  decodeSegment,
  defaultSelection,
  fetched,
  gtinText,
  httpUrl,
  noRead,
  notApplicable,
  PLATFORM_METHOD,
  platformCurrency,
  platformOf,
  platformRead,
  readJson,
  safeGet,
  sameText,
  selectVariant,
  thrownFailure,
  type VariantView,
  variantRecord,
  variantsOf,
} from './common.ts';
import {
  asArray,
  asBoolean,
  asObject,
  asString,
  getField,
  type JsonObject,
  type JsonValue,
  numberText,
} from './json.ts';

export interface ShopifyProductUrl {
  /** "https://shop.example.com" */
  readonly origin: string;
  readonly host: string;
  /** The URL's own Markets locale prefix ("/en-ca"), or "". */
  readonly localePrefix: string;
  /** The product handle, decoded. */
  readonly handle: string;
  /** The `?variant=` the URL selects, as text, or null. */
  readonly urlVariant: string | null;
}

const LOCALE_SEGMENT = /^[a-z]{2}(?:-[a-z]{2})?$/i;
const PINNED_PREFIX = /^\/[a-z]{2}(?:-[a-z]{2})?$/i;
const PLAIN_INTEGER = /^[0-9]{1,15}$/;
const MAX_COOKIES = 64;

/**
 * A Shopify product URL: `/products/<handle>`, optionally under a Markets locale prefix
 * (`/en-ca`) and a collection (`/collections/<c>`), with an optional trailing slash. Anything
 * else is null. Pure: no request.
 */
export function parseShopifyProductUrl(raw: string): ShopifyProductUrl | null {
  const url = httpUrl(raw);
  if (url === null) return null;
  const segments = url.pathname.split('/').slice(1);
  if (segments.length > 1 && segments[segments.length - 1] === '') segments.pop();
  let i = 0;
  let localePrefix = '';
  const first = segments[0];
  if (first !== undefined && LOCALE_SEGMENT.test(first) && segments.length > 1) {
    localePrefix = `/${first.toLowerCase()}`;
    i = 1;
  }
  if (segments[i] === 'collections' && (segments[i + 1] ?? '') !== '') i += 2;
  if (segments[i] !== 'products' || segments.length !== i + 2) return null;
  const decoded = decodeSegment(segments[i + 1] ?? '');
  if (decoded === null) return null;
  const handle = decoded.replace(/\.(?:js|json)$/i, '');
  if (handle === '') return null;
  const variants = [
    ...new Set(
      url.searchParams
        .getAll('variant')
        .map((v) => v.trim())
        .filter((v) => v !== ''),
    ),
  ];
  return {
    origin: url.origin,
    host: url.hostname,
    localePrefix,
    handle,
    // Several different ?variant= values select nothing: the joined text matches no id.
    urlVariant: variants.length === 0 ? null : variants.join(','),
  };
}

/**
 * What a product endpoint's body is, for a listing: `own` its product's data; `other` another
 * product's (it states a handle that is not the listing's, and holds no variant the listing is
 * known by, so a renamed product is still its own); `none` no product at all (an HTML page, `{}`).
 * Shopify always states the handle; a body that states none is not called another product's.
 */
export function shopifyProductFor(
  body: JsonValue | undefined,
  listing: { readonly handle: string; readonly variantIds: readonly (string | null | undefined)[] },
): 'own' | 'other' | 'none' {
  const root = asObject(body);
  // The `.json` view holds the product under `product`; the `.js` is the product.
  const product = asObject(getField(root, 'product')) ?? root;
  const variants = (asArray(getField(product, 'variants')) ?? [])
    .map(asObject)
    .filter((v): v is JsonObject => v !== null);
  if (variants.length === 0) return 'none';
  const handle = cleanText(asString(getField(product, 'handle')), 255);
  if (handle === null || sameText(handle, listing.handle)) return 'own';
  const known = new Set(listing.variantIds.map((id) => id?.trim() || null));
  const holds = variants.some((v) => {
    const id = idText(getField(v, 'id'));
    return id !== null && known.has(id);
  });
  return holds ? 'own' : 'other';
}

/** Whether a product endpoint's response is the listing's own product (`shopifyProductFor`). */
export function answersForProduct(
  response: PageResponse,
  listingUrl: string,
  knownVariantIds: readonly (string | null | undefined)[],
): boolean {
  const listing = parseShopifyProductUrl(listingUrl);
  if (listing === null) return false;
  const json = readJson(response);
  if (!json.ok) return false;
  const variantIds = [...knownVariantIds, listing.urlVariant];
  return shopifyProductFor(json.value, { handle: listing.handle, variantIds }) === 'own';
}

interface Endpoints {
  readonly product: string;
  readonly view: string;
  readonly cart: string;
}

/** The `.js`, `.json` and `/cart.js` URLs under the market the read must use. */
function endpoints(parsed: ShopifyProductUrl, request: ReadRequest): Endpoints {
  const pinnedRaw = request.store?.marketPrefix ?? '';
  const pinned = typeof pinnedRaw === 'string' && PINNED_PREFIX.test(pinnedRaw) ? pinnedRaw : '';
  const tail = `/products/${encodeURIComponent(parsed.handle)}`;
  const target = marketResultUrl({
    origin: parsed.origin,
    pinnedPrefix: pinned.toLowerCase(),
    path: `${parsed.localePrefix}${tail}`,
  });
  const base = target.endsWith(tail) ? target.slice(0, -tail.length) : parsed.origin;
  return { product: `${base}${tail}.js`, view: `${base}${tail}.json`, cart: `${base}/cart.js` };
}

type CookieEvidence =
  | { readonly kind: 'one'; readonly code: string }
  | { readonly kind: 'none' }
  | { readonly kind: 'conflict' };

/**
 * The currency in the `cart_currency` cookie the response sets. A cookie that clears or expires
 * it is not evidence; two different codes are a conflict.
 */
function cookieCurrency(setCookies: unknown, now: number): CookieEvidence {
  if (!Array.isArray(setCookies)) return { kind: 'none' };
  const codes = new Set<string>();
  for (const raw of setCookies.slice(0, MAX_COOKIES)) {
    if (typeof raw !== 'string') continue;
    const [pair = '', ...attributes] = raw.split(';');
    const eq = pair.indexOf('=');
    if (eq < 0 || pair.slice(0, eq).trim() !== 'cart_currency') continue;
    const value = pair
      .slice(eq + 1)
      .trim()
      .replace(/^"(.*)"$/, '$1');
    let cleared = false;
    for (const attribute of attributes) {
      const [name = '', ...rest] = attribute.split('=');
      const key = name.trim().toLowerCase();
      const text = rest.join('=').trim();
      if (key === 'max-age' && /^-?[0-9]+$/.test(text) && Number(text) <= 0) cleared = true;
      if (key === 'expires') {
        const at = Date.parse(text);
        if (Number.isFinite(at) && at <= now) cleared = true;
      }
    }
    if (!cleared && /^[A-Za-z]{3}$/.test(value)) codes.add(value.toUpperCase());
  }
  if (codes.size === 0) return { kind: 'none' };
  if (codes.size > 1) return { kind: 'conflict' };
  return { kind: 'one', code: [...codes][0] ?? '' };
}

/** The Markets locale prefix a path starts with ("/en-ca"), when more path follows it; else "". */
function pathPrefix(pathname: string): string {
  const segments = pathname.split('/').slice(1);
  const first = segments[0];
  return first !== undefined && segments.length > 1 && LOCALE_SEGMENT.test(first)
    ? `/${first.toLowerCase()}`
    : '';
}

/** The host a store answers from, a leading `www.` aside: `www.shop.example.com` is `shop.example.com`. */
function storeHost(url: URL): string {
  return url.hostname.replace(/^www\./, '');
}

/**
 * True when an answer came from the host and market prefix it asked. A redirect to another
 * market (`/en-ca/…` → `/en-us/…`, or to the unprefixed default market) or another host answers
 * for another price list: its figure and currency are not this market's (S§2.3). Only a leading
 * `www.` added or dropped is the same store (a store's bare host redirecting to its www host, or
 * back, is routine); any other subdomain may be a regional storefront (`us.shop.example.com`), so
 * it is another host.
 * The scheme is not compared: http → https is the same store.
 */
function sameMarket(asked: string, answered: string): boolean {
  const a = httpUrl(asked);
  const b = httpUrl(answered);
  return (
    a !== null &&
    b !== null &&
    storeHost(a) === storeHost(b) &&
    a.port === b.port &&
    pathPrefix(a.pathname) === pathPrefix(b.pathname)
  );
}

/** A URL's host and market prefix, for a refusal's detail. */
function marketLabel(raw: string): string {
  const url = httpUrl(raw);
  if (url === null) return 'an unreadable URL';
  const prefix = pathPrefix(url.pathname);
  return prefix === '' ? `${url.host} (no market prefix)` : `${url.host}${prefix}`;
}

/**
 * A follow-up request's JSON, or null when it did not answer `ok` with JSON from the market it
 * asked.
 */
async function followUp(
  url: string,
  what: string,
  context: ReaderContext,
): Promise<JsonValue | null> {
  const result = await safeGet(() => context.get({ url, rung: 'api' }));
  if ('thrown' in result) return null;
  const answer = fetched(result, what, false);
  if (!answer.ok || !sameMarket(url, answer.response.finalUrl)) return null;
  const json = readJson(answer.response);
  return json.ok ? json.value : null;
}

function currencyCode(value: JsonValue | undefined): string | null {
  const code = asString(value)?.trim() ?? '';
  return /^[A-Za-z]{3}$/.test(code) ? code : null;
}

/** The `currency` that `/cart.js` states, or null when it did not answer with one. */
async function cartCurrency(url: string, context: ReaderContext): Promise<string | null> {
  return currencyCode(
    getField(asObject(await followUp(url, 'shopify /cart.js', context)), 'currency'),
  );
}

type ViewEvidence =
  | { readonly kind: 'stated'; readonly code: string; readonly price: string }
  | { readonly kind: 'none' };

/**
 * The `price_currency` the decimal `.json` view states for the variant read, with that variant's
 * decimal price to check against the `.js` figure. A currency stated with no price is no
 * evidence: the view's price must agree with the `.js` figure (S§5.2), and with nothing to
 * compare there is no agreement.
 */
async function viewCurrency(
  url: string,
  variantId: string | null,
  context: ReaderContext,
): Promise<ViewEvidence> {
  if (variantId === null) return { kind: 'none' };
  const root = await followUp(url, 'shopify product .json', context);
  const variants = asArray(getField(asObject(getField(asObject(root), 'product')), 'variants'));
  for (const entry of variants ?? []) {
    const variant = asObject(entry);
    if (idText(getField(variant, 'id')) !== variantId) continue;
    const code = currencyCode(getField(variant, 'price_currency'));
    const price = (
      asString(getField(variant, 'price')) ?? numberText(getField(variant, 'price'))
    )?.trim();
    if (code === null || price === undefined || price === '') return { kind: 'none' };
    return { kind: 'stated', code, price };
  }
  return { kind: 'none' };
}

/** Shopify's hundredths of a unit as minor units of the currency, exactly, or a refusal. */
function fromHundredths(digits: string, currency: MinorUnitCurrency): Amount {
  const exponent = minorUnitExponent(currency);
  if (!exponent.ok) return { ok: false, detail: exponent.refusal.detail };
  if (exponent.value !== 0 && exponent.value !== 2) {
    return {
      ok: false,
      detail: `${currency} has ${exponent.value} decimals; Shopify's .js integers are hundredths of a unit, which cannot carry them`,
    };
  }
  return amountOf(decimalFromScaled(digits, 2), currency);
}

function idText(value: JsonValue | undefined): string | null {
  return numberText(value) ?? cleanText(asString(value), 64);
}

/** The text of an integer price field: digits, or `missing`, or `bad` for anything else. */
function priceDigits(value: JsonValue | undefined): string | 'missing' | 'bad' {
  if (value === undefined || value === null) return 'missing';
  const text = numberText(value) ?? asString(value);
  if (text === null) return 'bad';
  return PLAIN_INTEGER.test(text.trim()) ? text.trim() : 'bad';
}

/** Every variant's integer price as a candidate, for a refusal's record. */
function variantCandidates(variants: readonly JsonObject[]): readonly RawCandidate[] {
  const seen = new Candidates();
  for (const v of variants) {
    const price = priceDigits(getField(v, 'price'));
    if (price !== 'missing' && price !== 'bad') {
      seen.add(
        `variant ${idText(getField(v, 'id')) ?? '?'} price ${price} (hundredths of a unit)`,
        CONFIDENCE.other,
      );
    }
  }
  return seen.list;
}

function optionNames(product: JsonObject): readonly (string | null)[] {
  const options = asArray(getField(product, 'options')) ?? [];
  return options.slice(0, 3).map((option) => {
    const name = asString(option) ?? asString(getField(asObject(option), 'name'));
    return cleanText(name, 100);
  });
}

function optionValues(variant: JsonObject): readonly (string | null)[] {
  const listed = asArray(getField(variant, 'options'));
  return [0, 1, 2].map((i) => {
    const value = asString(getField(variant, `option${i + 1}`)) ?? asString(listed?.[i]);
    return cleanText(value, 200);
  });
}

function isDefaultTitle(name: string | null, value: string): boolean {
  return sameText(value, 'Default Title') && (name === null || sameText(name, 'Title'));
}

function view(variant: JsonObject, names: readonly (string | null)[]): VariantView {
  const values = optionValues(variant);
  return {
    id: idText(getField(variant, 'id')),
    sku: cleanText(asString(getField(variant, 'sku')), 256),
    matchesOption(name, value) {
      for (let i = 0; i < 3; i++) {
        const own = names[i] ?? `option${i + 1}`;
        const have = values[i];
        if (sameText(own, name))
          return have !== null && have !== undefined && sameText(have, value);
      }
      return false;
    },
  };
}

function variantOptions(
  variant: JsonObject,
  names: readonly (string | null)[],
): Readonly<Record<string, string>> {
  const values = optionValues(variant);
  const entries: [string, string][] = [];
  for (let i = 0; i < 3; i++) {
    const value = values[i];
    if (value === null || value === undefined) continue;
    const name = names[i] ?? null;
    if (isDefaultTitle(name, value)) continue;
    entries.push([name ?? `option${i + 1}`, value]);
  }
  return variantRecord(entries);
}

/**
 * A variant's price for the default: its `.js` integer, exactly, when it is a positive whole number
 * of hundredths; null otherwise (missing, not an integer, or the zero placeholder). Every variant of
 * one `.js` answer is priced in the same market's currency, so the integers compare as they are.
 */
function defaultAmount(variant: JsonObject): bigint | null {
  const digits = priceDigits(getField(variant, 'price'));
  if (digits === 'missing' || digits === 'bad' || /^0+$/.test(digits)) return null;
  return BigInt(digits);
}

/** The selector that names a variant: its id, which Shopify keeps unique within a store. */
function variantSelector(variant: JsonObject): VariantSelector | null {
  const id = idText(getField(variant, 'id'));
  return id === null ? null : { variantId: id };
}

/** How the store names a variant: its public title ("A1 mini"), else its option values. */
function variantLabel(variant: JsonObject, names: readonly (string | null)[]): string | null {
  const title =
    cleanText(asString(getField(variant, 'public_title')), 200) ??
    cleanText(asString(getField(variant, 'title')), 200);
  if (title !== null && !isDefaultTitle(null, title)) return title;
  const values = Object.values(variantOptions(variant, names));
  return values.length > 0 ? values.join(' / ') : null;
}

/**
 * The variant the store itself shows on a product page whose URL selects none: Shopify's
 * `selected_or_first_available_variant`, the first available variant in the store's order (with
 * none available, the first variant, which the store's order already prefers). Null for none.
 */
function firstAvailable(variants: readonly JsonObject[]): number | null {
  const i = variants.findIndex((v) => asBoolean(getField(v, 'available')) === true);
  return i < 0 ? null : i;
}

/** The endpoint URLs with Shopify's `?currency=<code>` added: the same market, steered. */
function withCurrency(urls: Endpoints, code: MinorUnitCurrency): Endpoints {
  const add = (raw: string) => {
    const url = new URL(raw);
    url.searchParams.set('currency', code);
    return url.href;
  };
  // `/cart.js` is no evidence for a steered read and is not asked (`readFrom`).
  return { product: add(urls.product), view: add(urls.view), cart: urls.cart };
}

/**
 * True when the read's locale prefix names a country (`/en-us`) other than the user's market's.
 * The directory's pinned prefix is the user's market's by construction; a language alone (`/fr`)
 * names no country.
 */
function otherMarketPrefix(prefix: string, request: ReadRequest): boolean {
  const pinned = request.store?.marketPrefix;
  if (prefix === '' || (typeof pinned === 'string' && prefix === pinned.toLowerCase()))
    return false;
  const country = prefix.slice(1).split('-')[1];
  return country !== undefined && country.toUpperCase() !== request.market.country.toUpperCase();
}

/**
 * One read of the product, through the `.js` (and the currency follow-ups) of `urls`; then, when
 * the platform states a known currency other than the read's target, the same read once more
 * under `?currency=<target>` (see the header).
 */
async function read(request: ReadRequest, context: ReaderContext): Promise<ReaderOutcome> {
  const parsed = parseShopifyProductUrl(request.url);
  if (parsed === null) return notApplicable();
  const urls = endpoints(parsed, request);
  const first = await readFrom(request, context, parsed, urls, false);
  if (first.kind === 'no_read' && first.fetch !== null && passingFailure(first.fetch)) {
    // It could have steered: the page must not answer in another currency instead (the ladder).
    return { ...first, steerable: true };
  }
  if (first.kind !== 'read') return first;
  const target = targetCurrency(request);
  const stated = first.read.currency;
  if (stated === 'unknown' || stated === target) return first;
  const steered = await steer(request, context, parsed, urls, target, stated);
  if (steered.kind === 'failed_read') {
    // The listing needs the target currency and the steer did not prove it: a failed read of
    // that outcome, so nothing in the store's own currency is stored or adopted.
    return {
      kind: 'no_read',
      method: PLATFORM_METHOD,
      reason: 'fetch_failed',
      detail: clip(
        `shopify: the read needs ${target} and ${steered.why}; the ${stated} read is not kept`,
      ),
      candidates: first.read.candidates,
      fetch: steered.fetch,
      final: true,
    };
  }
  return { kind: 'read', read: { ...(steered.read ?? first.read), steering: steered.steering } };
}

type Steered =
  /** The steered read when it stands (else null: the store's own read stands), and what happened. */
  | {
      readonly kind: 'done';
      readonly read: ListingRead | null;
      readonly steering: CurrencySteering;
    }
  /** A passing failure: the read fails with this fetch outcome. */
  | { readonly kind: 'failed_read'; readonly fetch: FetchOutcome; readonly why: string };

/** The steering of a Shopify read (see the header and read/steer.ts, step 4). */
async function steer(
  request: ReadRequest,
  context: ReaderContext,
  parsed: ShopifyProductUrl,
  urls: Endpoints,
  target: MinorUnitCurrency,
  stated: MinorUnitCurrency,
): Promise<Steered> {
  const steeredUrls = withCurrency(urls, target);
  const steering = (
    outcome: CurrencySteering['outcome'],
    url: string | null,
    detail: string,
  ): CurrencySteering => ({
    target,
    stated,
    outcome,
    via: 'shopify_markets',
    element: 'query_parameter',
    url,
    detail: clip(detail),
  });
  const kept = (
    outcome: CurrencySteering['outcome'],
    url: string | null,
    detail: string,
  ): Steered => ({ kind: 'done', read: null, steering: steering(outcome, url, detail) });

  const product = new URL(urls.product);
  const prefix = pathPrefix(product.pathname);
  if (otherMarketPrefix(prefix, request)) {
    return kept(
      'other_market',
      null,
      `the read is under ${prefix}, another market than the user's (${request.market.country}): ?currency=${target} there would show that market's prices in ${target}; not asked`,
    );
  }
  if (steeringGivenUp(request, context.now())) {
    return kept('gave_up', null, gaveUpDetail(request, target));
  }
  // The store as the market comparison sees it: a leading `www.` aside.
  const key = steeringKey(`${storeHost(product)}:${product.port}${prefix}`, target);
  const now = context.now();
  // A listing that adopted the target was proven before: it is steered whatever the hold says.
  const held = adoptedCurrency(request) ? null : (context.steering?.held(key, now) ?? null);
  if (held !== null) {
    return kept(
      'held',
      steeredUrls.product,
      `not asked: on ${iso(held.at)} ${held.detail}; held until ${iso(held.at + STEERING_HOLD_MS)}`,
    );
  }
  const backedOff = context.steering?.backedOff(key, now) ?? null;
  if (backedOff !== null) {
    return {
      kind: 'failed_read',
      fetch: backedOff.outcome,
      why: `steering is backed off until ${iso(backedOff.until)} after ${outcomeText(backedOff.outcome)} on a request under ?currency=${target}; not asked`,
    };
  }

  // The steered requests: a session of their own (the fetcher seeds it with a read-only copy of
  // the host's cookies), marked optional.
  const session = new CookieJars();
  const outcomes: FetchOutcome[] = [];
  const steeringContext: ReaderContext = {
    get: async (r) => {
      const result = await context.get({ ...r, session, optional: true });
      outcomes.push(result.outcome);
      return result;
    },
    now: () => context.now(),
  };
  const second = await readFrom(request, steeringContext, parsed, steeredUrls, true);
  // A wall or a 429 on any steering request backs steering off for this store.
  const blocked = outcomes.find((o) => o.kind === 'wall' || o.kind === 'rate_limited');
  if (blocked !== undefined)
    context.steering?.backOff(key, context.now() + STEER_BACKOFF_MS, blocked);
  if (second.kind === 'read' && second.read.currency === target) {
    return {
      kind: 'done',
      read: second.read,
      steering: steering(
        'steered',
        steeredUrls.product,
        `Shopify states ${target} under ?currency=${target}`,
      ),
    };
  }
  const asked = `the .js under ?currency=${target}`;
  // `readFrom` asks the steered `.js` first.
  const answered = outcomes[0];
  // (b) Robots.txt refused a steering request: definitive, nothing held (the refusal is free, and
  // the setting or robots.txt may change).
  const robots = outcomes.find(robotsRefusal);
  if (robots !== undefined) {
    return kept(
      'failed',
      steeredUrls.product,
      robots === answered
        ? `${asked} was refused by robots.txt; not held`
        : `a currency follow-up under ?currency=${target} was refused by robots.txt; not held`,
    );
  }
  // The steered `.js` did not answer: passing, whatever the outcome (a 404 included).
  if (answered === undefined || answered.kind !== 'ok') {
    const fetch = answered ?? { kind: 'network_error', rung: 'api', code: 'READER_GET_THREW' };
    return { kind: 'failed_read', fetch, why: `${asked} ended ${outcomeText(fetch)}` };
  }
  // A follow-up that may answer next time leaves the currency unproven: passing.
  const followUp = outcomes.find((o) => o.kind !== 'ok' && passingFailure(o));
  if (followUp !== undefined) {
    return {
      kind: 'failed_read',
      fetch: followUp,
      why: `a currency follow-up under ?currency=${target} ended ${outcomeText(followUp)}`,
    };
  }
  if (second.kind !== 'read') {
    // A 200 that is not this product (an unclassified challenge, `{}`), another market's answer,
    // or a product that does not read: passing.
    const why =
      second.kind === 'no_read'
        ? `${asked} did not read: ${second.reason}: ${second.detail}`
        : `${asked} answered no Shopify product`;
    return { kind: 'failed_read', fetch: { kind: 'empty', rung: 'api' }, why };
  }
  // (a) Shopify answered this product and stated another currency, or none it proves: definitive,
  // and the store is held for listings with no currency yet.
  const why =
    second.read.currency === 'unknown'
      ? `Shopify states no currency under ?currency=${target}`
      : `Shopify still states ${second.read.currency} under ?currency=${target}`;
  context.steering?.remember(key, context.now(), clip(why));
  return kept('failed', steeredUrls.product, why);
}

async function readFrom(
  request: ReadRequest,
  context: ReaderContext,
  parsed: ShopifyProductUrl,
  urls: Endpoints,
  /**
   * A steered read: `/cart.js` is not asked. In a steered session it reports the currency the
   * steering parameter set, which says nothing about the one the `.js` figure is in.
   */
  steered: boolean,
): Promise<ReaderOutcome> {
  const result = await safeGet(() => context.get({ url: urls.product, rung: 'api' }));
  if ('thrown' in result) return thrownFailure('shopify product .js: the request threw');
  const answer = fetched(result, 'shopify product .js', true);
  if (!answer.ok) return answer.outcome;

  // An answer that is not a Shopify product (an HTML page served for the path, a challenge the
  // classifier did not name, truncated JSON) means this endpoint has nothing of its kind here.
  const json = readJson(answer.response);
  if (!json.ok) return notApplicable();
  const product = asObject(json.value);
  const variants = (asArray(getField(product, 'variants')) ?? [])
    .map(asObject)
    .filter((v): v is JsonObject => v !== null);
  if (product === null || variants.length === 0) return notApplicable();

  // The product's figures are for the market the `.js` answered from. Another market's price
  // list is never this listing's price, whatever currency evidence comes with it (S§2.3).
  if (!sameMarket(urls.product, answer.response.finalUrl)) {
    return noRead(
      'converted_currency',
      `shopify: the .js answered from ${marketLabel(answer.response.finalUrl)}, not the market asked (${marketLabel(urls.product)})`,
      variantCandidates(variants),
    );
  }

  // Another product's data is nothing of this listing's, whatever address it came from: as with an
  // HTML page, the endpoint has nothing here and the page is asked.
  const variantIds = [request.variant?.variantId, parsed.urlVariant, request.knownVariantId];
  if (shopifyProductFor(json.value, { handle: parsed.handle, variantIds }) === 'other') {
    return notApplicable();
  }

  const names = optionNames(product);
  const selection = selectVariant(
    variants.map((v) => view(v, names)),
    request.variant,
    parsed.urlVariant === null ? null : { id: parsed.urlVariant },
  );
  let index: number;
  let readVariants: ReadVariants | undefined;
  if (selection.ok) {
    index = selection.index;
    readVariants = variantsOf(
      variants.map((v) => ({ selector: variantSelector(v), label: variantLabel(v, names) })),
      index,
    );
  } else if (selection.unselected === true) {
    // Neither the selector nor `?variant=` names one: the plain product, the cheapest available
    // variant (S§5.2). The `.js` payload states no restock date, so a sold-out variant never
    // competes while one is available.
    const chosen = defaultSelection(
      variants.map((v) => ({
        amount: defaultAmount(v),
        selector: variantSelector(v),
        label: variantLabel(v, names),
        ready: asBoolean(getField(v, 'available')) === true,
      })),
      firstAvailable(variants),
      urlNamesVariant(
        httpUrl(request.url),
        names.filter((n): n is string => n !== null),
      ),
    );
    if (!chosen.ok) {
      return noRead('variant_not_found', `shopify: ${chosen.detail}`, variantCandidates(variants));
    }
    index = chosen.index;
    readVariants = chosen.variants;
  } else {
    return noRead('variant_not_found', `shopify: ${selection.detail}`, variantCandidates(variants));
  }

  const variant = variants[index] as JsonObject;
  const available = asBoolean(getField(variant, 'available'));
  const availability = available === null ? 'unknown' : available ? 'in' : 'out';
  const rawPrice = getField(variant, 'price');
  const price = priceDigits(rawPrice);
  const compare = priceDigits(getField(variant, 'compare_at_price'));
  const seen = new Candidates();
  const unit = '(hundredths of a unit)';
  if (price !== 'missing') {
    const text =
      price === 'bad' ? (numberText(rawPrice) ?? asString(rawPrice) ?? '(not a number)') : price;
    seen.add(`price ${text} ${unit}`, CONFIDENCE.sticker);
  }
  if (compare !== 'missing' && compare !== 'bad') {
    seen.add(`compare_at_price ${compare} ${unit}`, CONFIDENCE.reference);
  }
  const fields = {
    title: cleanText(titleText(asString(getField(product, 'title'))), 500),
    identifiers: {
      brand: null,
      gtin: gtinText(asString(getField(variant, 'barcode'))),
      mpn: null,
      sku: cleanText(asString(getField(variant, 'sku')), 256),
      externalId: idText(getField(variant, 'id')),
    },
    variant: variantOptions(variant, names),
    availability,
    variants: readVariants,
  } as const;

  if (price === 'bad') {
    return noRead('unreadable_price', 'shopify: the variant price is not an integer', seen.list);
  }
  if (price === 'missing') {
    if (availability !== 'out') {
      return noRead('no_price', 'shopify: the selected variant states no price', seen.list);
    }
  } else if (/^0+$/.test(price)) {
    return noRead('no_price', 'shopify: a zero price is a placeholder, not a price', seen.list);
  }

  // The currency the platform states for this session and market: the cookie on this response,
  // else the `.json` view's price_currency, else /cart.js.
  const unknown = () =>
    platformRead({
      ...fields,
      currency: 'unknown',
      sticker: null,
      referenceClaimed: null,
      candidates: seen.list,
    });
  const evidence = cookieCurrency(answer.response.setCookies, context.now());
  let stated: string | null = null;
  let viewPrice: string | null = null;
  if (evidence.kind === 'one') stated = evidence.code;
  else if (evidence.kind === 'none' && price !== 'missing') {
    // With no `.js` figure (a sold-out variant with no price) neither follow-up is asked: the
    // view would have nothing to agree with, and /cart.js is a fallback only (see the header).
    const view = await viewCurrency(urls.view, fields.identifiers.externalId, context);
    if (view.kind === 'stated') {
      stated = view.code;
      viewPrice = view.price;
      seen.add(`.json price ${viewPrice} ${view.code}`, CONFIDENCE.sticker);
    } else if (!steered) stated = await cartCurrency(urls.cart, context);
  }
  const currency = platformCurrency(parsed.host, stated);
  if (!currency.ok) return unknown();

  let sticker: number | null = null;
  if (price !== 'missing') {
    const amount = fromHundredths(price, currency.currency);
    if (!amount.ok) {
      return noRead(
        'unreadable_price',
        `shopify ${currency.currency}: ${amount.detail}`,
        seen.list,
      );
    }
    sticker = amount.minor;
  }
  if (viewPrice !== null) {
    // The `.json` view stated the currency beside its own price: both answers must agree, and a
    // currency the view decided with no `.js` figure to compare is not believed.
    const check = amountOf(viewPrice, currency.currency);
    if (sticker === null || !check.ok || check.minor !== sticker) return unknown();
  }
  let referenceClaimed: number | null = null;
  if (sticker !== null && compare !== 'missing' && compare !== 'bad') {
    const amount = fromHundredths(compare, currency.currency);
    if (amount.ok && amount.minor > sticker) referenceClaimed = amount.minor;
  }
  return platformRead({
    ...fields,
    currency: currency.currency,
    sticker,
    referenceClaimed,
    candidates: seen.list,
  });
}

/**
 * Applies, without a request, to a Shopify product path on a store the directory calls Shopify,
 * and on a store whose platform is unknown (one `.js` probe; a host that is not Shopify answers
 * 404, which is `not_applicable`). Never on a store the directory gives another platform.
 */
function applies(request: ReadRequest): boolean {
  const platform = platformOf(request);
  if (platform !== 'shopify' && platform !== 'unknown') return false;
  return parseShopifyProductUrl(request.url) !== null;
}

export const shopifyReader: EndpointReader = { method: PLATFORM_METHOD, applies, read };
