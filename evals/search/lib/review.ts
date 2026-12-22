// The hand-review file of a search run and its rescoring: the three gates code cannot grade (price
// correctness, identity precision of the rows shown as exact, best-offer recall). The file follows
// evals/review's shape with the changes its README asks of the runner ("Aligning with ... the Phase
// 2 eval runner"): a label per listing, stores by host, and an unlabelled row is unreviewed, where
// version 1 counts it as accepted. Hence format version 2; version 1's parser refuses it.
//
// A label belongs to an offer (one page at one price) and is asked once. A figure is counted over
// occurrences: an offer as one search showed it. So an offer the engine called exact in one trial
// only counts in that trial, whatever the others said. Nothing is taken from the file but its
// labels: the rest is made again from the run's records, and a file made from an earlier state of
// the run (`fingerprint`) is refused.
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
import { assertDistinct, byQuery, completed, type Figure } from './graders.ts';
import {
  type Entries,
  headlineOf,
  type SearchRecord,
  type ShownRow,
  shownRows,
  urlOf,
} from './record.ts';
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
  'An unclear price and a relation of unknown count as not correct, so review soon after the run.',
  'bestOffer: the lowest item price of the product, new and in stock, in the market currency, that you',
  'can find by any means, this run included; found: false when nobody sells it there.',
  'headlineRight: yes when the headline is the product (as relation: exact) at its page price;',
  'an unclear headline is left out of the figure and counted beside it.',
  'A gate is computed only when every label it needs is filled in.',
].join(' ');

export const PRICE_VERDICTS = ['yes', 'no', 'unclear'] as const;

export const SearchReviewListing = z.strictObject({
  id: GoldId,
  /** Every stratum it was ever shown in: who decided the row, and whether it was shown as exact. */
  strata: z.array(z.string().min(1)).min(1),
  store: StoreKey,
  url: z.string().min(1),
  title: z.string(),
  price: ReviewPrice,
  observedAt: Timestamp.nullable(),
  readMethod: z.string().min(1),
  /** As the earliest trial that has it showed it. */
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
  /** 0: the pair is a miss in best-offer recall, whatever its headline label. */
  completedSearches: z.int().nonnegative(),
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
    /** Of the sample the file was made from: the run id, its searches, the offers and the pairs. */
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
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
      if (best?.found === true && best.price.amountMinor === null) {
        const path = ['products', i, 'label', 'bestOffer', 'price'];
        ctx.addIssue({ code: 'custom', path, message: 'a best offer needs an amount' });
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
const pageOf = (record: SearchRecord, row: Pick<ShownRow, 'listingId' | 'host'>) =>
  urlOf(record, row.listingId) ?? `no page recorded at ${row.host}`;

/** An offer as one search showed it. */
interface Occurrence {
  readonly trial: number;
  readonly exact: boolean;
  readonly group: string | null;
  readonly decidedBy: string | null;
}
interface Offer {
  readonly id: string;
  readonly queryId: string;
  readonly key: string;
  readonly url: string;
  /** The earliest trial that showed it, and its row there. */
  readonly record: SearchRecord;
  readonly row: ShownRow & { readonly price: NonNullable<ShownRow['price']> };
  readonly occurrences: Occurrence[];
}
interface Pair {
  readonly query: SearchQuery;
  readonly completedSearches: number;
  readonly headline: z.infer<typeof SearchReviewProduct>['headline'];
}
/** What a run gives a reviewer to label, and what the labels are counted over. */
export interface Sample {
  readonly runId: string;
  readonly fingerprint: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly offers: readonly Offer[];
  readonly chosen: readonly Offer[];
  readonly pairs: readonly Pair[];
}

const stratumOf = (o: Occurrence) => `${o.decidedBy ?? 'none'}/${o.exact ? 'exact' : 'other'}`;
const strataOf = (offer: Offer) => [...new Set(offer.occurrences.map(stratumOf))].sort();
/** Offers with the same strata are alike to the sampler, so they stand for one another. */
const classOf = (offer: Offer) => strataOf(offer).join('+');
const changed = (offer: Offer) =>
  new Set(offer.occurrences.map((o) => `${o.group} ${o.decidedBy}`)).size > 1;

/** Every row a completed search showed with a price, by offer: the page and the price. */
function offersOf(records: readonly SearchRecord[]): Offer[] {
  const out = new Map<string, Offer>();
  for (const trials of byQuery(records.filter(completed)).values()) {
    for (const record of trials) {
      for (const row of shownRows(record)) {
        const { price, group, decidedBy } = row;
        if (price === null) continue;
        const url = pageOf(record, row);
        const key = `${record.queryId} ${url} ${price.amountMinor} ${price.currency}`;
        const offer = out.get(key) ?? {
          id: `l${sha(key).slice(0, 12)}`,
          queryId: record.queryId,
          key,
          url,
          record,
          row: { ...row, price },
          occurrences: [],
        };
        out.set(key, offer);
        offer.occurrences.push({ trial: record.trial, exact: group === 'exact', group, decidedBy });
      }
    }
  }
  return [...out.values()];
}

/**
 * At most `limit` offers, in the order of a hash of the run id and the offer, so the choice is
 * fixed and not hand-made: first one of each class, so that every class has a share to stand for
 * it, then one from each stratum in turn. An offer can be drawn from any stratum it was shown in.
 */
function draw(offers: readonly Offer[], runId: string, limit: number): Offer[] {
  const ordered = offers
    .map((offer) => ({ offer, rank: sha(`${runId}\n${offer.key}`) }))
    .sort((a, b) => (a.rank < b.rank ? -1 : 1))
    .map(({ offer }) => offer);
  const queues = (names: (offer: Offer) => string[]) => {
    const by = new Map<string, Offer[]>();
    for (const o of ordered) for (const n of names(o)) by.set(n, [...(by.get(n) ?? []), o]);
    return [...by.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, queue]) => queue);
  };
  const out = new Set<Offer>();
  for (const [first] of queues((o) => [classOf(o)])) {
    if (first !== undefined && out.size < limit) out.add(first);
  }
  const strata = queues(strataOf);
  while (out.size < Math.min(limit, offers.length)) {
    for (const queue of strata) {
      const next = queue.find((o) => !out.has(o));
      if (next !== undefined && out.size < limit) out.add(next);
    }
  }
  return [...out];
}

/** The sample of a run as it stands; null when nothing was recorded. */
export function sampleOf(
  entries: Entries,
  queries: readonly SearchQuery[],
  limit = REVIEW_LISTINGS,
): Sample | null {
  assertDistinct(entries);
  const { searches, unrecordable } = entries;
  const runId = (searches[0] ?? unrecordable[0])?.runId;
  if (runId === undefined) return null;
  const offers = offersOf(searches);
  const chosen = draw(offers, runId, limit);
  const rank = (id: string) => sha(`${runId}\n${id}`);
  const ids = [...new Set([...searches, ...unrecordable].map((r) => r.queryId))];
  const done = byQuery(searches.filter(completed));
  // Pairs in hash order: the order a reviewer works in is nobody's choice.
  const pairs = ids
    .sort((a, b) => (rank(a) < rank(b) ? -1 : 1))
    .map((id): Pair => {
      const query = queries.find((q) => q.id === id);
      if (query === undefined) throw new Error(`no query ${id} in the set`);
      const trials = done.get(id) ?? [];
      const first = trials[0];
      const h = first === undefined ? null : headlineOf(first);
      const row = first && shownRows(first).find((r) => r.listingId === h?.listingId);
      if (first === undefined || h === null || row === undefined) {
        return { query, completedSearches: trials.length, headline: null };
      }
      const headline = {
        store: store(row.host),
        url: pageOf(first, row),
        price: reviewPrice(h.price),
      };
      return { query, completedSearches: trials.length, headline };
    });
  const keys = [...searches, ...unrecordable].map((r) => r.key).sort();
  const drawn = chosen.map((o) => [o.key, o.occurrences]);
  const heads = pairs.map((p) => [p.query.id, p.completedSearches, p.headline]);
  const starts = [...searches.map((r) => r.startedAt), ...unrecordable.map((u) => u.at)].sort();
  const ends = [...searches.map((r) => r.endedAt), ...unrecordable.map((u) => u.at)].sort();
  return {
    runId,
    fingerprint: sha(JSON.stringify([runId, keys, drawn, heads])),
    startedAt: starts[0] as string,
    finishedAt: ends.at(-1) as string,
    offers,
    chosen,
    pairs,
  };
}

/** The unlabelled review file of a sample. */
export function buildReview(sample: Sample): SearchReviewFile {
  return SearchReviewFile.parse({
    formatVersion: 2,
    kind: 'search_review',
    id: sample.runId,
    fingerprint: sample.fingerprint,
    run: {
      startedAt: sample.startedAt,
      finishedAt: sample.finishedAt,
      split: sample.pairs[0]?.query.split,
      productList: 'evals/gold/sets/search-v1/queries.json',
    },
    review: {
      reviewerId: null,
      reviewedAt: null,
      rule: REVIEW_RULE,
      unlistedStores: 'unreviewed',
    },
    products: sample.pairs.map(({ query, completedSearches, headline }) => ({
      id: query.id,
      category: query.category,
      query: query.query,
      market: query.market,
      identity: query.identity,
      leftOpen: query.leftOpen,
      completedSearches,
      headline,
      listings: sample.chosen
        .filter((o) => o.queryId === query.id)
        .map((o) => {
          const listing = o.record.listings.find((l) => l.listingId === o.row.listingId);
          const { group, apart, relation, decidedBy, condition, availability } = o.row;
          return {
            id: o.id,
            strata: strataOf(o),
            store: store(o.row.host),
            url: o.url,
            title: listing?.title ?? '',
            price: reviewPrice(o.row.price),
            observedAt: o.row.observedAt,
            readMethod: listing?.readMethod ?? 'unknown',
            shown: { group, apart, relation, decidedBy, condition, availability },
            label: { relation: null, priceCorrect: null, note: null },
          };
        }),
      label: { headlineRight: null, bestOffer: null, note: null },
    })),
  });
}

type Judged = 'right' | 'wrong' | 'unclear' | null;
const total = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);

/**
 * A share over the occurrences `count` takes of each offer. Every sampled offer it needs must be
 * labelled. When the run showed more than was sampled, each class's own share is weighted by its
 * occurrences in the run, so a tier sampled whole does not outweigh one sampled in part.
 */
function shareOf(
  gate: Pick<Figure, 'name' | 'of' | 'target'>,
  sample: Sample,
  count: (offer: Offer) => number,
  judge: (offer: Offer) => Judged,
  beside: string,
): Figure {
  const none = { ...gate, unit: 'share', n: 0, value: null };
  const inRun = sample.offers.filter((o) => count(o) > 0);
  const needed = sample.chosen.filter((o) => count(o) > 0);
  if (inRun.length === 0) return { ...none, note: beside };
  const labelled = needed.filter((o) => judge(o) !== null).length;
  if (labelled < needed.length) {
    return { ...none, why: `${labelled} of ${needed.length} labelled`, note: beside };
  }
  const right = (offers: readonly Offer[]) =>
    total(offers.map((o) => (judge(o) === 'right' ? count(o) : 0)));
  const seen = (offers: readonly Offer[]) => total(offers.map(count));
  let hits = 0;
  for (const name of new Set(inRun.map(classOf))) {
    const drawn = needed.filter((o) => classOf(o) === name);
    if (drawn.length === 0) return { ...none, why: `no ${name} offer was sampled`, note: beside };
    hits += (seen(inRun.filter((o) => classOf(o) === name)) * right(drawn)) / seen(drawn);
  }
  const unclear = needed.filter((o) => judge(o) === 'unclear').length;
  const whole = needed.length === inRun.length;
  return {
    ...none,
    n: seen(needed),
    value: whole ? right(needed) / seen(needed) : hits / seen(inRun),
    note: [
      `${needed.length} offers`,
      `${unclear} unclear counted as not correct`,
      beside,
      whole
        ? 'every such offer of the run is labelled'
        : `${right(needed)} of ${seen(needed)} in the sample, weighted to the run's ${seen(inRun)} occurrences of ${inRun.length} offers`,
    ].join('; '),
  };
}

const PRICE = {
  name: 'price_correctness',
  of: 'occurrences of sampled offers shown with a price',
  target: '>= 0.98',
};
const IDENTITY = {
  name: 'identity_precision',
  of: 'occurrences of sampled offers shown as exact',
  target: '>= 0.90',
};
const RECALL = {
  name: 'best_offer_recall',
  of: '(product, market) pairs whose best offer is known',
  target: '>= 0.70',
};

/**
 * The three labelled gates of a run as it stands. Each is not measured, with the reason, while a
 * label it needs is blank or when the file was made from another state of the run.
 */
export function rescoreReview(file: SearchReviewFile | null, sample: Sample | null): Figure[] {
  if (sample === null || file === null || file.fingerprint !== sample.fingerprint) {
    const why =
      sample === null || file === null
        ? {}
        : { why: 'the labels belong to an earlier state of the run; label the current file' };
    return [PRICE, IDENTITY, RECALL].map((g) => ({
      ...g,
      unit: 'share',
      n: 0,
      value: null,
      ...why,
    }));
  }
  const labels = new Map(file.products.flatMap((p) => p.listings).map((l) => [l.id, l.label]));
  const changes = sample.offers.filter(changed).length;
  const price = (o: Offer): Judged => {
    const label = labels.get(o.id)?.priceCorrect ?? null;
    return label === 'yes' ? 'right' : label === 'no' ? 'wrong' : label;
  };
  const identity = (o: Offer): Judged => {
    const label = labels.get(o.id)?.relation ?? null;
    if (label === null) return null;
    return label === 'exact' ? 'right' : label === 'unknown' ? 'unclear' : 'wrong';
  };
  return [
    shareOf(PRICE, sample, (o) => o.occurrences.length, price, 'prices as shown'),
    shareOf(
      IDENTITY,
      sample,
      (o) => o.occurrences.filter((x) => x.exact).length,
      identity,
      `${changes} offers changed between trials`,
    ),
    recall(file, sample),
  ];
}

/**
 * The share of pairs whose first completed search headlined the product at its page price, no
 * dearer than the best offer the reviewer found. A pair with no completed search, or with no
 * headline, did not find it. Left out, and counted: a pair nobody sells, an unclear headline.
 */
function recall(file: SearchReviewFile, sample: Sample): Figure {
  const none = { ...RECALL, unit: 'share', n: 0, value: null };
  const judged = sample.pairs.map((pair): boolean | 'blank' | 'unclear' | 'nobody' => {
    const label = file.products.find((p) => p.id === pair.query.id)?.label;
    const best = label?.bestOffer ?? null;
    if (best === null) return 'blank';
    if (!best.found) return 'nobody';
    if (pair.headline === null) return false;
    const right = label?.headlineRight ?? null;
    if (right === null) return 'blank';
    if (right === 'unclear') return 'unclear';
    const { price } = pair.headline;
    const amount = price.amountMinor ?? Number.POSITIVE_INFINITY;
    return (
      right === 'yes' &&
      price.currency === best.price.currency &&
      amount <= (best.price.amountMinor ?? Number.NEGATIVE_INFINITY)
    );
  });
  const count = (what: (typeof judged)[number]) => judged.filter((j) => j === what).length;
  const blank = count('blank');
  if (blank > 0) return { ...none, why: `${judged.length - blank} of ${judged.length} labelled` };
  const n = count(true) + count(false);
  const lost = sample.pairs.filter((p) => p.completedSearches === 0).length;
  return {
    ...none,
    n,
    value: n === 0 ? null : count(true) / n,
    note: `${count('unclear')} unclear left out; ${count('nobody')} nobody sells; ${lost} with no completed search, a miss where somebody sells it`,
  };
}
