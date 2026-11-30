// Currency steering (S§5.2 "Currency steering", S§2.3; the owner's ruling of 2026-11-29: "The user
// will eventually be able to set his desired currency. Add functionality to dynamically set the
// currency on sites like these."). Model-free and deterministic. A read whose store states a known
// currency other than the desired one is steered through the store's own switch, and the steered
// read stands only when it states the desired currency itself. Nothing is ever converted or
// relabelled: when steering does not take, the read keeps the currency the store stated, and
// `ListingRead.steering` says why.
//
// The page switch, precisely (Shopify's `?currency=` is in platform/shopify.ts):
//
// 1. Asked only of a page read (the ladder's step 3) in a known currency C other than the desired
//    one D. A WooCommerce or Magento store (the directory's platform, the page's Magento init
//    script, a WooCommerce generator tag) is left alone: their switchers show the base price
//    converted at the admin's rates (Magento bills in its base currency), which S§2.3 refuses.
// 2. Detected on the page itself, never guessed: a link shown on the page (not in a template or
//    SVG), or one submission of a GET form (a select's option, or hidden fields), resolved against
//    the document base, on the page's own origin (scheme, host and port; no user info), with one
//    query parameter whose value is exactly D, as written. It is a switch only when the page also
//    offers the same choice for C: the same origin and path and the same other parameters, that
//    one parameter set to C (canakit: `SwitchCurrency.aspx?cid=USD` beside `?cid=CAD`). The same
//    switch shown twice is one; two different switches to D are ambiguous and neither is followed.
// 3. One GET of the switch on the `http` rung with the page as Referer, through the read's own
//    `context.get`: guarded, paced, robots and the request budget apply, and the cookie it sets
//    lands in the host's jar (packages/fetch, one jar per host). It must end `ok` on the page's
//    origin (redirects are followed and re-checked by the guard).
// 4. One more GET of the listing URL, read by the same document readers and decided with the
//    endpoint readers' records as before. It stands only when it reads, its currency is D, and
//    every currency the page's markup declares (OpenGraph and schema.org `priceCurrency`, in
//    JSON-LD and microdata) is D: a D the reader inferred from the locale or the host is not the
//    store stating it.
// Any other end is `failed` and the first read stands. A page read in D, or in no known currency,
// is not steered.
import type { PageResponse, PageResult } from '@agentic-dasher/fetch';
import type { FetchOutcome, MinorUnitCurrency } from '@agentic-dasher/shared';
import { type PageFacts, pageFacts } from '../structured/html.ts';
import { JsonNumber, type JsonValue, parseLenientJson } from '../structured/json.ts';
import type { CurrencySteering, ListingRead, ReaderContext, ReadRequest } from './contract.ts';
import { type Decision, decide, type MethodRecord } from './decide.ts';

/** The currency reads are steered to: the market's desired currency, else its currency. */
export function desiredCurrency(request: ReadRequest): MinorUnitCurrency {
  return request.market.desiredCurrency ?? request.market.currency;
}

export type SwitchSearch =
  | { readonly kind: 'found'; readonly url: string; readonly via: 'switch_link' | 'switch_form' }
  | { readonly kind: 'none' }
  | { readonly kind: 'ambiguous'; readonly urls: readonly string[] };

const MAX_DETAIL = 300;
/** A switch is a short URL: longer ones, or ones with more parameters, are not compared. */
const MAX_SWITCH_URL = 2048;
const MAX_SWITCH_PARAMS = 20;
/** JSON-LD values walked looking for `priceCurrency`, over all blocks of a page. */
const DECLARED_NODES = 300_000;

function clip(text: string): string {
  return text.length > MAX_DETAIL ? `${text.slice(0, MAX_DETAIL - 1)}…` : text;
}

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
 * The page's own switch from `current` to `desired` (step 2 above), or none, or several. Pure: it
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
  const targets: { url: string; via: 'switch_link' | 'switch_form' }[] = [];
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
        targets.push({ url: url.href, via: choice.via === 'link' ? 'switch_link' : 'switch_form' });
      }
    });
  }
  const order = [...groups.values()]
    .filter((g) => g.fromCurrent)
    .flatMap((g) => g.toDesired)
    .sort((a, b) => a - b);
  const found: { url: string; via: 'switch_link' | 'switch_form' }[] = [];
  for (const i of order) {
    const target = targets[i];
    if (target !== undefined && !found.some((f) => f.url === target.url)) found.push(target);
  }
  const [first] = found;
  if (first === undefined) return { kind: 'none' };
  if (found.length > 1) return { kind: 'ambiguous', urls: found.map((f) => f.url) };
  return { kind: 'found', url: first.url, via: first.via };
}

function collectPriceCurrency(root: JsonValue, out: Set<string>, budget: { left: number }): void {
  const stack: JsonValue[] = [root];
  while (stack.length > 0 && budget.left > 0) {
    budget.left -= 1;
    const value = stack.pop() as JsonValue;
    if (Array.isArray(value)) {
      for (const v of value) stack.push(v);
    } else if (value !== null && typeof value === 'object' && !(value instanceof JsonNumber)) {
      for (const key of Object.keys(value)) {
        const v = value[key] as JsonValue;
        if (key === 'priceCurrency') {
          for (const c of Array.isArray(v) ? v : [v]) if (typeof c === 'string') add(out, c);
        } else if (v !== null && typeof v === 'object') stack.push(v);
      }
    }
  }
}

function add(out: Set<string>, code: string): void {
  const trimmed = code.trim().toUpperCase();
  if (trimmed !== '') out.add(trimmed);
}

/**
 * Every currency the page's markup declares for a price: OpenGraph `product:price:currency` and
 * `og:price:currency`, schema.org `priceCurrency` in JSON-LD, in microdata and in meta tags. Upper
 * case, distinct, in no particular order. Empty when the page declares none.
 */
export function declaredCurrencies(page: PageResponse): readonly string[] {
  const facts = pageFacts(page);
  const out = new Set<string>();
  for (const m of facts.metas) {
    if (['product:price:currency', 'og:price:currency', 'pricecurrency'].includes(m.key)) {
      add(out, m.content);
    }
  }
  for (const item of facts.items) {
    for (const v of item.props.priceCurrency ?? []) if (typeof v === 'string') add(out, v);
  }
  const budget = { left: DECLARED_NODES };
  for (const block of facts.jsonLd) {
    if (budget.left <= 0) break;
    const parsed = parseLenientJson(block, { maxDepth: 64, maxNodes: budget.left });
    if (!parsed.ok) continue;
    collectPriceCurrency(parsed.value, out, budget);
  }
  return [...out];
}

/** Why the page's switcher is not followed, for a platform whose switchers convert; else null. */
function leftAlone(request: ReadRequest, facts: PageFacts): string | null {
  const platform = request.store?.platform;
  const what =
    platform === 'woo' || platform === 'magento'
      ? `a ${platform === 'woo' ? 'WooCommerce' : 'Magento'} store`
      : facts.magentoInit
        ? 'a Magento page'
        : facts.metas.some((m) => m.key === 'generator' && /^woocommerce\b/i.test(m.content.trim()))
          ? 'a WooCommerce page'
          : null;
  return what === null
    ? null
    : `${what}: its currency switcher shows the base price converted at the admin's rates, not a price the store bills in; not followed`;
}

function outcomeText(outcome: FetchOutcome): string {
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

async function get(
  context: ReaderContext,
  request: Parameters<ReaderContext['get']>[0],
): Promise<PageResult | null> {
  try {
    return await context.get(request);
  } catch {
    return null;
  }
}

export interface PageSteerInput {
  readonly request: ReadRequest;
  /** The page the read came from. */
  readonly page: PageResponse;
  /** The read the ladder decided on that page. */
  readonly read: ListingRead;
  readonly context: ReaderContext;
  /** The endpoint readers' records: they take part in the steered page's decision as before. */
  readonly endpointRecords: readonly MethodRecord[];
  /** Reads a page with the document readers (the ladder's step 3). */
  readonly readPage: (page: PageResponse) => readonly MethodRecord[];
}

export type PageSteerResult =
  /** The first read stands; `steering` says why. */
  | { readonly kind: 'kept'; readonly steering: CurrencySteering }
  /** The steered page's read stands: its records and its decision. */
  | {
      readonly kind: 'steered';
      readonly steering: CurrencySteering;
      readonly records: readonly MethodRecord[];
      readonly decision: Extract<Decision, { kind: 'read' }>;
    };

/**
 * Steers a page read to the desired currency (see the header). Null when there is nothing to steer:
 * the read is in the desired currency, or in no known currency. Never throws for a store's answer.
 */
export async function steerPage(input: PageSteerInput): Promise<PageSteerResult | null> {
  const { request, page, read, context } = input;
  const desired = desiredCurrency(request);
  const stated = read.currency;
  if (stated === 'unknown' || stated === desired) return null;
  const record = (
    outcome: CurrencySteering['outcome'],
    via: CurrencySteering['via'],
    url: string | null,
    detail: string,
  ): CurrencySteering => ({ desired, stated, outcome, via, url, detail: clip(detail) });

  const facts = pageFacts(page);
  const left = leftAlone(request, facts);
  if (left !== null) return { kind: 'kept', steering: record('no_switch', null, null, left) };
  const found = findCurrencySwitch(page, stated, desired);
  if (found.kind === 'none') {
    const detail = `the page offers no switch of its own from ${stated} to ${desired}`;
    return { kind: 'kept', steering: record('no_switch', null, null, detail) };
  }
  if (found.kind === 'ambiguous') {
    const detail = `the page offers ${found.urls.length} different switches to ${desired}; none is followed`;
    return { kind: 'kept', steering: record('failed', null, null, detail) };
  }
  const { url, via } = found;
  const failed = (detail: string): PageSteerResult => ({
    kind: 'kept',
    steering: record('failed', via, url, detail),
  });

  const switched = await get(context, { url, rung: 'http', referer: page.finalUrl });
  if (switched === null) return failed('the switch request threw');
  if (switched.outcome.kind !== 'ok' || switched.response === null) {
    return failed(`the switch request ended ${outcomeText(switched.outcome)}`);
  }
  const landed = httpUrl(switched.response.finalUrl);
  if (landed === null || landed.origin !== new URL(url).origin) {
    return failed('the switch redirected to another origin');
  }

  const again = await get(context, { url: request.url, rung: 'http' });
  if (again === null) return failed('the steered page request threw');
  if (again.outcome.kind !== 'ok' || again.response === null) {
    return failed(`the steered page fetch ended ${outcomeText(again.outcome)}`);
  }
  const records = input.readPage(again.response);
  const decision = decide([...input.endpointRecords, ...records]);
  if (decision.kind !== 'read') {
    return failed(`the steered page did not read: ${decision.reason}: ${decision.detail}`);
  }
  if (decision.read.currency !== desired) {
    return failed(`the steered page reads ${decision.read.currency}, not ${desired}`);
  }
  const declared = declaredCurrencies(again.response);
  if (declared.length !== 1 || declared[0] !== desired) {
    return failed(
      declared.length === 0
        ? `the steered page reads ${desired} but its markup declares no currency`
        : `the steered page's markup declares ${[...declared].sort().join(' and ')}`,
    );
  }
  return {
    kind: 'steered',
    steering: record(
      'steered',
      via,
      url,
      `steered from ${stated} to ${desired} through the store's own switch`,
    ),
    records,
    decision,
  };
}
