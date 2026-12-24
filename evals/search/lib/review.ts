// The hand-review file of a search run and its rescoring: the three gates code cannot grade (price
// correctness, identity precision of the rows shown as exact, best-offer recall). The file follows
// evals/review's shape with the changes its README asks of the runner ("Aligning with ... the Phase
// 2 eval runner"): a label per listing, stores by host, and an unlabelled row is unreviewed, where
// version 1 counts it as accepted. Hence a format version of its own; version 1's parser refuses it.
//
// Two gates ask about pages. Identity precision is counted over listings: a page shown as exact in
// any trial, whatever its prices. Price correctness is counted over offers: a page at one price.
// Each has its own simple random sample, and a unit is labelled once however often it was shown. The
// file asks the relation and every price of each listing it holds, drawn or not, so that what is
// asked does not tell a reviewer what the engine called exact; only the drawn units are counted.
// Nothing is taken from the file but its labels and the sizes of its samples: the rest is made again
// from the run's records, and a file made from an earlier state of the run (`fingerprint`) is
// refused.
//
// A price is labelled hours after it was read, so each comes with what the store answered then
// (`read`). That is there for the reviewer alone: no figure, unit or fingerprint depends on it.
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
import { EXCERPT_KINDS, PRICE_FROM } from './excerpt.ts';
import { assertDistinct, byQuery, completed, type Figure } from './graders.ts';
import { pageKey } from './page.ts';
import {
  type Entries,
  headlineOf,
  pageOf,
  type SearchRecord,
  type ShownRow,
  shownRows,
} from './record.ts';
import { SearchMarket, type SearchQuery } from './set.ts';
import { lowerLimit } from './stats.ts';

/** Bumped when the shape, the units or the state change: labels of another version are refused. */
export const REVIEW_VERSION = 6;
/** Without `read`, `inPriceSample` and the counts: its units are the same, so its labels count. */
export const UNREAD_VERSION = 5;

/** How many units a gate's sample takes, or every one the run showed. */
export const SampleSize = z.union([z.int().min(1), z.literal('all')]);
export type SampleSize = z.infer<typeof SampleSize>;
export const SampleSizes = z.strictObject({ identity: SampleSize, price: SampleSize });
export type SampleSizes = z.infer<typeof SampleSizes>;
/** S§5.16: "50 listings per run". */
export const DEFAULT_SAMPLES: SampleSizes = { identity: 50, price: 50 };

export const REVIEW_RULE = [
  'Open the page and judge the listing against the query and the identity beside it.',
  'relation, for every listing: exact when it is that product; a must-have named in leftOpen (the',
  'colour) may have any value, every other must-have must agree whether or not the query says it',
  '(S§5.4: a combo, an edition or a heatsink the asked name does not mention is a variant).',
  'Condition is not part of the relation.',
  'priceCorrect, for every price of every listing: yes when the price is the page item price for the',
  'variant shown, in the currency the store bills in, as the store stated it when it was read. Judge',
  'that by read, what the store answered then: yes when it shows this price for this variant, although',
  'the page says another today; no when it shows that the figure is something else (another variant, a',
  'struck-out price, a price per unit or a month). Where read was not kept or does not settle it, judge',
  'by the page of today: unclear when the page has changed, is gone or cannot be read.',
  'read shows the text around the place the price was read from (its priceFrom says how sure that is),',
  'where the store stated the currency, what a buyer saw of the page around this figure, and other',
  'prices a buyer saw; inVisibleText says whether the visible text held this price at all.',
  'OPEN, for the owner of the project to rule, and until then leave the label blank with a note: what',
  'to answer when the product data states this price and the visible page asked another price at the',
  'time; and whether a yes may be given where nothing but product data was read (inVisibleText null).',
  'Which listings and prices are in the samples, and so are counted, is not told to you (the file marks',
  'them for the grader); a label outside the samples is asked all the same and counted nowhere.',
  'An unclear price and a relation of unknown count as not correct, so review soon after the run.',
  'bestOffer: the lowest item price of the product, new and in stock, in the market currency, that you',
  'can find by any means, this run included; found: false when nobody sells it there.',
  'headlineRight: yes when the headline is the product (as relation: exact) at its page price, judged',
  'by its read as above; an unclear headline counts as not found.',
  'A gate is computed only when every label it needs is filled in.',
].join(' ');

export const PRICE_VERDICTS = ['yes', 'no', 'unclear'] as const;

/** What the store answered when a price was read, for the reviewer; or why there is none. */
export const PriceRead = z.discriminatedUnion('kept', [
  z.strictObject({
    kept: z.literal(true),
    /** The file with every answer whole, in the run's folder. */
    file: z.string().min(1),
    /**
     * Whether the product's readers, run again over the answers, gave this very price. When they
     * did not, `answers` are what the shop had given by then, the listing's own address first, and
     * the price may have come from any of them, or from a page of the shop that only `file` holds.
     */
    reproduced: z.boolean(),
    /** The variant priced, as the store names it; null when it names none. */
    variant: z.string().nullable(),
    /**
     * Whether the place in the answers that the price was read from is among the excerpts. `shown`:
     * it is, first of the `source` ones, and it is that place: with another figure there the readers
     * gave another price. `cut`: so too, but the store's id of what it prices stands too far from it
     * for one piece. `likely`: no place could be shown to be it, and those excerpts are the best
     * found. `not_found`: the price's figure stands nowhere in them.
     */
    priceFrom: z.enum(PRICE_FROM),
    answers: z.array(
      z.strictObject({
        /** Its place in the file's `answers`. */
        place: z.int().nonnegative(),
        /** The address that answered, without the parts it added for this visitor (private.ts). */
        url: z.string(),
        status: z.int(),
        contentType: z.string().nullable(),
        at: Timestamp,
        /** The currency the shop's cart was in, where the answer said so. */
        cartCurrency: z.string().nullable(),
      }),
    ),
    /**
     * Pieces of the answers as they came but for what private.ts hides: a shop's text, to be drawn
     * as plain text only.
     */
    excerpts: z.array(
      z.strictObject({
        /** Which of `answers` above. */
        answer: z.int().nonnegative(),
        kind: z.enum(EXCERPT_KINDS),
        text: z.string(),
      }),
    ),
    /** Whether the page's visible text holds the price; null when no page was read for it. */
    inVisibleText: z.boolean().nullable(),
  }),
  z.strictObject({ kept: z.literal(false), why: z.string().min(1) }),
]);
export type PriceRead = z.infer<typeof PriceRead>;
const notKept = (why: string): PriceRead => ({ kept: false, why });

/** Finds what was kept of one shown price: `row` of `record`, whose price has this decimal. */
export type ReadOf = (record: SearchRecord, row: ShownRow, decimal: string) => PriceRead;

const SearchReviewOffer = z.strictObject({
  id: GoldId,
  price: ReviewPrice,
  observedAt: Timestamp.nullable(),
  /** Whether it was drawn for the price sample: the others are asked and not counted. */
  inPriceSample: z.boolean(),
  read: PriceRead,
  label: z.strictObject({ priceCorrect: z.enum(PRICE_VERDICTS).nullable() }),
});

export const SearchReviewListing = z.strictObject({
  id: GoldId,
  store: StoreKey,
  url: z.string().min(1),
  title: z.string(),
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
  /** Whether it was drawn for the identity sample: the relation of the others is not counted. */
  inIdentitySample: z.boolean(),
  /** Written by the reviewer; null is unreviewed. */
  label: z.strictObject({ relation: MatchRelation.nullable(), note: z.string().nullable() }),
  /**
   * Every price the run showed for it, in the order they were shown: a listing asked no price would
   * tell that it is here for its identity, and so was called exact. None when it never had one.
   */
  offers: z.array(SearchReviewOffer),
});

/** The headline of the pair's trial 1. */
const Headline = z.strictObject({
  store: StoreKey,
  url: z.string().min(1),
  price: ReviewPrice,
  read: PriceRead,
});

export const SearchReviewProduct = z.strictObject({
  /** The query id: one product in one market. */
  id: GoldId,
  category: GoldId,
  query: z.string().min(1),
  market: SearchMarket,
  identity: ProductIdentity,
  leftOpen: z.array(z.string()),
  /** False: the pair is a miss in best-offer recall, whatever the later trials showed. */
  firstTrialCompleted: z.boolean(),
  /** Null when trial 1 had none. */
  headline: Headline.nullable(),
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

/**
 * What the app's review queue counted while the file was labelled in it, shown beside the gates and
 * used by none. Null in a file no queue has labelled, and for a count its queue does not make. No
 * queue fills them yet, and what is best counted after an export is not settled.
 */
const Count = z.int().nonnegative().nullable().default(null);
const LabellingCounts = z.strictObject({
  /** Listings given another relation after their first. */
  relationsChanged: Count,
  /** Pairs given another best offer than they had when their headline, or its lack, was first shown. */
  bestOffersChanged: Count,
  /** Listings whose first relation came after the first export of the file unfinished. */
  relationsAfterExport: Count,
});
export type LabellingCounts = z.infer<typeof LabellingCounts>;
const NO_COUNTS = LabellingCounts.parse({});
export const countsOf = ({ review }: Pick<SearchReviewFile, 'review'>): LabellingCounts => {
  const { relationsChanged, bestOffersChanged, relationsAfterExport } = review;
  return { relationsChanged, bestOffersChanged, relationsAfterExport };
};

const Review = z.strictObject({
  reviewerId: LabellerId.nullable(),
  reviewedAt: Timestamp.nullable(),
  rule: z.string().min(1),
  unlistedStores: z.literal('unreviewed'),
});
const FileFields = z.strictObject({
  formatVersion: z.literal(REVIEW_VERSION),
  kind: z.literal('search_review'),
  id: GoldId,
  samples: SampleSizes,
  /**
   * Of the run the file was made from: its id, its searches, all their units, which listings are
   * exact, and the pairs.
   */
  state: z.string().regex(/^[0-9a-f]{64}$/),
  /** Of that state and the sizes of the samples drawn from it. */
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  run: z.strictObject({
    startedAt: Timestamp,
    finishedAt: Timestamp,
    split: z.enum(SPLIT_SIDES),
    productList: z.string().min(1),
  }),
  review: Review.extend(LabellingCounts.shape),
  products: z.array(SearchReviewProduct),
});
/** What the schema cannot say of a file's labels, in either version. */
function checkLabels(
  f: Labelled & { readonly review: z.infer<typeof Review> },
  ctx: z.RefinementCtx,
): void {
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
}
export const SearchReviewFile = FileFields.superRefine(checkLabels);
export type SearchReviewFile = z.infer<typeof SearchReviewFile>;

/**
 * A file of `UNREAD_VERSION`, as strict as it was when that was written. Its offers are those of
 * the price sample alone, in the order they were drawn.
 */
export const UnreadReviewFile = FileFields.extend({
  formatVersion: z.literal(UNREAD_VERSION),
  review: Review,
  products: z.array(
    SearchReviewProduct.extend({
      headline: Headline.omit({ read: true }).nullable(),
      listings: z.array(
        SearchReviewListing.extend({
          offers: z.array(SearchReviewOffer.omit({ read: true, inPriceSample: true })),
        }),
      ),
    }),
  ),
}).superRefine(checkLabels);

const partOf = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined;
const itemsOf = (value: unknown, key: string): unknown[] => {
  const items = partOf(value, key);
  return Array.isArray(items) ? items : [];
};

/**
 * How many of the labels that are counted are filled in, those outside the samples left out; null
 * for what holds no products. It takes any JSON, so that a file that cannot be graded still shows
 * how many labels it has. The offers of version 5 are all in the sample, and do not say so.
 */
export function labelCount(file: unknown): number | null {
  if (!Array.isArray(partOf(file, 'products'))) return null;
  const label = (of: unknown, name: string) => partOf(partOf(of, 'label'), name) ?? null;
  return itemsOf(file, 'products')
    .flatMap((p) => [
      label(p, 'headlineRight'),
      label(p, 'bestOffer'),
      ...itemsOf(p, 'listings').flatMap((l) => [
        partOf(l, 'inIdentitySample') === true ? label(l, 'relation') : null,
        ...itemsOf(l, 'offers').map((o) =>
          partOf(o, 'inPriceSample') === false ? null : label(o, 'priceCorrect'),
        ),
      ]),
    ])
    .filter((value) => value !== null).length;
}

/** A file of `UNREAD_VERSION` as one of this version: nothing was kept or counted for it. */
export function withoutReads(file: z.infer<typeof UnreadReviewFile>): SearchReviewFile {
  const read = notKept('the review file was made before answers were kept');
  return {
    ...file,
    formatVersion: REVIEW_VERSION,
    review: { ...file.review, ...NO_COUNTS },
    products: file.products.map((p) => ({
      ...p,
      headline: p.headline === null ? null : { ...p.headline, read },
      listings: p.listings.map((l) => ({
        ...l,
        offers: l.offers.map((o) => ({ ...o, inPriceSample: true, read })),
      })),
    })),
  };
}

/** The sizes of the samples a file says it was drawn with, whatever else it holds; null for none. */
export function sizesOf(file: unknown): SampleSizes | null {
  return SampleSizes.safeParse(partOf(file, 'samples')).data ?? null;
}

/** What the labels of a file are read from, in either version. */
interface Labelled {
  readonly products: readonly (Pick<z.infer<typeof SearchReviewProduct>, 'label' | 'market'> & {
    readonly listings: readonly (Pick<z.infer<typeof SearchReviewListing>, 'label'> & {
      readonly offers: readonly Pick<z.infer<typeof SearchReviewOffer>, 'label'>[];
    })[];
  })[];
}

/** Whether a reviewer has written anything into the file: it is then never overwritten. */
export function hasLabels(file: Labelled): boolean {
  const written = (label: Readonly<Record<string, unknown>>) =>
    Object.values(label).some((v) => v !== null);
  return file.products.some(
    (p) =>
      written(p.label) ||
      p.listings.some((l) => written(l.label) || l.offers.some((o) => written(o.label))),
  );
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const store = (host: string) => host.toLowerCase().replace(/^www\./, '');
const reviewPrice = (price: { amountMinor: number; currency: MinorUnitCurrency }) => {
  const decimal = moneyToDecimal(price);
  if (!decimal.ok) throw new Error(`a shown price with no decimal: ${decimal.refusal.code}`);
  return { decimal: decimal.value, ...price, refusal: null };
};

/** A page (`pageKey`) a run showed for one pair, whatever its prices. */
interface Listing {
  readonly id: string;
  readonly key: string;
  readonly queryId: string;
  /** As the earliest trial that showed it found it. */
  readonly url: string;
  /** The earliest trial that showed it, and its row there. */
  readonly record: SearchRecord;
  readonly row: ShownRow;
  readonly seen: Pick<ShownRow, 'group' | 'decidedBy'>[];
}
/** A listing at one price. */
interface Offer {
  readonly id: string;
  readonly key: string;
  readonly listing: Listing;
  readonly price: NonNullable<ShownRow['price']>;
  readonly observedAt: string | null;
  /** The earliest trial that showed it at this price, and its row there. */
  readonly record: SearchRecord;
  readonly row: ShownRow;
  readonly seen: Pick<ShownRow, 'decidedBy'>[];
}
/** The units of a gate: how many the run showed, and those drawn for a label. */
interface Drawn<T> {
  readonly units: number;
  readonly chosen: readonly T[];
}
interface Pair {
  readonly query: SearchQuery;
  readonly firstTrialCompleted: boolean;
  readonly headline: Omit<
    NonNullable<z.infer<typeof SearchReviewProduct>['headline']>,
    'read'
  > | null;
  /** The headline's own row; null with it. */
  readonly shown: { readonly record: SearchRecord; readonly row: ShownRow } | null;
}
/** What a run gives a reviewer to label, and what the labels are counted over. */
export interface Sample {
  readonly runId: string;
  readonly state: string;
  readonly fingerprint: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly sizes: SampleSizes;
  readonly identity: Drawn<Listing>;
  readonly price: Drawn<Offer>;
  /** Every offer of the run, in the order they were shown. */
  readonly offers: readonly Offer[];
  /** Listings whose group or decider was not the same in every trial. */
  readonly changed: number;
  readonly pairs: readonly Pair[];
}

const isExact = (row: Pick<ShownRow, 'group'>) => row.group === 'exact';

/** Every page the searches showed, and every page at a price. */
function unitsOf(records: readonly SearchRecord[]) {
  const listings = new Map<string, Listing>();
  const offers = new Map<string, Offer>();
  const id = (key: string) => `l${sha(key).slice(0, 12)}`;
  for (const record of [...byQuery(records).values()].flat()) {
    const { queryId } = record;
    for (const row of shownRows(record)) {
      const url = pageOf(record, row);
      const key = `${queryId} ${pageKey(url)}`;
      const listing = listings.get(key) ?? {
        id: id(key),
        key,
        queryId,
        url,
        record,
        row,
        seen: [],
      };
      listings.set(key, listing);
      listing.seen.push(row);
      const { price, observedAt } = row;
      if (price === null) continue;
      const at = `${key} ${price.amountMinor} ${price.currency}`;
      const offer = offers.get(at) ?? {
        ...{ id: id(at), key: at, listing, price, observedAt, record, row, seen: [] },
      };
      offers.set(at, offer);
      offer.seen.push(row);
    }
  }
  return { listings: [...listings.values()], offers: [...offers.values()] };
}

/** A simple random sample: the first units in the order of a hash of the run id and the key. */
function draw<T extends { readonly key: string }>(
  units: readonly T[],
  runId: string,
  size: SampleSize,
): Drawn<T> {
  const chosen = units
    .map((unit) => ({ unit, rank: sha(`${runId}\n${unit.key}`) }))
    .sort((a, b) => (a.rank < b.rank ? -1 : 1))
    .map(({ unit }) => unit);
  return { units: units.length, chosen: size === 'all' ? chosen : chosen.slice(0, size) };
}

/** The sample of a run as it stands; null when nothing was recorded. */
export function sampleOf(
  entries: Entries,
  queries: readonly SearchQuery[],
  sizes: SampleSizes = DEFAULT_SAMPLES,
): Sample | null {
  assertDistinct(entries);
  const { searches, unrecordable } = entries;
  const runId = (searches[0] ?? unrecordable[0])?.runId;
  if (runId === undefined) return null;
  const { listings, offers } = unitsOf(searches);
  const exact = listings.filter((l) => l.seen.some(isExact));
  const identity = draw(exact, runId, sizes.identity);
  const price = draw(offers, runId, sizes.price);
  const rank = (id: string) => sha(`${runId}\n${id}`);
  const ids = [...new Set([...searches, ...unrecordable].map((r) => r.queryId))];
  const done = byQuery(searches.filter(completed));
  // Pairs in hash order: the order a reviewer works in is nobody's choice.
  const pairs = ids
    .sort((a, b) => (rank(a) < rank(b) ? -1 : 1))
    .map((id): Pair => {
      const query = queries.find((q) => q.id === id);
      if (query === undefined) throw new Error(`no query ${id} in the set`);
      const first = done.get(id)?.find((r) => r.trial === 1);
      const firstTrialCompleted = first !== undefined;
      const h = first === undefined ? null : headlineOf(first);
      const row = first && shownRows(first).find((r) => r.listingId === h?.listingId);
      if (first === undefined || h === null || row === undefined) {
        return { query, firstTrialCompleted, headline: null, shown: null };
      }
      const headline = {
        store: store(row.host),
        url: pageOf(first, row),
        price: reviewPrice(h.price),
      };
      return { query, firstTrialCompleted, headline, shown: { record: first, row } };
    });
  const keys = [...searches, ...unrecordable].map((r) => r.key).sort();
  const units = [listings, offers, exact].map((all) => all.map((unit) => unit.key).sort());
  const heads = pairs.map((p) => [p.query.id, p.firstTrialCompleted, p.headline]);
  const starts = [...searches.map((r) => r.startedAt), ...unrecordable.map((u) => u.at)].sort();
  const ends = [...searches.map((r) => r.endedAt), ...unrecordable.map((u) => u.at)].sort();
  const state = sha(JSON.stringify([runId, keys, units, heads]));
  return {
    runId,
    state,
    fingerprint: sha(JSON.stringify([state, sizes.identity, sizes.price])),
    startedAt: starts[0] as string,
    finishedAt: ends.at(-1) as string,
    sizes,
    identity,
    price,
    offers,
    changed: listings.filter(
      (l) => new Set(l.seen.map((row) => `${row.group} ${row.decidedBy}`)).size > 1,
    ).length,
    pairs,
  };
}

/** The unlabelled review file of a sample; `readOf` finds what was kept of each price in it. */
export function buildReview(
  sample: Sample,
  readOf: ReadOf = () => notKept('no answers were looked for'),
): SearchReviewFile {
  const asked = new Set<Listing>([
    ...sample.identity.chosen,
    ...sample.price.chosen.map((o) => o.listing),
  ]);
  return SearchReviewFile.parse({
    formatVersion: REVIEW_VERSION,
    kind: 'search_review',
    id: sample.runId,
    samples: sample.sizes,
    state: sample.state,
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
    products: sample.pairs.map(({ query, firstTrialCompleted, headline, shown }) => ({
      id: query.id,
      category: query.category,
      query: query.query,
      market: query.market,
      identity: query.identity,
      leftOpen: query.leftOpen,
      firstTrialCompleted,
      headline:
        headline === null || shown === null
          ? null
          : {
              ...headline,
              read: readOf(shown.record, shown.row, headline.price.decimal),
            },
      listings: [...asked]
        .filter((l) => l.queryId === query.id)
        .map((l) => {
          const stored = l.record.listings.find((x) => x.listingId === l.row.listingId);
          const { group, apart, relation, decidedBy, condition, availability } = l.row;
          return {
            id: l.id,
            store: store(l.row.host),
            url: l.url,
            title: stored?.title ?? '',
            readMethod: stored?.readMethod ?? 'unknown',
            shown: { group, apart, relation, decidedBy, condition, availability },
            inIdentitySample: sample.identity.chosen.includes(l),
            label: { relation: null, note: null },
            offers: sample.offers
              .filter((o) => o.listing === l)
              .map((o) => {
                const price = reviewPrice(o.price);
                return {
                  id: o.id,
                  price,
                  observedAt: o.observedAt,
                  inPriceSample: sample.price.chosen.includes(o),
                  read: readOf(o.record, o.row, price.decimal),
                  label: { priceCorrect: null },
                };
              }),
          };
        }),
      label: { headlineRight: null, bestOffer: null, note: null },
    })),
  });
}

type Judged = 'right' | 'wrong' | 'unclear' | null;

/**
 * The share of a gate's units that are right; an unclear one is not. Every sampled unit must be
 * labelled. When those are all the run showed it is the plain share, else an estimate with the
 * exact lower limit of a simple random sample.
 */
function shareOf<T>(
  gate: Pick<Figure, 'name' | 'of' | 'target'>,
  { units, chosen }: Drawn<T>,
  judge: (unit: T) => Judged,
  /** The rows whose decider the table lists it under. */
  rowsOf: (unit: T) => readonly Pick<ShownRow, 'decidedBy'>[],
  beside: readonly string[] = [],
): Figure {
  const none = { ...gate, unit: 'plain share', n: 0, value: null };
  if (units === 0) return none;
  const count = (what: Judged, among = chosen) => among.filter((u) => judge(u) === what).length;
  const n = chosen.length;
  if (count(null) > 0) return { ...none, why: `${n - count(null)} of ${n} labelled` };
  const by = (tier: string) => chosen.filter((u) => rowsOf(u).some((s) => tierOf(s) === tier));
  const tiers = [...new Set(chosen.flatMap((u) => rowsOf(u).map(tierOf)))].sort().map((tier) => {
    const right = count('right', by(tier));
    return { tier, right, wrong: by(tier).length - right };
  });
  const note = [`${count('unclear')} unclear counted as not correct`, ...beside].join('; ');
  const right = count('right');
  const share = right / n;
  if (n === units) return { ...none, n, value: share, note, tiers };
  const limit = lowerLimit(units, n, right);
  return { ...none, n, estimate: { share, limit, units }, note, tiers };
}
const tierOf = (row: Pick<ShownRow, 'decidedBy'>) => row.decidedBy ?? 'none';

const PRICE = {
  name: 'price_correctness',
  of: 'offers (a page at a price) shown in some trial',
  target: '>= 0.98',
};
const IDENTITY = {
  name: 'identity_precision',
  of: 'listings (pages) shown as exact in some trial',
  target: '>= 0.90',
};
const RECALL = {
  name: 'best_offer_recall',
  of: '(product, market) pairs whose best offer is known',
  target: '>= 0.70',
};

/** Why a file's labels are not of this sample, drawn with the file's own sizes; null when they are. */
export function refusal(file: SearchReviewFile, sample: Sample): string | null {
  if (file.state !== sample.state) return 'the labels belong to an earlier state of the run';
  if (file.fingerprint === sample.fingerprint) return null;
  return `the file's sample sizes were changed after it was drawn (they now say identity ${file.samples.identity}, price ${file.samples.price})`;
}

/**
 * The three labelled gates of a run as it stands. Each is not measured, with the reason, while a
 * label it needs is blank, when its labels are not of this sample (`refusal`), or when there is no
 * valid file (`problem`).
 */
export function rescoreReview(
  file: SearchReviewFile | null,
  sample: Sample | null,
  problem: string | null = null,
): Figure[] {
  const why = sample === null || file === null ? problem : refusal(file, sample);
  if (sample === null || file === null || why !== null) {
    return [PRICE, IDENTITY, RECALL].map((g) => ({
      ...g,
      unit: 'share',
      n: 0,
      value: null,
      ...(why === null ? {} : { why }),
    }));
  }
  const listings = file.products.flatMap((p) => p.listings);
  const relations = new Map(listings.map((l) => [l.id, l.label.relation]));
  const prices = new Map(
    listings.flatMap((l) => l.offers).map((o) => [o.id, o.label.priceCorrect]),
  );
  const price = (o: Offer): Judged => {
    const label = prices.get(o.id) ?? null;
    return label === 'yes' ? 'right' : label === 'no' ? 'wrong' : label;
  };
  const identity = (l: Listing): Judged => {
    const label = relations.get(l.id) ?? null;
    if (label === null) return null;
    return label === 'exact' ? 'right' : label === 'unknown' ? 'unclear' : 'wrong';
  };
  return [
    shareOf(PRICE, sample.price, price, (o) => o.seen),
    shareOf(IDENTITY, sample.identity, identity, (l) => l.seen.filter(isExact), [
      `${sample.changed} listings of the run changed group or decider between trials`,
    ]),
    recall(file, sample),
  ];
}

/**
 * The share of pairs whose trial 1 headlined the product at its page price, no dearer than the best
 * offer the reviewer found. A pair whose trial 1 did not complete, had no headline or an unclear
 * one, did not find it. Only a pair nobody sells is left out, and counted.
 */
function recall(file: SearchReviewFile, sample: Sample): Figure {
  const none = { ...RECALL, unit: 'share', n: 0, value: null };
  const labelOf = (pair: Pair) => file.products.find((p) => p.id === pair.query.id)?.label;
  const headlineLabel = (pair: Pair) => labelOf(pair)?.headlineRight ?? null;
  const judged = sample.pairs.map((pair): boolean | 'blank' | 'nobody' => {
    const best = labelOf(pair)?.bestOffer ?? null;
    if (best === null) return 'blank';
    if (!best.found) return 'nobody';
    if (pair.headline === null) return false;
    const right = headlineLabel(pair);
    if (right === null) return 'blank';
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
  const lost = sample.pairs.filter((p) => !p.firstTrialCompleted).length;
  const unclear = sample.pairs.filter(
    (p, i) => judged[i] === false && p.headline !== null && headlineLabel(p) === 'unclear',
  ).length;
  return {
    ...none,
    n,
    value: n === 0 ? null : count(true) / n,
    note: `trial 1's headline; ${unclear} unclear counted as not found; ${count('nobody')} nobody sells, left out; ${lost} whose trial 1 did not complete, a miss where somebody sells it`,
  };
}
