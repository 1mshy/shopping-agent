// Currency steering (S§5.2 "Currency steering", S§2.3; the owner's rulings of 2026-11-29: "The
// user will eventually be able to set his desired currency. Add functionality to dynamically set
// the currency on sites like these." and, on the review of PR 55, "proven billing only"). Model-free
// and deterministic. A read whose store states a known currency other than its target is steered
// through the store's own switch only where a platform answer can then prove the store bills in the
// target currency; page markup (`priceCurrency`, `og:price:currency`) proves only what a page
// displays, and switchers that convert at the store's own rates rewrite it too. Nothing is ever
// converted or relabelled: when steering does not take, the read keeps the currency the store
// stated, and `ListingRead.steering` says why.
//
// The rule, precisely:
//
// 1. The target T is the currency the listing adopted (S§5.8), else the desired currency
//    (`targetCurrency`): currency belongs to the listing (S§2.2), so a listing that adopted USD
//    keeps reading USD, and a read already in T is not steered.
// 2. Which switches are used, and on what evidence, is decided in one place (`acceptStoreSwitch`):
//    - `shopify_markets`, Shopify's `?currency=T` on the `.js` (platform/shopify.ts): used, and the
//      steered read stands only when Shopify's own answer states T (the `cart_currency` cookie on
//      the steered response, else the `.json` view, else `/cart.js`, under the same market prefix);
//    - `page_switch`, a store's own link or GET form found on a page: no page-switch kind has a
//      documented platform answer (a cart or checkout JSON the platform serves) that would state
//      the currency billed after the switch, so it could never be proven. It is recorded and not
//      asked (`unproven_billing`): no request, and nothing left in any session;
//    - `woo_plugin`, `magento`, `oscommerce`: not used (`not_used`); they show the base price
//      converted at the admin's rates, and some only display it.
// 3. A page switch is detected from the page itself, never guessed (`findCurrencySwitch`): a link
//    shown on the page (not in a template or SVG), or one submission of a GET form (a select's
//    option, or hidden fields; never a form whose submit button posts or names its own action),
//    resolved against the document base, on the page's own origin (scheme, host and port; no user
//    info), with one query parameter whose value is exactly T, as written, beside the same choice
//    for the stated currency C (canakit: `SwitchCurrency.aspx?cid=USD` beside `?cid=CAD`). Its kind
//    (`switchKind`): a WooCommerce page (the directory's platform, the generator tag, the
//    `woocommerce` body class, assets from WooCommerce's plugin directory) or a Magento one (the
//    platform, a Magento init script) gives its switch that kind; a switch carrying osCommerce's
//    or Zen Cart's own parameters is `oscommerce`; any other is `page_switch`.
// 4. A Shopify steer the listing needs (the orchestrator's rules on the second and third reviews
//    of PR 55). Definitive, and the store's own read stands, only when (a) Shopify answered the
//    steered request with this product and stated another currency, or none it proves (the store,
//    market prefix and T are then held for `STEERING_HOLD_MS` for listings with no currency yet;
//    one that adopted T is steered on every read), or (b) robots.txt refused a steering request
//    (nothing held). Everything else is passing and makes the read a failed read: a 429, a 5xx, a
//    network error, an empty answer, the budget, a closed host, a wall, a 200 that is not the
//    product, a login or payment wall, a 404 on the steered `.js`. So is a passing failure of the
//    unsteered `.js` itself, whose page would only state the store's own currency (the ladder
//    takes no later rung's read in another currency than T then). Two bounds: after a wall or a
//    429 on a steering request the store is not steered for `STEER_BACKOFF_MS` (a read that needs
//    it is a failed read, with no request), and a listing with no currency yet whose last
//    `STEER_GIVE_UP_AFTER` checks failed and that was first seen `STEER_GIVE_UP_AFTER_MS` ago gives
//    up (`gave_up`): the store's own read stands.
import type { PageResponse } from '@agentic-dasher/fetch';
import type { FetchOutcome, MinorUnitCurrency } from '@agentic-dasher/shared';
import { type PageFacts, pageFacts } from '../structured/html.ts';
import type {
  CurrencySteering,
  ListingRead,
  ReadRequest,
  SteeringMemory,
  StoreSwitchKind,
} from './contract.ts';

/** The currency the user wants prices in: the market's desired currency, else its currency. */
export function desiredCurrency(request: ReadRequest): MinorUnitCurrency {
  return request.market.desiredCurrency ?? request.market.currency;
}

/**
 * The currency a read is steered to: the listing's adopted currency when it has one (currency
 * belongs to the listing, S§2.2), else the desired currency.
 */
export function targetCurrency(request: ReadRequest): MinorUnitCurrency {
  const own = request.listingCurrency;
  return own !== undefined && own !== 'unknown' ? own : desiredCurrency(request);
}

export const STORE_SWITCH_KINDS: readonly StoreSwitchKind[] = [
  'shopify_markets',
  'page_switch',
  'woo_plugin',
  'magento',
  'oscommerce',
];

/**
 * What a switch of this kind needs before a steered price is accepted (the owner's ruling of
 * 2026-11-29, "proven billing only": accept a steered price only on evidence that the store bills
 * in that currency, not merely displays it). The one place the trust decision lives.
 * - `platform_answer`: followed; the steered read stands only when the platform's own answer
 *   states the target currency (Shopify Markets: presentment prices are the shop's own, ruling of
 *   2026-11-23).
 * - `unproven`: no platform answer is known that could prove billing after this switch; it is
 *   recorded and not asked.
 * - `not_used`: a switcher that converts at the admin's rates (some only display); never asked.
 */
export function acceptStoreSwitch(
  kind: StoreSwitchKind,
): 'platform_answer' | 'unproven' | 'not_used' {
  switch (kind) {
    case 'shopify_markets':
      return 'platform_answer';
    case 'page_switch':
      return 'unproven';
    case 'woo_plugin':
    case 'magento':
    case 'oscommerce':
      return 'not_used';
  }
}

/**
 * How long a steer that did not take is held before the store is asked again. Seven days; the
 * owner is being asked, so it is one constant.
 */
export const STEERING_HOLD_MS = 7 * 24 * 3600_000;
/** After a wall or a 429 on a steering request, the store is not steered for this long. */
export const STEER_BACKOFF_MS = 6 * 3600_000;
/** A listing with no currency yet gives up steering after this many failed checks in a row… */
export const STEER_GIVE_UP_AFTER = 3;
/**
 * …and only once this long has passed since `listingSince` (a watch began tracking it): the back-off expires several
 * times first, so a store that honours the currency again is steered before anything is adopted.
 */
export const STEER_GIVE_UP_AFTER_MS = 24 * 3600_000;
const MEMORY_LIMIT = 10_000;

/** True when the listing has adopted a currency (it never gives up steering, nor is held). */
export function adoptedCurrency(request: ReadRequest): boolean {
  return request.listingCurrency !== undefined && request.listingCurrency !== 'unknown';
}

/**
 * True at `now` when a listing with no currency yet has failed `STEER_GIVE_UP_AFTER` checks in a
 * row and was first seen `STEER_GIVE_UP_AFTER_MS` ago or more: its read is no longer steered, and
 * the store's own currency stands, to be adopted. A listing of unknown age never gives up.
 */
export function steeringGivenUp(request: ReadRequest, now: number): boolean {
  const since = request.listingSince;
  return (
    !adoptedCurrency(request) &&
    (request.failedChecks ?? 0) >= STEER_GIVE_UP_AFTER &&
    since !== undefined &&
    Number.isFinite(since) &&
    now - since >= STEER_GIVE_UP_AFTER_MS
  );
}

/** The detail of a read whose steering was given up. */
export function gaveUpDetail(request: ReadRequest, target: MinorUnitCurrency): string {
  return `steering to ${target} given up: the listing has no currency yet, its last ${request.failedChecks ?? 0} checks failed and it has been tracked (with no watch, known) since ${iso(request.listingSince ?? Number.NaN)}; the store's own currency stands`;
}

/**
 * A steering memory in process memory: at most `limit` entries, the oldest dropped first. A
 * restart forgets it, so each held store is asked once more after one.
 */
export function createSteeringMemory(limit = MEMORY_LIMIT): SteeringMemory {
  const entries = new Map<string, { at: number; detail: string }>();
  const backoffs = new Map<string, { until: number; outcome: FetchOutcome }>();
  return {
    backedOff(key, now) {
      const entry = backoffs.get(key);
      if (entry === undefined) return null;
      if (now >= entry.until || entry.until - now > STEER_BACKOFF_MS) {
        backoffs.delete(key);
        return null;
      }
      return entry;
    },
    backOff(key, until, outcome) {
      backoffs.delete(key);
      backoffs.set(key, { until, outcome });
      while (backoffs.size > limit) {
        const oldest = backoffs.keys().next().value;
        if (oldest === undefined) break;
        backoffs.delete(oldest);
      }
    },
    held(key, now) {
      const entry = entries.get(key);
      if (entry === undefined) return null;
      if (now - entry.at >= STEERING_HOLD_MS || now < entry.at) {
        entries.delete(key);
        return null;
      }
      return entry;
    },
    remember(key, at, detail) {
      entries.delete(key);
      entries.set(key, { at, detail });
      while (entries.size > limit) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },
  };
}

/**
 * The memory key of a store's market and a target currency. `market` is the store's host (a
 * leading `www.` aside, as the market comparison treats it), port and market prefix.
 */
export function steeringKey(market: string, target: MinorUnitCurrency): string {
  return `${market} ${target}`;
}

/**
 * True when a steering request's outcome says nothing about the store's currency: it may answer
 * next time (a 429, a 5xx, a network error or timeout, an empty answer, the budget, a closed host,
 * a wall). A needed steer that ends so is a failed read. A refusal by robots.txt is not passing:
 * it would refuse every read (`robotsRefusal`).
 */
export function passingFailure(outcome: FetchOutcome): boolean {
  switch (outcome.kind) {
    case 'rate_limited':
    case 'server_error':
    case 'network_error':
    case 'empty':
    case 'wall':
      return true;
    case 'refused_by_policy':
      return outcome.reason !== 'robots';
    default:
      return false;
  }
}

/**
 * True when robots.txt refused a steering request (under the `respect` setting). Definitive for
 * the read, with no usable switch: the store's own read stands. Nothing is held, since the
 * refusal costs no request and the setting or robots.txt may change.
 */
export function robotsRefusal(outcome: FetchOutcome): boolean {
  return outcome.kind === 'refused_by_policy' && outcome.reason === 'robots';
}

/** A fetch outcome in a few words, for a steering detail. */
export function outcomeText(outcome: FetchOutcome): string {
  switch (outcome.kind) {
    case 'refused_by_policy':
      return `refused_by_policy (${outcome.reason})`;
    case 'network_error':
      return `network_error (${outcome.code})`;
    case 'wall':
      return `wall (${outcome.vendor ?? 'unknown'}, ${outcome.mode})`;
    default:
      return outcome.kind;
  }
}

export function iso(ms: number): string {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : String(ms);
}

const MAX_DETAIL = 300;

export function clip(text: string): string {
  return text.length > MAX_DETAIL ? `${text.slice(0, MAX_DETAIL - 1)}…` : text;
}

export type SwitchSearch =
  | { readonly kind: 'found'; readonly url: string; readonly element: 'link' | 'form' }
  | { readonly kind: 'none' }
  | { readonly kind: 'ambiguous'; readonly urls: readonly string[] };

/** A switch is a short URL: longer ones, or ones with more parameters, are not compared. */
const MAX_SWITCH_URL = 2048;
const MAX_SWITCH_PARAMS = 20;

/** Orders name-value pairs by name, then value, a left-out value (null) first. */
function byPair(
  [a, x]: readonly [string, string | null],
  [b, y]: readonly [string, string | null],
): number {
  if (a !== b) return a < b ? -1 : 1;
  if (x === y) return 0;
  if (x === null) return -1;
  if (y === null) return 1;
  return x < y ? -1 : 1;
}

function httpUrl(raw: string, base?: URL): URL | null {
  const url = URL.parse(raw, base);
  if (url === null || (url.protocol !== 'https:' && url.protocol !== 'http:')) return null;
  return url;
}

/**
 * The page's own switch from `current` to `desired` (step 3 above), or none, or several. Pure: it
 * reads the page and follows nothing.
 */
export function findCurrencySwitch(
  page: PageResponse,
  current: MinorUnitCurrency,
  desired: MinorUnitCurrency,
): SwitchSearch {
  const facts = pageFacts(page);
  const pageUrl = httpUrl(page.finalUrl);
  if (facts.refused !== null || pageUrl === null || current === desired) return { kind: 'none' };
  const base = (facts.baseHref !== null ? URL.parse(facts.baseHref, pageUrl) : null) ?? pageUrl;

  // The choices that differ only in one parameter's value share a key: origin, path and every
  // other parameter, sorted, with that parameter's value left out.
  const groups = new Map<string, { fromCurrent: boolean; toDesired: number[] }>();
  const targets: { url: string; element: 'link' | 'form' }[] = [];
  for (const choice of facts.switchChoices) {
    const url = httpUrl(choice.target, base);
    if (url === null) continue;
    if (choice.query !== null) {
      url.search = new URLSearchParams(choice.query.map(([n, v]) => [n, v])).toString();
    }
    url.hash = '';
    if (url.origin !== pageUrl.origin || url.username !== '' || url.password !== '') continue;
    if (url.href.length > MAX_SWITCH_URL) continue;
    const params = [...url.searchParams];
    if (params.length > MAX_SWITCH_PARAMS) continue;
    params.forEach(([name, value], i) => {
      if (value !== desired && value !== current) return;
      // The code in two parameters names nothing exactly.
      if (params.filter(([, v]) => v === value).length > 1) return;
      const rest = params
        .map(([n, v], j): [string, string | null] => [n, j === i ? null : v])
        .sort(byPair);
      const key = `${url.origin}${url.pathname}\u0000${name}\u0000${JSON.stringify(rest)}`;
      const group = groups.get(key) ?? { fromCurrent: false, toDesired: [] };
      groups.set(key, group);
      if (value === current) group.fromCurrent = true;
      else {
        group.toDesired.push(targets.length);
        targets.push({ url: url.href, element: choice.via });
      }
    });
  }
  const order = [...groups.values()]
    .filter((g) => g.fromCurrent)
    .flatMap((g) => g.toDesired)
    .sort((a, b) => a - b);
  const found: { url: string; element: 'link' | 'form' }[] = [];
  for (const i of order) {
    const target = targets[i];
    if (target !== undefined && !found.some((f) => f.url === target.url)) found.push(target);
  }
  const [first] = found;
  if (first === undefined) return { kind: 'none' };
  if (found.length > 1) return { kind: 'ambiguous', urls: found.map((f) => f.url) };
  return { kind: 'found', url: first.url, element: first.element };
}

/** The platform a page's switcher belongs to, when it is one whose switchers are told apart. */
function platformKind(request: ReadRequest, facts: PageFacts): StoreSwitchKind | null {
  const platform = request.store?.platform;
  const classes = (facts.bodyClass ?? '').split(/\s+/);
  if (
    platform === 'woo' ||
    facts.wooCommerceAsset ||
    classes.includes('woocommerce') ||
    classes.includes('woocommerce-page') ||
    facts.metas.some((m) => m.key === 'generator' && /^woocommerce\b/i.test(m.content.trim()))
  ) {
    return 'woo_plugin';
  }
  if (platform === 'magento' || facts.magentoInit) return 'magento';
  return null;
}

/** A switch kind in words, for a steering detail. */
const KIND_TEXT: Readonly<Record<StoreSwitchKind, string>> = {
  shopify_markets: "Shopify Markets' ?currency=",
  page_switch: 'a currency switch of its own',
  woo_plugin: 'a WooCommerce currency switcher',
  magento: 'a Magento currency switcher',
  oscommerce: 'an osCommerce or Zen Cart currency box',
};

/** osCommerce's and Zen Cart's own parameters, which their currency box carries along. */
const OSCOMMERCE_PARAMS = ['main_page', 'products_id', 'cPath', 'osCsid', 'zenid'];

function switchKind(
  request: ReadRequest,
  facts: PageFacts,
  urls: readonly string[],
): StoreSwitchKind {
  const platform = platformKind(request, facts);
  if (platform !== null) return platform;
  for (const raw of urls) {
    const url = URL.parse(raw);
    if (url !== null && OSCOMMERCE_PARAMS.some((p) => url.searchParams.has(p))) return 'oscommerce';
  }
  return 'page_switch';
}

/**
 * The steering of a page read (see the header): what the page offers and why it is not asked.
 * Null when there is nothing to steer: the read is in its target currency, or in no known
 * currency. Pure: no page switch kind is asked (step 2), so this makes no request.
 */
export function steerPage(input: {
  readonly request: ReadRequest;
  /** The page the read came from. */
  readonly page: PageResponse;
  /** The read the ladder decided on that page. */
  readonly read: ListingRead;
}): CurrencySteering | null {
  const { request, page, read } = input;
  const target = targetCurrency(request);
  const stated = read.currency;
  if (stated === 'unknown' || stated === target) return null;
  const steering = (
    outcome: CurrencySteering['outcome'],
    via: CurrencySteering['via'],
    element: CurrencySteering['element'],
    url: string | null,
    detail: string,
  ): CurrencySteering => ({ target, stated, outcome, via, element, url, detail: clip(detail) });

  const found = findCurrencySwitch(page, stated, target);
  if (found.kind === 'none') {
    return steering(
      'no_switch',
      null,
      null,
      null,
      `the page offers no switch of its own from ${stated} to ${target}`,
    );
  }
  const urls = found.kind === 'found' ? [found.url] : found.urls;
  const kind = switchKind(request, pageFacts(page), urls);
  const element = found.kind === 'found' ? found.element : null;
  const url = found.kind === 'found' ? found.url : null;
  const offered =
    found.kind === 'found'
      ? `the page offers ${KIND_TEXT[kind]} to ${target}`
      : `the page offers ${found.urls.length} different switches to ${target} (${KIND_TEXT[kind]})`;
  if (acceptStoreSwitch(kind) === 'not_used') {
    return steering(
      'not_used',
      kind,
      element,
      url,
      `${offered}; not used: it shows the base price converted at the store's own rates, not a price the store is shown to bill in`,
    );
  }
  return steering(
    'unproven_billing',
    kind,
    element,
    url,
    `${offered}; not asked: no platform answer would prove the store then bills in ${target} (page markup is not billing evidence)`,
  );
}
