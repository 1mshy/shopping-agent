// The web-discovery candidate filter (S§5.3 "URL candidate filter", S§5.6 fast mode step 3; ported
// from the predecessor's web_discovery.pick_candidates, corpus area `candidate-filter`): which of a
// web search's hits to read, grouped by store in reading order, and why every other hit was
// dropped, so the coverage record can account for each one (S§2 invariant 8). The engine's title
// and snippet are never read and never carried: a price seen there is not a price (S§2 invariant 1).
// The regional storefront rewrite (regionalListingUrl, S§2 invariant 3) is the caller's, applied to
// the hits before they come here, as it needs the store's storefronts from the directory.
import { countryCode, currencyForCountry } from '../currency/countries.ts';
import { hostMarket, normaliseHost } from '../currency/host.ts';
import type { UserMarket } from '../market/storefront.ts';
import { normaliseWatchInput } from '../watches/intake.ts';
import { deniedHost } from './deny.ts';
import { type ProductSignal, productSignal } from './signal.ts';

/** At most this many stores are read from one search (S§5.3). */
export const CANDIDATE_HOSTS = 25;
/** At most this many links per store: the second is the fallback when the first is a dead link
 * or another variant, never a reason to crawl a site (S§5.3). */
export const CANDIDATE_LINKS_PER_HOST = 2;

/** One web-search hit as the search provider returned it. */
export interface SearchHit {
  readonly url: string;
  /** Never read, never carried to the result. */
  readonly title: string;
  /** Never read, never carried to the result. */
  readonly snippet: string;
  /** The engine that returned it. */
  readonly engine: string;
}

/** What the store directory knows of a host. */
export interface KnownStore {
  readonly host: string;
  /** The country it sells in; null when the directory does not know. */
  readonly country: string | null;
  /** The directory already searches it through a route of its own (S§5.2). */
  readonly searchable: boolean;
}

export interface CandidateInput {
  /** In the order the search returned them; a hit is named by its index here. */
  readonly hits: readonly SearchHit[];
  /** What was searched for: decides whether a descriptive slug names the product. */
  readonly query: string;
  readonly market: UserMarket;
  /** Hosts the store directory knows; the first entry for a host counts. */
  readonly known?: readonly KnownStore[];
  /** Defaults: CANDIDATE_HOSTS and CANDIDATE_LINKS_PER_HOST. Each a non-negative safe integer. */
  readonly limits?: { readonly hosts?: number; readonly linksPerHost?: number };
}

/** Why a hit is not a candidate, checked in this order. */
export const CANDIDATE_DROP_REASONS = [
  'not_a_link',
  'duplicate',
  'denied_host',
  'not_a_product_page',
  'per_host_cap',
  'host_cap',
] as const;
export type CandidateDropReason = (typeof CANDIDATE_DROP_REASONS)[number];

export interface Candidate {
  /** Index of the hit in the input. */
  readonly hit: number;
  /** The clean URL, as watch intake normalises a link (normaliseWatchInput). */
  readonly url: string;
  readonly signal: ProductSignal;
}

export interface CandidateStore {
  /** Lower case, without "www." or a port. */
  readonly host: string;
  /** The market it was ranked under: the directory's country, else the one its host names. */
  readonly country: string | null;
  /** In hit order. */
  readonly links: readonly Candidate[];
}

export interface CandidateDrop {
  readonly hit: number;
  readonly reason: CandidateDropReason;
}

export interface CandidatePick {
  /** In reading order. */
  readonly stores: readonly CandidateStore[];
  /** In hit order. Every hit is in exactly one store's links or here. */
  readonly dropped: readonly CandidateDrop[];
}

/**
 * True when the link's host is one label ("localhost", "go"), which names no site on the web. An
 * engine that passes on a redirect path with no host gives such a link: `http:///go/v1/x` is parsed
 * as host `go`. The filter's own rule: a link a person pastes (normaliseWatchInput) may have one.
 */
function oneLabelHost(url: URL): boolean {
  return url.hostname.split('.').filter((label) => label !== '').length < 2;
}

function limit(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer, not ${String(value)}`);
  }
  return value;
}

interface Group {
  readonly host: string;
  readonly country: string | null;
  /** 0 the user's market, 1 a host that names no country, 2 another country. */
  readonly rank: 0 | 1 | 2;
  readonly searchable: boolean;
  /** The first hit's index: unique per group, so the order below is total. */
  readonly first: number;
  readonly links: Candidate[];
}

/**
 * The stores to read and the hits dropped. Stores are ordered: the user's country first (a
 * storefront for the euro area counts for a shopper who pays in euros), then stores whose host
 * names no country, then the rest; within each, stores the directory cannot already search before
 * those it can; then by the position of their first hit. A store's links beyond `linksPerHost`, and
 * stores past `hosts`, are dropped after that ordering, so a store in the user's country found
 * late still makes the cut.
 */
export function pickCandidates(input: CandidateInput): CandidatePick {
  const maxHosts = limit(input.limits?.hosts, CANDIDATE_HOSTS, 'limits.hosts');
  const perHost = limit(
    input.limits?.linksPerHost,
    CANDIDATE_LINKS_PER_HOST,
    'limits.linksPerHost',
  );
  const userCountry = countryCode(input.market.country);
  const known = new Map<string, KnownStore>();
  for (const k of input.known ?? []) {
    const host = normaliseHost(k?.host);
    if (host !== null && !known.has(host)) known.set(host, k);
  }

  const rankOf = (country: string | null): 0 | 1 | 2 => {
    if (userCountry === null) return 0;
    if (country === null) return 1;
    if (country === userCountry) return 0;
    if (country === 'EU' && currencyForCountry('EU') === input.market.currency) return 0;
    return 2;
  };

  const drops = new Map<number, CandidateDropReason>();
  const seen = new Set<string>();
  const groups = new Map<string, Group>();
  // A plain loop, not forEach: a hole in the array is still a hit to account for.
  for (let i = 0; i < input.hits.length; i++) {
    const h: SearchHit | undefined = input.hits[i];
    const normalised = typeof h?.url === 'string' ? normaliseWatchInput(h.url) : null;
    const url = normalised?.ok && normalised.kind === 'product' ? normalised.value : null;
    const parsed = url === null ? null : URL.parse(url);
    const host = normaliseHost(parsed?.hostname);
    if (url === null || parsed === null || host === null || oneLabelHost(parsed)) {
      drops.set(i, 'not_a_link');
      continue;
    }
    if (seen.has(url)) {
      drops.set(i, 'duplicate');
      continue;
    }
    seen.add(url);
    if (deniedHost(host)) {
      drops.set(i, 'denied_host');
      continue;
    }
    const signal = productSignal(url, input.query);
    if (signal === null) {
      drops.set(i, 'not_a_product_page');
      continue;
    }
    let group = groups.get(host);
    if (group === undefined) {
      const entry = known.get(host);
      const country = countryCode(entry?.country) ?? hostMarket(host);
      group = {
        host,
        country,
        rank: rankOf(country),
        searchable: entry?.searchable === true,
        first: i,
        links: [],
      };
      groups.set(host, group);
    }
    if (group.links.length >= perHost) {
      drops.set(i, 'per_host_cap');
      continue;
    }
    group.links.push({ hit: i, url, signal });
  }

  const ordered = [...groups.values()].sort(
    (a, b) => a.rank - b.rank || Number(a.searchable) - Number(b.searchable) || a.first - b.first,
  );
  const stores: CandidateStore[] = [];
  for (const g of ordered) {
    if (g.links.length === 0) continue;
    if (stores.length >= maxHosts) {
      for (const l of g.links) drops.set(l.hit, 'host_cap');
      continue;
    }
    stores.push({ host: g.host, country: g.country, links: g.links });
  }
  const dropped = [...drops.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([hit, reason]) => ({ hit, reason }));
  return { stores, dropped };
}
