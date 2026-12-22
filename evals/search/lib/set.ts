// The gold search set (S§5.16: "the same products across three countries, run live on demand"):
// matcher-v1's products and split, in three markets, each with a query text a written rule derives
// from the product's identity. evals/gold/sets/search-v1/README.md defines the set and its gates.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MinorUnitCurrency } from '@agentic-dasher/shared';
import { z } from 'zod';
import {
  CountryCode,
  GoldId,
  GoldProduct,
  normaliseToken,
  ProductIdentity,
  SPLIT_SIDES,
  SplitManifest,
} from '../../gold/lib/formats.ts';

export const SEARCH_SET_VERSION = 'search-v1';

export const SearchMarket = z.strictObject({
  country: CountryCode,
  currency: MinorUnitCurrency,
  language: z.string().regex(/^[a-z]{2}$/),
});
export type SearchMarket = z.infer<typeof SearchMarket>;

/** Plan P0 workstream 4 ("CA, US, and one EU country, e.g. DE"); matcher-v1 settled on DE. */
export const MARKETS: readonly SearchMarket[] = [
  { country: 'CA', currency: 'CAD', language: 'en' },
  { country: 'US', currency: 'USD', language: 'en' },
  { country: 'DE', currency: 'EUR', language: 'de' },
];

export const SearchQuery = z.strictObject({
  /** `<product id>.<country in lower case>`. */
  id: GoldId,
  /** The matcher-v1 product; for twins (below) the first of them. */
  productId: GoldId,
  /** Whose identity is below: the product itself, or its twin captured in this market. */
  identityFrom: GoldId,
  category: GoldId,
  split: z.enum(SPLIT_SIDES),
  market: SearchMarket,
  /** Whether matcher-v1 captured the product in this market: it is known to be sold there. */
  home: z.boolean(),
  /** What is typed into the search box. */
  query: z.string().min(1).max(200),
  /** The product's identity, verbatim from matcher-v1: what a reviewer judges a listing against. */
  identity: ProductIdentity,
  /** Must-haves the query leaves open: a listing with any value of them can still be the product. */
  leftOpen: z.array(z.string()),
});
export type SearchQuery = z.infer<typeof SearchQuery>;

export const SearchSet = z.strictObject({
  formatVersion: z.literal(1),
  id: z.literal(SEARCH_SET_VERSION),
  products: z.string().min(1),
  queries: z.array(SearchQuery),
});
export type SearchSet = z.infer<typeof SearchSet>;

/** Attributes a buyer picks on the page and S§5.4 treats as cosmetic (grouped, never asked). */
const LEFT_OPEN: ReadonlySet<string> = new Set(['colour']);
/** A measure: a figure and its unit ("2 TB", "24,000 mAh", "1.75 mm", "12K"). */
const MEASURE = /^\d[\d.,]*\s?\p{L}+/u;

const tidy = (text: string) =>
  text.replace(/[()]/g, ' ').replace(/\s+/g, ' ').replace(/\s+,/g, ',').trim();

/**
 * The query rule, the same for every product and market:
 * 1. the brand, unless the model already begins with it, then the model, brackets taken off;
 * 2. then each must-have whose value is a measure, as far as an opening bracket, in the identity's
 *    order, unless the text already holds it (compared on letters and digits only).
 * Nothing else is typed: no colour, no MPN or GTIN, and no kit, edition or configuration.
 */
export function queryText(identity: z.infer<typeof ProductIdentity>): string {
  const model = identity.model ?? '';
  const named = normaliseToken(model).startsWith(normaliseToken(identity.brand));
  let text = tidy(named ? model : `${identity.brand} ${model}`);
  for (const [attribute, value] of Object.entries(identity.mustHave)) {
    if (LEFT_OPEN.has(attribute) || !MEASURE.test(value)) continue;
    const measure = tidy(value.split('(')[0] ?? '');
    if (!normaliseToken(text).includes(normaliseToken(measure))) text = `${text} ${measure}`;
  }
  return text;
}

/**
 * Every (product, market) query of the products still in the split, product order kept. Products
 * with one query text (matcher-v1 lists three items twice, once per country) are twins: they would
 * be the same search, so they are one product here, under the first's id, and each market takes the
 * identity captured in it when there is one. Throws when twins are on different sides of the split.
 */
export function buildSearchSet(
  products: readonly GoldProduct[],
  split: SplitManifest,
  source: string,
): SearchSet {
  const sides = new Map(
    split.assignments.filter((a) => a.retired === undefined).map((a) => [a.productId, a.side]),
  );
  const groups = new Map<string, GoldProduct[]>();
  for (const p of products) {
    if (!sides.has(p.id)) continue;
    const key = normaliseToken(queryText(p.identity));
    groups.set(key, [...(groups.get(key) ?? []), p]);
  }
  const queries = [...groups.values()].flatMap((twins) => {
    const first = twins[0] as GoldProduct;
    const side = sides.get(first.id);
    if (side === undefined || twins.some((t) => sides.get(t.id) !== side)) {
      throw new Error(`twins on both sides of the split: ${twins.map((t) => t.id).join(', ')}`);
    }
    return MARKETS.map((market): SearchQuery => {
      const local = twins.find((t) => t.country === market.country);
      const { id, identity } = local ?? first;
      return {
        id: `${first.id}.${market.country.toLowerCase()}`,
        productId: first.id,
        identityFrom: id,
        category: first.category,
        split: side,
        market,
        home: local !== undefined,
        query: queryText(first.identity),
        identity,
        leftOpen: Object.keys(identity.mustHave).filter((a) => LEFT_OPEN.has(a)),
      };
    });
  });
  return SearchSet.parse({ formatVersion: 1, id: SEARCH_SET_VERSION, products: source, queries });
}

const SETS = join(import.meta.dirname, '../../gold/sets');
export const SEARCH_SET_FILE = join(SETS, SEARCH_SET_VERSION, 'queries.json');

const json = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8'));

/** The set as matcher-v1's products and split give it now: what queries.json must equal. */
export function derivedSearchSet(): SearchSet {
  const dir = join(SETS, 'matcher-v1');
  return buildSearchSet(
    z.array(GoldProduct).parse(json(join(dir, 'products.json'))),
    SplitManifest.parse(json(join(dir, 'split.json'))),
    'evals/gold/sets/matcher-v1',
  );
}

export const loadSearchSet = (): SearchSet => SearchSet.parse(json(SEARCH_SET_FILE));
