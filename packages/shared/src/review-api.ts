// The in-app review queue (S§5.16): a person labels the hand-review file an eval run wrote
// (evals/search/lib/review.ts) and takes the same file back with its labels filled in.
//
// The sheet is blind to an answer not given yet: it never says which listings the engine called
// exact, and holds back what would give that away. A listing's prices come once its relation is
// answered (a listing without a price question is only in the file because it was called exact), and
// a pair's headline, or that it has none, once every relation of the pair and its best offer are
// answered. The progress counts only what is shown. What a price was read from (`read`) comes with
// that price: the shop's text names the product, as the engine read it.
//
// What is then shown does tell, and an answer can still be changed after it. So the relations and the
// best offers that were changed are counted (`changed` below), for whoever reads the labels. The
// export tells everything at once: it is given before the last answer only when asked for as
// unfinished, and that it was is kept too (`unfinishedExportAt`).
//
// A title, a store, an address and every text of a `read` are text a store wrote, to be shown as text.
import { z } from 'zod';
import { Timestamp } from './common.ts';
import { MinorUnitCurrency } from './currency.ts';
import { Money } from './money.ts';
import { Condition, MatchRelation } from './vocab.ts';

/** An opaque handle such as `l1`: never a name or an email. As evals' `LabellerId`. */
export const ReviewerId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, 'an opaque handle');

/** The name of an imported file: the first 16 hex digits of its fingerprint. */
export const ReviewFileId = z.string().regex(/^[0-9a-f]{16}$/);

/** The format of an imported file: 6 says what each price was read from, 5 does not. */
export const ReviewFormat = z.union([z.literal(5), z.literal(6)]);
export type ReviewFormat = z.infer<typeof ReviewFormat>;

/** The id of a pair, a listing or an offer in the file. As evals' `GoldId`. */
export const ReviewUnitId = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,79}$/);

/** `unclear` counts as not correct. */
export const ReviewVerdict = z.enum(['yes', 'no', 'unclear']);
export type ReviewVerdict = z.infer<typeof ReviewVerdict>;

/**
 * An answer about a price or a headline. `left`: left blank on purpose, as the rule of a format 6 file
 * asks for in some cases, with a note. It is not "not answered yet", and it is this app's alone: the
 * file that is given back has a blank label there, and the question still counts as open.
 */
export const ReviewPriceAnswer = z.enum([...ReviewVerdict.options, 'left']);
export type ReviewPriceAnswer = z.infer<typeof ReviewPriceAnswer>;

/** One of nothing but blanks is taken as none. */
export const ReviewNote = z.string().max(4000);

/**
 * The best offer the person found: the amount as they typed it, a plain decimal ("1299.00") in the
 * currency of the pair's market, or that nobody sells the product there.
 */
export const ReviewBestOffer = z.discriminatedUnion('found', [
  z.strictObject({
    found: z.literal(true),
    url: z.url({ protocol: /^https?$/ }).max(2000),
    decimal: z.string().min(1).max(40),
    currency: MinorUnitCurrency,
  }),
  z.strictObject({ found: z.literal(false) }),
]);
export type ReviewBestOffer = z.infer<typeof ReviewBestOffer>;

/** One question about one unit; null is a blank answer. */
const answer = <Q extends string, T extends z.ZodType>(question: Q, value: T) => ({
  question: z.literal(question),
  id: ReviewUnitId,
  value: value.nullable(),
});
const ANSWERS = {
  relation: answer('relation', MatchRelation),
  price: answer('price', ReviewPriceAnswer),
  best: answer('best', ReviewBestOffer),
  headline: answer('headline', ReviewPriceAnswer),
  listingNote: answer('listing_note', ReviewNote),
  pairNote: answer('pair_note', ReviewNote),
};

/** An answer: `id` is a listing's, an offer's (`price`) or a pair's. */
export const ReviewAnswer = z.discriminatedUnion('question', [
  z.strictObject(ANSWERS.relation),
  z.strictObject(ANSWERS.price),
  z.strictObject(ANSWERS.best),
  z.strictObject(ANSWERS.headline),
  z.strictObject(ANSWERS.listingNote),
  z.strictObject(ANSWERS.pairNote),
]);
export type ReviewAnswer = z.infer<typeof ReviewAnswer>;

/**
 * A save: the answer, and the one it replaces as the person saw it (`was`). Another stored answer
 * is a conflict, so a second tab never overwrites unseen. An undo is a save of the earlier answer.
 */
export const SaveReviewAnswer = z.discriminatedUnion('question', [
  z.strictObject({ ...ANSWERS.relation, was: ANSWERS.relation.value }),
  z.strictObject({ ...ANSWERS.price, was: ANSWERS.price.value }),
  z.strictObject({ ...ANSWERS.best, was: ANSWERS.best.value }),
  z.strictObject({ ...ANSWERS.headline, was: ANSWERS.headline.value }),
  z.strictObject({ ...ANSWERS.listingNote, was: ANSWERS.listingNote.value }),
  z.strictObject({ ...ANSWERS.pairNote, was: ANSWERS.pairNote.value }),
]);
export type SaveReviewAnswer = z.infer<typeof SaveReviewAnswer>;

const Count = z.int().nonnegative();
/**
 * How far the labelling is. Of prices and headlines only those `shown` so far can be counted: how
 * many are still to come is not said, because it would tell which listings have none.
 */
export const ReviewProgress = z.strictObject({
  relations: z.strictObject({
    answered: Count,
    total: Count,
    /**
     * The listings that were given another relation after their first, whatever they have now. Counted
     * from this file's log here: what was changed before a labelled file was imported is not known.
     */
    changed: Count,
  }),
  bestOffers: z.strictObject({
    answered: Count,
    total: Count,
    /**
     * The pairs that were given another best offer than the one they had when their headline, or that
     * they have none, was first shown. Counted as the relations are.
     */
    changed: Count,
  }),
  /** `left` are not among the `answered`. */
  prices: z.strictObject({ answered: Count, left: Count, shown: Count }),
  headlines: z.strictObject({ answered: Count, left: Count, shown: Count }),
});
export type ReviewProgress = z.infer<typeof ReviewProgress>;

/** As evals' `EXCERPT_KINDS` and `PRICE_FROM` (evals/search/lib/excerpt.ts), which say what each is. */
export const ReviewExcerptKind = z.enum(['source', 'currency', 'visible', 'visible_other']);
export type ReviewExcerptKind = z.infer<typeof ReviewExcerptKind>;
export const ReviewPriceFrom = z.enum(['shown', 'cut', 'likely', 'not_found']);
export type ReviewPriceFrom = z.infer<typeof ReviewPriceFrom>;

/**
 * What the shop answered when a price was read. `not_kept`: the run has no answer of it.
 * `unreadable`: the file says it in a shape this app does not know.
 */
export const ReviewRead = z.discriminatedUnion('state', [
  z.strictObject({
    state: z.literal('kept'),
    /** Where the whole answers are, in the folder of the run on the machine that ran it. */
    file: z.string(),
    /** False: the answers are what the shop had given by then; the price may be from any of them. */
    reproduced: z.boolean(),
    /** The version priced, as the shop names it. */
    variant: z.string().nullable(),
    priceFrom: ReviewPriceFrom,
    answers: z.array(
      z.strictObject({
        /** Its place in `file`. */
        place: Count,
        url: z.string(),
        status: z.int(),
        cartCurrency: z.string().nullable(),
      }),
    ),
    /** Pieces of the answers; `answer` is a place in `answers` above. */
    excerpts: z.array(z.strictObject({ answer: Count, kind: ReviewExcerptKind, text: z.string() })),
    /** Whether the page's visible text held the price; null when none was read. */
    inVisibleText: z.boolean().nullable(),
  }),
  z.strictObject({ state: z.literal('not_kept'), why: z.string() }),
  z.strictObject({ state: z.literal('unreadable') }),
]);
export type ReviewRead = z.infer<typeof ReviewRead>;
/** Null in a file of format 5, which has none. */
const Read = ReviewRead.nullable();

export const ReviewListing = z.strictObject({
  id: ReviewUnitId,
  store: z.string(),
  /** The page; not always a link: the run may have recorded none, and says so here. */
  url: z.string(),
  title: z.string(),
  relation: MatchRelation.nullable(),
  note: ReviewNote.nullable(),
  /** The prices asked about, none included; null until the relation is answered. */
  prices: z
    .array(
      z.strictObject({
        id: ReviewUnitId,
        price: Money,
        observedAt: Timestamp.nullable(),
        read: Read,
        answer: ReviewPriceAnswer.nullable(),
      }),
    )
    .nullable(),
});
export type ReviewListing = z.infer<typeof ReviewListing>;

export const ReviewPair = z.strictObject({
  /** One product in one market. */
  id: ReviewUnitId,
  query: z.string(),
  market: z.strictObject({
    country: z.string(),
    currency: MinorUnitCurrency,
    language: z.string(),
  }),
  identity: z.strictObject({
    brand: z.string(),
    model: z.string().nullable(),
    mpn: z.string().nullable(),
    gtin: z.string().nullable(),
    /** `anyValue`: the file leaves the attribute open. */
    mustHave: z.array(
      z.strictObject({ name: z.string(), value: z.string(), anyValue: z.boolean() }),
    ),
    condition: Condition,
    packQuantity: z.int().positive(),
  }),
  /** In an order that says nothing: a hash of their ids. */
  listings: z.array(ReviewListing),
  bestOffer: ReviewBestOffer.nullable(),
  note: ReviewNote.nullable(),
  /** `later` until every relation above and the best offer are answered. */
  headline: z.discriminatedUnion('state', [
    z.strictObject({ state: z.literal('later') }),
    z.strictObject({ state: z.literal('none') }),
    z.strictObject({
      state: z.literal('shown'),
      store: z.string(),
      url: z.string(),
      price: Money,
      read: Read,
      answer: ReviewPriceAnswer.nullable(),
    }),
  ]),
});
export type ReviewPair = z.infer<typeof ReviewPair>;

export const ReviewEntry = z.strictObject({
  id: ReviewFileId,
  formatVersion: ReviewFormat,
  run: z.strictObject({
    id: ReviewUnitId,
    split: z.enum(['dev', 'held_out']),
    startedAt: Timestamp,
    finishedAt: Timestamp,
  }),
  reviewerId: ReviewerId,
  importedAt: Timestamp,
  /** The time of the last answer, an undo included; null before the first. */
  reviewedAt: Timestamp.nullable(),
  /** When the file was first exported with a question open: what was answered later may know it. */
  unfinishedExportAt: Timestamp.nullable(),
  progress: ReviewProgress,
});
export type ReviewEntry = z.infer<typeof ReviewEntry>;

export const ReviewSheet = z.strictObject({
  ...ReviewEntry.shape,
  /**
   * What the file says an answer means. `known`: it is the very rule of this format that the page
   * says in its own words; the owner may change a rule, and an older file keeps the one it was made
   * with, so for any other the page shows `text`.
   */
  rule: z.strictObject({ text: z.string(), known: z.boolean() }),
  pairs: z.array(ReviewPair),
});
export type ReviewSheet = z.infer<typeof ReviewSheet>;

/** What a save answers, and a conflict too: the pair as it now is. */
export const ReviewSaved = z.strictObject({
  pair: ReviewPair,
  progress: ReviewProgress,
  reviewedAt: Timestamp.nullable(),
});
export type ReviewSaved = z.infer<typeof ReviewSaved>;

// Over HTTP (apps/server/src/review/routes.ts), under /api and behind the session:
//
//   POST   /review/files             ImportReviewBody → ImportReviewResponse; 201, or 200 when the
//                                    same file was here already
//   GET    /review/files             ReviewFileList
//   GET    /review/files/:id         ReviewSheet
//   PUT    /review/files/:id/labels  SaveReviewAnswer → ReviewSaved; 409 with `saved` when `was` is
//                                    not what is stored
//   GET    /review/files/:id/export  the imported file with its labels, as a download. Not blind: it
//                                    holds all the import held. 409 `unfinished` while a question
//                                    other than a note is open, unless with ?unfinished=true
//   DELETE /review/files/:id         204; 409 when it holds answers; 200 with ReviewSetAside when its
//                                    stored files cannot be read
//
// A refusal is a ReviewApiError. The guard and the body limits answer before these, with an ApiError.

/** `file` is the JSON of a review.json; what is wrong with it, or with the handle, is said. */
export const ImportReviewBody = z.strictObject({ reviewerId: z.string(), file: z.unknown() });
export type ImportReviewBody = z.infer<typeof ImportReviewBody>;

export const ImportReviewResponse = z.strictObject({ created: z.boolean(), entry: ReviewEntry });
export type ImportReviewResponse = z.infer<typeof ImportReviewResponse>;

export const ReviewFileList = z.strictObject({
  /** The last imported first. */
  entries: z.array(ReviewEntry),
  /** Those whose stored files do not hold what the app wrote. */
  damaged: z.array(ReviewFileId),
  /**
   * Those the disk did not give just now. They may be well: nothing else is known of them, and
   * nothing is done to them. `message` is a sentence to show, the same for every one.
   */
  unreadable: z.array(z.strictObject({ id: ReviewFileId, message: z.string() })),
});
export type ReviewFileList = z.infer<typeof ReviewFileList>;

/**
 * A damaged file is not deleted, since it may hold answers: it is moved to this folder of the data
 * directory, out of the list, and the same file can be imported again.
 */
export const ReviewSetAside = z.strictObject({ setAside: z.string() });
export type ReviewSetAside = z.infer<typeof ReviewSetAside>;

export const ReviewApiError = z.strictObject({
  error: z.strictObject({
    /**
     * `not_saved`: the server failed at an import or a save. It says whether that is certainly not
     * stored or may be: read what is stored before showing the question as open.
     * `failed`: it failed at anything else.
     */
    code: z.enum([
      'invalid',
      'not_found',
      'conflict',
      'full',
      'damaged',
      'unfinished',
      'not_saved',
      'failed',
    ]),
    /** A sentence to show. */
    message: z.string(),
  }),
  /** With the `conflict` of a save: what is stored. */
  saved: ReviewSaved.optional(),
});
export type ReviewApiError = z.infer<typeof ReviewApiError>;
