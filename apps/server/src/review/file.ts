// The hand-review file of an eval run (S§5.16), as the review queue reads, shows and gives it back.
// `evals/search/lib/review.ts` defines the format, draws the sample and grades the labels. The image
// holds no evals, so this file checks the fields it reads, carries the rest untouched, and accepts
// two format versions. evals/search/test/review-queue.test.ts holds the two together.
//
// Nothing here judges a label or counts a right one, and what the engine decided about a listing
// (`shown`, `inIdentitySample`, its place among the others) is never read: packages/shared
// review-api.ts says what the sheet holds back, and until when.
import { createHash } from 'node:crypto';
import { moneyFromDecimal } from '@agentic-dasher/core';
import {
  Condition,
  MatchRelation,
  MinorUnitCurrency,
  type ReviewAnswer,
  ReviewBestOffer,
  ReviewerId,
  ReviewFormat,
  type ReviewListing,
  ReviewNote,
  type ReviewPair,
  type ReviewPriceAnswer,
  type ReviewProgress,
  type ReviewSheet,
  ReviewUnitId,
  ReviewVerdict,
  Timestamp,
} from '@agentic-dasher/shared';
import { z } from 'zod';
import { canTake, readView } from './read.ts';

/**
 * evals' `UNREAD_VERSION` and `REVIEW_VERSION`: 6 adds `read`, `inPriceSample` and the queue's counts.
 * The last two are looked at by `versionProblem` alone.
 */
export const REVIEW_FILE_VERSIONS: readonly unknown[] = [5, 6];
/**
 * The SHA-256 of the rule of each version that apps/web/src/review/words.ts puts in words. Change a
 * hash only after those words were read against the new rule: a file with another rule is shown that
 * rule itself.
 */
const RULES: Readonly<Record<ReviewFormat, string>> = {
  5: '28107f4985dc5bc0700f5b8b9eccb8395fa3cf43998dc20c1e7ffbfef9326c1f',
  6: 'be919e18f2bdf0e27a8b96c1caacc3012afb90bba6de15d1c7bd670ac99ad687',
};
/** The full search set has 174 pairs; a run of it shows a few thousand listings. */
const MAX_PAIRS = 1_000;
const MAX_LISTINGS = 500;
const MAX_OFFERS = 50;
const MAX_UNITS = 20_000;
/**
 * The format nests eight levels. JSON.parse takes any depth, but the export is written by a function
 * that calls itself for each level: a file some thousands deep would come in and never go out.
 */
const MAX_LEVELS = 100;

/** Must-haves of a pair, and those left open: each is looked up among the others for the sheet. */
const MAX_ATTRIBUTES = 100;

const Text = z.string().max(4_000);
const Price = z
  .object({ decimal: Text, currency: MinorUnitCurrency, amountMinor: z.int() })
  .refine(
    (p) => amountOf(p.decimal, p.currency) === p.amountMinor,
    'not the amount of its decimal',
  );

const FileListing = z.object({
  id: ReviewUnitId,
  store: Text,
  url: Text,
  title: Text,
  label: z.object({ relation: MatchRelation.nullable(), note: ReviewNote.nullable() }),
  offers: z
    .array(
      z.object({
        id: ReviewUnitId,
        price: Price,
        observedAt: Timestamp.nullable(),
        // Not looked at here, so that a stored file stays open whatever it is: read.ts.
        read: z.unknown().optional(),
        label: z.object({ priceCorrect: ReviewVerdict.nullable() }),
      }),
    )
    .max(MAX_OFFERS),
});
const FilePair = z.object({
  id: ReviewUnitId,
  query: Text,
  market: z.object({ country: Text, currency: MinorUnitCurrency, language: Text }),
  identity: z.object({
    brand: Text,
    model: Text.optional(),
    mpn: Text.optional(),
    gtin: Text.optional(),
    // Counted first: a record has no `max`, which for an array is looked at before its items.
    mustHave: z
      .unknown()
      .refine(
        (m) => typeof m !== 'object' || m === null || Object.keys(m).length <= MAX_ATTRIBUTES,
        `more than ${MAX_ATTRIBUTES}`,
      )
      .pipe(z.record(z.string(), Text)),
    condition: Condition,
    packQuantity: z.int().positive(),
  }),
  leftOpen: z.array(Text).max(MAX_ATTRIBUTES),
  headline: z
    .object({ store: Text, url: Text, price: Price, read: z.unknown().optional() })
    .nullable(),
  listings: z.array(FileListing).max(MAX_LISTINGS),
  label: z.object({
    headlineRight: ReviewVerdict.nullable(),
    bestOffer: z
      .discriminatedUnion('found', [
        z.object({ found: z.literal(true), url: Text, price: Price }),
        z.object({ found: z.literal(false) }),
      ])
      .nullable(),
    note: ReviewNote.nullable(),
  }),
});
type FilePair = z.infer<typeof FilePair>;
type FileListing = z.infer<typeof FileListing>;

const FileShape = z.object({
  formatVersion: ReviewFormat,
  kind: z.literal('search_review'),
  id: ReviewUnitId,
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  run: z.object({
    startedAt: Timestamp,
    finishedAt: Timestamp,
    split: z.enum(['dev', 'held_out']),
  }),
  review: z.object({
    reviewerId: ReviewerId.nullable(),
    reviewedAt: Timestamp.nullable(),
    // Nor this: `versionProblem` asks for it at an import, which once took a file without one.
    rule: z.unknown().optional(),
  }),
  products: z.array(z.unknown()).max(MAX_PAIRS),
});
type FileShape = Omit<z.infer<typeof FileShape>, 'products'> & { readonly products: FilePair[] };

export type Question = ReviewAnswer['question'];
type Value = ReviewAnswer['value'];

/** The answers held, blank ones left out. */
export type Answers = ReadonlyMap<string, NonNullable<Value>>;
export const answerKey = (question: Question, id: string) => `${question} ${id}`;

/** A checked file. */
export interface ReviewFile {
  /** The JSON as it was imported. */
  readonly raw: unknown;
  readonly shape: FileShape;
  /** The first 16 hex digits of its fingerprint. */
  readonly id: string;
  /** The labels it was imported with. */
  readonly labels: Answers;
  /** The pair of every question of the file, by `answerKey`. */
  readonly questions: ReadonlyMap<string, FilePair>;
}

export type FileResult =
  | { readonly ok: true; readonly file: ReviewFile }
  | { readonly ok: false; readonly message: string };

function amountOf(decimal: string, currency: MinorUnitCurrency): number | null {
  const money = moneyFromDecimal(decimal, currency);
  return money.ok ? money.value.amountMinor : null;
}

/** Why an answer cannot be stored for a pair; null when it can. Its shape is checked already. */
export function answerProblem(pair: FilePair, answer: ReviewAnswer): string | null {
  if (answer.question !== 'best' || answer.value?.found !== true) return null;
  const { decimal, currency } = answer.value;
  if (currency !== pair.market.currency) {
    return `The best offer is asked in ${pair.market.currency}, the currency of this market.`;
  }
  const amount = amountOf(decimal, currency);
  if (amount === null) return `This is not an amount in ${currency}, such as 1299 or 1299.00.`;
  return amount > 0 ? null : 'The price of an offer is more than zero.';
}

/**
 * Why an answer cannot be stored beside those there are; null when it can. A price or a headline is
 * left blank only by a rule that says so, and has a note for as long as it is.
 */
export function leftProblem(
  file: ReviewFile,
  answers: Answers,
  answer: ReviewAnswer,
): string | null {
  const { question, id, value } = answer;
  const pair = file.questions.get(answerKey(question, id));
  if (pair === undefined) return null;
  const listing = pair.listings.find((l) => l.id === id || l.offers.some((o) => o.id === id));
  const isLeft = (of: 'price' | 'headline', unit: string) =>
    verdictOf(answers, of, unit) === 'left';
  if (question === 'listing_note' && value === null) {
    return listing?.offers.some((o) => isLeft('price', o.id))
      ? 'A price here is left blank, and the rule asks for a note. Answer it or take it back first.'
      : null;
  }
  if (question === 'pair_note' && value === null) {
    return isLeft('headline', id)
      ? 'This first offer is left blank, and the rule asks for a note. Answer it or take it back first.'
      : null;
  }
  if ((question !== 'price' && question !== 'headline') || value !== 'left') return null;
  if (file.shape.formatVersion === 5) {
    return 'The rule of this file leaves nothing blank. “Unclear” is the answer for what cannot be told.';
  }
  if (question === 'headline') {
    return noteOf(answers, 'pair_note', pair.id) === null
      ? 'The rule asks for a note where a first offer is left blank. Write one on this product first.'
      : null;
  }
  return listing !== undefined && noteOf(answers, 'listing_note', listing.id) === null
    ? 'The rule asks for a note where a price is left blank. Write one on this listing first.'
    : null;
}

/** The answers that the labels of a file can say. A note may be the word `left`, and stays. */
export const withoutLeft = (answers: Answers): Answers => {
  const isVerdict = (key: string) => /^(?:price|headline) /.test(key);
  return new Map([...answers].filter(([key, value]) => !(value === 'left' && isVerdict(key))));
};

const failed = (message: string) => ({ ok: false, message }) as const;

/** The first issue. Its path can hold a name out of the file, of any length. */
function unreadable({ issues: [issue] }: z.ZodError, inside = '') {
  const path = `${inside}${issue?.path.join('.')}`;
  return failed(`This file cannot be read at ${path.slice(0, 200)}: ${issue?.message}.`);
}

/** An answer, or null for a note of nothing but blanks. */
export const unblank = (value: Value): Value =>
  typeof value === 'string' && value.trim() === '' ? null : value;

const deeperThan = (levels: number, value: unknown): boolean =>
  typeof value === 'object' &&
  value !== null &&
  (levels === 0 || Object.values(value).some((v) => deeperThan(levels - 1, v)));

/** Reads the JSON of a review file, labelled or not. */
export function readReviewFile(raw: unknown): FileResult {
  const version = (raw as { formatVersion?: unknown } | null | undefined)?.formatVersion;
  if ((raw as { kind?: unknown } | null | undefined)?.kind !== 'search_review') {
    return failed('This is not the review.json of a search eval run.');
  }
  if (!REVIEW_FILE_VERSIONS.includes(version)) {
    return failed(
      `This file has another format version than ${REVIEW_FILE_VERSIONS.join(' or ')}.`,
    );
  }
  if (deeperThan(MAX_LEVELS, raw)) return failed('This file is nested too deep.');
  const parsed = FileShape.safeParse(raw);
  if (!parsed.success) return unreadable(parsed.error);
  const products: FilePair[] = [];
  // Up to the first wrong one: every item of a file of junk would be an issue to hold.
  for (const [i, product] of parsed.data.products.entries()) {
    const pair = FilePair.safeParse(product);
    if (!pair.success) return unreadable(pair.error, `products.${i}.`);
    products.push(pair.data);
  }
  const shape: FileShape = { ...parsed.data, products };
  const questions = new Map<string, FilePair>();
  const labels = new Map<string, NonNullable<Value>>();
  let problem: string | null = null;
  const add = (pair: FilePair, answer: ReviewAnswer) => {
    const key = answerKey(answer.question, answer.id);
    if (questions.has(key)) problem ??= `This file holds ${answer.id} twice.`;
    questions.set(key, pair);
    const value = unblank(answer.value);
    if (value === null) return;
    const wrong = answerProblem(pair, answer);
    if (wrong !== null) problem ??= `A label of ${answer.id} cannot be read. ${wrong}`;
    labels.set(key, value);
  };
  for (const pair of shape.products) {
    const { bestOffer, headlineRight, note } = pair.label;
    const best = bestOf(bestOffer);
    if (best === undefined) {
      return failed(`The best offer of ${pair.id} is not at a web address of usual length.`);
    }
    add(pair, { question: 'best', id: pair.id, value: best });
    add(pair, { question: 'pair_note', id: pair.id, value: note });
    if (pair.headline !== null) {
      add(pair, { question: 'headline', id: pair.id, value: headlineRight });
    } else if (headlineRight !== null) {
      return failed(`${pair.id} has a label for a headline it does not have.`);
    }
    for (const { id, label, offers } of pair.listings) {
      add(pair, { question: 'relation', id, value: label.relation });
      add(pair, { question: 'listing_note', id, value: label.note });
      for (const o of offers)
        add(pair, { question: 'price', id: o.id, value: o.label.priceCorrect });
    }
  }
  if (problem !== null) return failed(problem);
  if (questions.size > MAX_UNITS) return failed('This file asks more than the queue can hold.');
  const { reviewerId, reviewedAt } = shape.review;
  if (labels.size > 0 && (reviewerId === null || reviewedAt === null)) {
    return failed('This file holds labels but does not say who made them and when.');
  }
  return {
    ok: true,
    file: { raw, shape, id: shape.fingerprint.slice(0, 16), labels, questions },
  };
}

type Fields = Readonly<Record<string, unknown>>;
/** What version 6 has and version 5 does not, as the JSON holds it. */
interface VersionParts {
  readonly review: Fields;
  readonly products: readonly {
    readonly headline: Fields | null;
    readonly listings: readonly { readonly offers: readonly Fields[] }[];
  }[];
}
/** The queue's own counts. Version 6 may leave them out. */
const COUNTS = ['relationsChanged', 'bestOffersChanged', 'relationsAfterExport'];
const isCount = z.int().nonnegative().nullable().optional();

/**
 * Why a file is not of the version it names, null when it is. The eval refuses the labels of such a
 * file, which would be told after the hours of labelling; and a price whose `read` the page could not
 * show could not be judged, nor anything without a rule. Asked of an import alone: one that is stored already may hold answers, and
 * is still opened and exported.
 */
export function versionProblem({ raw, shape }: ReviewFile): string | null {
  const { formatVersion } = shape;
  const { review, products } = raw as VersionParts;
  const say = (what: string) =>
    `This file says that it is of format version ${formatVersion}, but ${what}. The eval would refuse its labels, so it is not taken.`;
  /** Of one place: a field that version 5 lacks, or that version 6 needs. */
  const wrong = (where: string, of: Fields, name: string, valid: boolean) => {
    if (formatVersion !== 5) {
      return valid ? null : say(`${where} is without a valid ${name}, which version 6 has there`);
    }
    return Object.hasOwn(of, name) ? say(`${where} has ${name}, which came with version 6`) : null;
  };
  if (textOfRule(shape) === '') return say('its review has no rule, which every file has');
  for (const name of COUNTS) {
    const problem = wrong('its review', review, name, isCount.safeParse(review[name]).success);
    if (problem !== null) return problem;
  }
  for (const [i, { headline, listings }] of products.entries()) {
    const pair = shape.products[i] as FilePair;
    if (headline !== null) {
      const problem = wrong(`the headline of ${pair.id}`, headline, 'read', canTake(headline.read));
      if (problem !== null) return problem;
    }
    for (const offer of listings.flatMap((l) => l.offers)) {
      const where = `the price ${offer.id}`;
      const problem =
        wrong(where, offer, 'inPriceSample', typeof offer.inPriceSample === 'boolean') ??
        wrong(where, offer, 'read', canTake(offer.read));
      if (problem !== null) return problem;
    }
  }
  return null;
}

/** A best offer of the file as an answer; undefined when its address is none that an answer takes. */
function bestOf(best: FilePair['label']['bestOffer']): ReviewBestOffer | null | undefined {
  if (best === null || !best.found) return best;
  const { decimal, currency } = best.price;
  return ReviewBestOffer.safeParse({ found: true, url: best.url, decimal, currency }).data;
}

// `Answers` holds each value under a key made with its own question.
const relationOf = (a: Answers, id: string) =>
  (a.get(answerKey('relation', id)) ?? null) as MatchRelation | null;
const verdictOf = (a: Answers, question: 'price' | 'headline', id: string) =>
  (a.get(answerKey(question, id)) ?? null) as ReviewPriceAnswer | null;
const bestOfferOf = (a: Answers, id: string) =>
  (a.get(answerKey('best', id)) ?? null) as ReviewBestOffer | null;
const noteOf = (a: Answers, question: 'listing_note' | 'pair_note', id: string) =>
  (a.get(answerKey(question, id)) ?? null) as string | null;

const pricesShown = (a: Answers, listing: FileListing) => relationOf(a, listing.id) !== null;
/** The headline is one of the listings, most often one called exact: every one is judged first. */
export const headlineShown = (a: Answers, pair: FilePair) =>
  bestOfferOf(a, pair.id) !== null && pair.listings.every((l) => relationOf(a, l.id) !== null);

/** The pair of a question the sheet shows; null for one held back, and for one the file lacks. */
export function shownQuestion(
  file: ReviewFile,
  answers: Answers,
  { question, id }: Pick<ReviewAnswer, 'question' | 'id'>,
): FilePair | null {
  const pair = file.questions.get(answerKey(question, id));
  if (pair === undefined) return null;
  if (question === 'headline') return headlineShown(answers, pair) ? pair : null;
  if (question !== 'price') return pair;
  const listing = pair.listings.find((l) => l.offers.some((o) => o.id === id));
  return listing !== undefined && pricesShown(answers, listing) ? pair : null;
}

/** Empty for a file without a rule. */
function textOfRule({ review: { rule } }: FileShape): string {
  return typeof rule === 'string' ? rule : '';
}

/** The rule of a file, and whether it is the one the page has words for. */
export function ruleOf({ shape }: ReviewFile): ReviewSheet['rule'] {
  const text = textOfRule(shape);
  const hash = createHash('sha256').update(text).digest('hex');
  return { text, known: hash === RULES[shape.formatVersion] };
}

const money = ({ amountMinor, currency }: z.infer<typeof Price>) => ({ amountMinor, currency });
const rank = (file: ReviewFile, id: string) =>
  createHash('sha256').update(`${file.shape.id}\n${id}`).digest('hex');

export function pairView(file: ReviewFile, answers: Answers, pair: FilePair): ReviewPair {
  const { id, query, market, identity, headline } = pair;
  const { brand, model = null, mpn = null, gtin = null, condition, packQuantity } = identity;
  const mustHave = Object.entries(identity.mustHave).map(([name, value]) => ({
    name,
    value,
    anyValue: pair.leftOpen.includes(name),
  }));
  const readOf = (of: { readonly read?: unknown }) =>
    file.shape.formatVersion === 5 ? null : readView(of.read);
  const listing = (l: FileListing): ReviewListing => ({
    id: l.id,
    store: l.store,
    url: l.url,
    title: l.title,
    relation: relationOf(answers, l.id),
    note: noteOf(answers, 'listing_note', l.id),
    prices: pricesShown(answers, l)
      ? l.offers.map((o) => ({
          id: o.id,
          price: money(o.price),
          observedAt: o.observedAt,
          read: readOf(o),
          answer: verdictOf(answers, 'price', o.id),
        }))
      : null,
  });
  return {
    id,
    query,
    market,
    identity: { brand, model, mpn, gtin, mustHave, condition, packQuantity },
    // The file puts the listings called exact first.
    listings: pair.listings
      .map((l) => ({ l, at: rank(file, l.id) }))
      .sort((a, b) => (a.at < b.at ? -1 : 1))
      .map(({ l }) => listing(l)),
    bestOffer: bestOfferOf(answers, id),
    note: noteOf(answers, 'pair_note', id),
    headline: !headlineShown(answers, pair)
      ? { state: 'later' }
      : headline === null
        ? { state: 'none' }
        : {
            state: 'shown',
            store: headline.store,
            url: headline.url,
            price: money(headline.price),
            read: readOf(headline),
            answer: verdictOf(answers, 'headline', id),
          },
  };
}

/** `changed`: how many answers were changed after what they open was shown (review-api.ts). */
export function progressOf(
  { shape }: ReviewFile,
  answers: Answers,
  changed: { readonly relations: number; readonly bestOffers: number },
): ReviewProgress {
  const pairs = shape.products;
  const listings = pairs.flatMap((p) => p.listings);
  const prices = listings.filter((l) => pricesShown(answers, l)).flatMap((l) => l.offers);
  const headlines = pairs.filter((p) => p.headline !== null && headlineShown(answers, p));
  const answered = (question: Question, units: readonly { readonly id: string }[]) =>
    units.filter((u) => answers.has(answerKey(question, u.id))).length;
  const [relations, bestOffers] = [answered('relation', listings), answered('best', pairs)];
  const verdicts = (question: 'price' | 'headline', units: readonly { readonly id: string }[]) => {
    const left = units.filter((u) => verdictOf(answers, question, u.id) === 'left').length;
    return { answered: answered(question, units) - left, left, shown: units.length };
  };
  return {
    relations: { answered: relations, total: listings.length, changed: changed.relations },
    bestOffers: { answered: bestOffers, total: pairs.length, changed: changed.bestOffers },
    prices: verdicts('price', prices),
    headlines: verdicts('headline', headlines),
  };
}

/** The labels of a file's JSON, which `readReviewFile` has checked; the rest is not looked at. */
interface RawFile {
  review: { reviewerId: string | null; reviewedAt: string | null };
  products: {
    label: { headlineRight: unknown; bestOffer: unknown; note: unknown };
    listings: {
      label: { relation: unknown; note: unknown };
      offers: { label: { priceCorrect: unknown } }[];
    }[];
  }[];
}

/**
 * The imported JSON with its labels set to `answers`, those held back included, and nothing else
 * changed. A file without a label keeps its `review` as imported. What is left blank is a blank label.
 */
export function withAnswers(
  { raw, shape }: ReviewFile,
  given: Answers,
  review: { readonly reviewerId: string; readonly reviewedAt: string | null },
): unknown {
  const answers = withoutLeft(given);
  const out = JSON.parse(JSON.stringify(raw)) as RawFile;
  if (answers.size > 0) Object.assign(out.review, review);
  shape.products.forEach((pair, i) => {
    const to = out.products[i] as RawFile['products'][number];
    to.label.bestOffer = bestLabel(bestOfferOf(answers, pair.id));
    to.label.headlineRight = verdictOf(answers, 'headline', pair.id);
    to.label.note = noteOf(answers, 'pair_note', pair.id);
    pair.listings.forEach((listing, j) => {
      const row = to.listings[j] as RawFile['products'][number]['listings'][number];
      row.label.relation = relationOf(answers, listing.id);
      row.label.note = noteOf(answers, 'listing_note', listing.id);
      listing.offers.forEach((offer, k) => {
        const price = row.offers[k] as (typeof row.offers)[number];
        price.label.priceCorrect = verdictOf(answers, 'price', offer.id);
      });
    });
  });
  return out;
}

/**
 * The file with no label, no reviewer and nothing its prices were `read` from, which goes when a
 * run's kept answers are deleted: what two imports of one sample have in common.
 */
export function unlabelled(file: ReviewFile): unknown {
  const out = withAnswers(file, new Map(), { reviewerId: '', reviewedAt: null }) as RawFile;
  Object.assign(out.review, { reviewerId: null, reviewedAt: null });
  return JSON.parse(JSON.stringify(out, (key, value) => (key === 'read' ? undefined : value)));
}

/** What `unlabelled` gives, without the text of the rule. */
export function unruled(file: ReviewFile): unknown {
  const out = unlabelled(file) as { review: { rule?: unknown } };
  delete out.review.rule;
  return out;
}

function bestLabel(best: ReviewBestOffer | null) {
  if (best === null || !best.found) return best;
  const { url, decimal, currency } = best;
  const amountMinor = amountOf(decimal, currency);
  return { found: true, url, price: { decimal, currency, amountMinor, refusal: null } };
}
