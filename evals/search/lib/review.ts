// The hand-review file of a search run and its rescoring: the three gates code cannot grade (price
// correctness, identity precision of the rows shown as exact, best-offer recall). The file follows
// evals/review's shape with the changes its README asks of the runner ("Aligning with ... the Phase
// 2 eval runner"): a label per listing, stores by host, and an unlabelled row is unreviewed, where
// version 1 counts it as accepted. Hence format version 2; version 1's parser refuses it.
import { createHash } from 'node:crypto';
import { moneyToDecimal } from '@agentic-dasher/core';
import {
  Availability,
  Condition,
  DecidedBy,
  MatchRelation,
  type MinorUnitCurrency,
  ResultGroup,
  Timestamp,
} from '@agentic-dasher/shared';
import { z } from 'zod';
import { GoldId, LabellerId, ProductIdentity, SPLIT_SIDES } from '../../gold/lib/formats.ts';
import { ReviewPrice, StoreKey } from '../../review/lib/format.ts';
import { byQuery, completed, type Figure } from './graders.ts';
import { headlineOf, type SearchRecord, type ShownRow, shownRows, urlOf } from './record.ts';
import { SearchMarket, type SearchQuery } from './set.ts';

/** S§5.16: "50 listings per run, stratified by decision tier". */
export const REVIEW_LISTINGS = 50;

export const REVIEW_RULE = [
  'Open the page and judge the listing against the query and the identity beside it.',
  'relation: exact when it is that product; a must-have named in leftOpen (the colour) may have any value,',
  'every other must-have must agree whether or not the query says it (S§5.4: a combo, an edition or a',
  'heatsink the asked name does not mention is a variant). Condition is not part of the relation.',
  'priceCorrect: yes when the price shown is the page item price for the variant shown, in the currency',
  'the store bills in; unclear when the page has changed, is gone or cannot be read.',
  'bestOffer: the lowest item price of the product, new and in stock, in the market currency, that you',
  'can find by any means, this run included; found: false when nobody sells it there.',
  'headline: right when the headline is the product (as relation: exact) at its page price.',
].join(' ');

export const PRICE_VERDICTS = ['yes', 'no', 'unclear'] as const;

export const SearchReviewListing = z.strictObject({
  id: GoldId,
  /** Its stratum: who decided the row, and whether it was shown as exact. */
  stratum: z.string().min(1),
  store: StoreKey,
  url: z.string().min(1),
  title: z.string(),
  price: ReviewPrice,
  observedAt: Timestamp,
  readMethod: z.string().min(1),
  shown: z.strictObject({
    group: ResultGroup.nullable(),
    apart: z.string().nullable(),
    relation: MatchRelation,
    decidedBy: DecidedBy.nullable(),
    condition: Condition,
    availability: Availability.nullable(),
  }),
  /** Written by the reviewer; null is unreviewed. */
  label: z.strictObject({
    relation: MatchRelation.nullable(),
    priceCorrect: z.enum(PRICE_VERDICTS).nullable(),
    note: z.string().nullable(),
  }),
});

export const SearchReviewProduct = z.strictObject({
  /** The query id: one product in one market. */
  id: GoldId,
  category: GoldId,
  query: z.string().min(1),
  market: SearchMarket,
  identity: ProductIdentity,
  leftOpen: z.array(z.string()),
  /** The headline of the pair's first completed trial; null when it had none. */
  headline: z
    .strictObject({ store: StoreKey, url: z.string().min(1), price: ReviewPrice })
    .nullable(),
  listings: z.array(SearchReviewListing),
  /** Written by the reviewer; null is unreviewed. */
  label: z.strictObject({
    headlineRight: z.enum(PRICE_VERDICTS).nullable(),
    bestOffer: z
      .discriminatedUnion('found', [
        z.strictObject({ found: z.literal(true), url: z.string().min(1), price: ReviewPrice }),
        z.strictObject({ found: z.literal(false) }),
      ])
      .nullable(),
    note: z.string().nullable(),
  }),
});

export const SearchReviewFile = z
  .strictObject({
    formatVersion: z.literal(2),
    kind: z.literal('search_review'),
    id: GoldId,
    run: z.strictObject({
      startedAt: Timestamp,
      finishedAt: Timestamp,
      split: z.enum(SPLIT_SIDES),
      productList: z.string().min(1),
    }),
    review: z.strictObject({
      reviewerId: LabellerId.nullable(),
      reviewedAt: Timestamp.nullable(),
      rule: z.string().min(1),
      unlistedStores: z.literal('unreviewed'),
    }),
    /** How many rows each stratum had: the weights of the sample. Written by the tool. */
    population: z.record(z.string(), z.int().positive()),
    products: z.array(SearchReviewProduct),
  })
  .superRefine((f, ctx) => {
    if (hasLabels(f) && (f.review.reviewerId === null || f.review.reviewedAt === null)) {
      const message = 'a labelled file says who reviewed it (an opaque handle) and when';
      ctx.addIssue({ code: 'custom', path: ['review'], message });
    }
    f.products.forEach((p, i) => {
      const best = p.label.bestOffer;
      if (best?.found === true && best.price.currency !== p.market.currency) {
        const path = ['products', i, 'label', 'bestOffer', 'price'];
        ctx.addIssue({ code: 'custom', path, message: 'a best offer is in the market currency' });
      }
    });
  });
export type SearchReviewFile = z.infer<typeof SearchReviewFile>;

/** Whether a reviewer has written anything into the file: it is then never overwritten. */
export function hasLabels(file: Pick<SearchReviewFile, 'products'>): boolean {
  const written = (label: Readonly<Record<string, unknown>>) =>
    Object.values(label).some((v) => v !== null);
  return file.products.some(
    (p) => written(p.label) || p.listings.some((listing) => written(listing.label)),
  );
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const store = (host: string) => host.toLowerCase().replace(/^www\./, '');
const reviewPrice = (price: { amountMinor: number; currency: MinorUnitCurrency }) => {
  const decimal = moneyToDecimal(price);
  if (!decimal.ok) throw new Error(`a shown price with no decimal: ${decimal.refusal.code}`);
  return { decimal: decimal.value, ...price, refusal: null };
};
const isExact = (row: Pick<ShownRow, 'group'>) => row.group === 'exact';

interface Offer {
  readonly queryId: string;
  readonly key: string;
  readonly stratum: string;
  readonly record: SearchRecord;
  readonly row: ShownRow;
  readonly url: string;
}

/**
 * The offers of a run: every row shown with a price, once per (product, market, page, price), from
 * the earliest trial that showed it.
 */
function offersOf(records: readonly SearchRecord[]): Offer[] {
  const out = new Map<string, Offer>();
  for (const trials of byQuery(records.filter(completed)).values()) {
    for (const record of trials) {
      for (const row of shownRows(record)) {
        const url = urlOf(record, row.listingId);
        if (row.price === null || url === null) continue;
        const key = `${record.queryId} ${url} ${row.price.amountMinor} ${row.price.currency}`;
        if (out.has(key)) continue;
        const stratum = `${row.decidedBy ?? 'none'}/${isExact(row) ? 'exact' : 'other'}`;
        out.set(key, { queryId: record.queryId, key, stratum, record, row, url });
      }
    }
  }
  return [...out.values()];
}

/**
 * At most `limit` offers: one from each stratum in turn until the limit or the end, each stratum in
 * the order of a hash of the run id and the offer, so the choice is fixed and not hand-made.
 */
function sample(offers: readonly Offer[], runId: string, limit: number): Offer[] {
  const strata = new Map<string, Offer[]>();
  const ordered = offers
    .map((offer) => ({ offer, rank: sha(`${runId}\n${offer.key}`) }))
    .sort((a, b) => (a.rank < b.rank ? -1 : 1));
  for (const { offer } of ordered) {
    strata.set(offer.stratum, [...(strata.get(offer.stratum) ?? []), offer]);
  }
  const queues = [...strata.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, q]) => q);
  const out: Offer[] = [];
  for (let round = 0; out.length < Math.min(limit, offers.length); round++) {
    for (const queue of queues) {
      const next = queue[round];
      if (next !== undefined && out.length < limit) out.push(next);
    }
  }
  return out;
}

/** The unlabelled review file of a run; null when it has no completed search. */
export function buildReview(
  records: readonly SearchRecord[],
  queries: readonly SearchQuery[],
  limit = REVIEW_LISTINGS,
): SearchReviewFile | null {
  const done = records.filter(completed);
  const head = done[0];
  if (head === undefined) return null;
  const offers = offersOf(done);
  const chosen = sample(offers, head.runId, limit);
  const population: Record<string, number> = {};
  for (const o of offers) population[o.stratum] = (population[o.stratum] ?? 0) + 1;
  // Pairs in hash order: a reviewer who stops early has still labelled a sample nobody chose.
  const pairs = [...byQuery(done).entries()].sort(([a], [b]) =>
    sha(`${head.runId}\n${a}`) < sha(`${head.runId}\n${b}`) ? -1 : 1,
  );
  const times = (f: (r: SearchRecord) => string) => done.map(f).sort();
  return SearchReviewFile.parse({
    formatVersion: 2,
    kind: 'search_review',
    id: head.runId,
    run: {
      startedAt: times((r) => r.startedAt)[0],
      finishedAt: times((r) => r.endedAt).at(-1),
      split: head.split,
      productList: 'evals/gold/sets/search-v1/queries.json',
    },
    review: {
      reviewerId: null,
      reviewedAt: null,
      rule: REVIEW_RULE,
      unlistedStores: 'unreviewed',
    },
    population,
    products: pairs.map(([queryId, trials]) => {
      const query = queries.find((q) => q.id === queryId);
      if (query === undefined) throw new Error(`no query ${queryId} in the set`);
      const first = trials[0] as SearchRecord;
      const h = headlineOf(first);
      const row = shownRows(first).find((r) => r.listingId === h?.listingId);
      const url = h === null ? null : urlOf(first, h.listingId);
      return {
        id: queryId,
        category: query.category,
        query: query.query,
        market: query.market,
        identity: query.identity,
        leftOpen: query.leftOpen,
        headline:
          h === null || row === undefined || url === null
            ? null
            : { store: store(row.host), url, price: reviewPrice(h.price) },
        listings: chosen
          .filter((o) => o.queryId === queryId)
          .map((o) => {
            const listing = o.record.listings.find((l) => l.listingId === o.row.listingId);
            const { group, apart, relation, decidedBy, condition, availability } = o.row;
            return {
              id: `l${sha(o.key).slice(0, 12)}`,
              stratum: o.stratum,
              store: store(o.row.host),
              url: o.url,
              title: listing?.title ?? '',
              price: reviewPrice(o.row.price as NonNullable<ShownRow['price']>),
              observedAt: o.row.observedAt,
              readMethod: listing?.readMethod,
              shown: { group, apart, relation, decidedBy, condition, availability },
              label: { relation: null, priceCorrect: null, note: null },
            };
          }),
        label: { headlineRight: null, bestOffer: null, note: null },
      };
    }),
  });
}

/**
 * A share estimated from the stratified sample: each stratum's own share weighted by how many rows
 * the run showed in it. Null when a stratum with rows has no label, since its share is not known.
 */
function weighted(
  rows: readonly { readonly stratum: string; readonly hit: boolean }[],
  population: Readonly<Record<string, number>>,
  strata: readonly string[],
): number | null {
  let hits = 0;
  let total = 0;
  for (const stratum of strata) {
    const own = rows.filter((r) => r.stratum === stratum);
    if (own.length === 0) return null;
    const size = population[stratum] ?? 0;
    hits += (size * own.filter((r) => r.hit).length) / own.length;
    total += size;
  }
  return total === 0 ? null : hits / total;
}

/** The three labelled gates. Without labels each has n = 0 and no value: not measured. */
export function rescoreReview(file: SearchReviewFile): Figure[] {
  const listings = file.products.flatMap((p) => p.listings);
  const priced = listings.flatMap((l) =>
    l.label.priceCorrect === 'yes' || l.label.priceCorrect === 'no'
      ? [{ stratum: l.stratum, hit: l.label.priceCorrect === 'yes' }]
      : [],
  );
  const exact = listings.flatMap((l) =>
    isExact(l.shown) && l.label.relation !== null && l.label.relation !== 'unknown'
      ? [{ stratum: l.stratum, hit: l.label.relation === 'exact' }]
      : [],
  );
  const all = Object.keys(file.population);
  const shares = (
    name: string,
    of: string,
    target: string,
    rows: typeof priced,
    strata: readonly string[],
    apart: string,
  ): Figure[] => {
    const hits = rows.filter((r) => r.hit).length;
    const estimate = rows.length === 0 ? null : weighted(rows, file.population, strata);
    const value = estimate ?? (rows.length === 0 ? null : hits / rows.length);
    const how =
      estimate === null
        ? 'a stratum has no label, so this is the plain share of the labelled rows, not an estimate for the run'
        : "each stratum's share weighted by its rows in the run";
    const note = rows.length === 0 ? apart : `${hits}/${rows.length} labelled; ${how}; ${apart}`;
    return [{ name, unit: 'share', n: rows.length, of, value, target, note }];
  };

  // Best-offer recall: pairs whose best offer is known, and whose headline was judged.
  const judged = file.products.flatMap((p) => {
    const best = p.label.bestOffer;
    if (best?.found !== true || best.price.amountMinor === null) return [];
    if (p.headline === null) return [0];
    const right = p.label.headlineRight;
    if (right === null || right === 'unclear') return [];
    const found = right === 'yes' && p.headline.price.currency === best.price.currency;
    return [found && (p.headline.price.amountMinor ?? Infinity) <= best.price.amountMinor ? 1 : 0];
  });
  const none = file.products.filter((p) => p.label.bestOffer?.found === false).length;
  const unclear = listings.filter((l) => l.label.priceCorrect === 'unclear').length;
  const unsure = listings.filter((l) => isExact(l.shown) && l.label.relation === 'unknown').length;
  return [
    ...shares(
      'price_correctness',
      'labelled offers shown with a price',
      '>= 0.98',
      priced,
      all,
      `${unclear} unclear left out`,
    ),
    ...shares(
      'identity_precision',
      'labelled listings shown as exact',
      '>= 0.90',
      exact,
      all.filter((s) => s.endsWith('/exact')),
      `${unsure} labelled unknown left out`,
    ),
    {
      name: 'best_offer_recall',
      unit: 'share',
      n: judged.length,
      of: '(product, market) pairs with a reviewed best offer and headline',
      value: judged.length === 0 ? null : judged.reduce<number>((a, b) => a + b, 0) / judged.length,
      target: '>= 0.70',
      note: `${none} pairs nobody sells left out`,
    },
  ];
}
