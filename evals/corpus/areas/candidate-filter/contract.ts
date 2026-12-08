// Contract of the web-discovery candidate filter (S§5.3 "URL candidate filter": product-shaped
// paths, deny list, ≤2 links per host, ≤25 hosts, the user's country first, a snippet's price never
// used; S§5.6 fast mode step 3; port map S§7 row "Web discovery candidate filter, listing key":
// web_discovery.pick_candidates, product_signal, DENY_HOSTS). Pure: search hits and the user's
// market in, the stores to read and the reason every other hit was dropped out (S§2.8: the
// coverage record accounts for each hit).
import type { MinorUnitCurrency } from '@agentic-dasher/shared';

/** How a case's expected value was established. */
export type How =
  | 'test assertion'
  | 'reading the function'
  | 'running the function offline'
  | 'spec';

export interface Provenance {
  readonly file: string;
  readonly at: string;
  readonly how: How;
  readonly note?: string;
}

export interface CaseMeta {
  readonly id: string;
  readonly what: string;
  readonly from: readonly [Provenance, ...Provenance[]];
  /** Where the expectation departs from what the predecessor did, and why. */
  readonly divergence?: string;
  /** Neither the spec nor the predecessor settles it; the case records the choice made. */
  readonly specSilent?: true;
}

/**
 * Why a URL looks like one product's page: `path` a product segment before the last one
 * (/products/, /p/, /dp/, /pdp/, /item/ …); `sku` a run of five or more digits in the path, unless
 * the path names something the query does not; `slug` a last segment of three or more words that
 * names the product asked for (a model code of the query, or two of its words). Null for anything
 * else: a home, category, search, brand, review, article or file.
 */
export type ProductSignal = 'path' | 'sku' | 'slug';
export type ProductSignalOf = (url: string, query: string) => ProductSignal | null;

/** A host that never sells the product (social, video, Q&A, wikis, reviews, price trackers …). */
export type DeniedHost = (host: string) => boolean;

/** One web-search hit as the search provider returned it. */
export interface SearchHit {
  readonly url: string;
  /** The engine's title and snippet: never read for a price, never carried to the output. */
  readonly title: string;
  readonly snippet: string;
  /** The engine that returned it (duckduckgo, brave …). */
  readonly engine: string;
}

/** The user's configured market (S§2.3). */
export interface UserMarket {
  /** ISO 3166-1 alpha-2. */
  readonly country: string;
  readonly currency: MinorUnitCurrency;
}

/** What the store directory knows of a host, when it knows it. */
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
  /** What was searched for: a product's name decides whether a descriptive slug names it. */
  readonly query: string;
  readonly market: UserMarket;
  /** Hosts the store directory knows. A link to a store's regional storefront is the caller's
   * rewrite (regionalListingUrl), made before the hits come here. */
  readonly known?: readonly KnownStore[];
  /** Defaults: 25 hosts and 2 links per host (S§5.3). */
  readonly limits?: { readonly hosts?: number; readonly linksPerHost?: number };
}

/** Why a hit is not a candidate, checked in this order. */
export const DROP_REASONS = [
  'not_a_link', // not an http(s) link the watch-intake normalisation accepts
  'duplicate', // the same clean URL as an earlier hit
  'denied_host', // its host never sells (deniedHost)
  'not_a_product_page', // productSignal found none
  'per_host_cap', // its host already has its links
  'host_cap', // its store ranked past the host limit
] as const;
export type DropReason = (typeof DROP_REASONS)[number];

export interface Candidate {
  /** Index of the hit in the input. */
  readonly hit: number;
  /** The clean URL (watch-intake normalisation: tracking parameters and fragment gone). */
  readonly url: string;
  readonly signal: ProductSignal;
}

export interface CandidateStore {
  /** Lower case, without "www." or a port. */
  readonly host: string;
  /** The market it was ranked under: the directory's country, else the one its host names. */
  readonly country: string | null;
  /** At most `linksPerHost`, in hit order; the second is the fallback read. */
  readonly links: readonly Candidate[];
}

export interface CandidateDrop {
  readonly hit: number;
  readonly reason: DropReason;
}

/**
 * Stores in reading order: first those in the user's country (a storefront for the euro area counts
 * for a shopper who pays in euros), then those whose host names no country, then the rest; within
 * each, stores the directory cannot already search before those it can; then by the first hit's
 * position. At most `hosts` stores. Every hit is either one store's link or one drop, in hit order.
 */
export interface CandidatePick {
  readonly stores: readonly CandidateStore[];
  readonly dropped: readonly CandidateDrop[];
}
export type PickCandidates = (input: CandidateInput) => CandidatePick;

export type CandidateFilterCase =
  | (CaseMeta & {
      readonly subject: 'productSignal';
      readonly input: { readonly url: string; readonly query: string };
      readonly expected: ProductSignal | null;
    })
  | (CaseMeta & {
      readonly subject: 'deniedHost';
      readonly input: { readonly host: string };
      readonly expected: boolean;
    })
  | (CaseMeta & {
      readonly subject: 'pickCandidates';
      readonly input: CandidateInput;
      readonly expected: CandidatePick;
    });
