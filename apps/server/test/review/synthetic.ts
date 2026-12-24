// Invented review files in the shapes evals/search/lib/review.ts reads (format version 5, and 6 by
// `asVersion6`), and a seeded generator. That the two shapes agree is evals/search/test/review-queue.test.ts's to hold.
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ReviewAnswer, SaveReviewAnswer } from '@agentic-dasher/shared';
import { ReviewStore } from '../../src/review/store.ts';

export const T0 = Date.parse('2026-12-02T10:00:00.000Z');
export const sha = (text: string) => createHash('sha256').update(text).digest('hex');

/** A mulberry32 stream. */
export function seeded(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(items: readonly T[]): T => items[int(items.length)] as T;
  const shuffle = <T>(items: readonly T[]): T[] =>
    items
      .map((item) => ({ item, at: next() }))
      .sort((x, y) => x.at - y.at)
      .map(({ item }) => item);
  return { chance: (p: number) => next() < p, int, pick, shuffle };
}
export type Random = ReturnType<typeof seeded>;

export const cad = (amountMinor: number) => ({
  decimal: `${Math.floor(amountMinor / 100)}.${String(amountMinor % 100).padStart(2, '0')}`,
  currency: 'CAD',
  amountMinor,
  refusal: null,
});
export const offer = (id: string, amountMinor = 10_000) => ({
  id,
  price: cad(amountMinor) as Record<string, unknown>,
  observedAt: '2026-12-01T10:00:05.000Z' as string | null,
  label: { priceCorrect: null as string | null },
});
const EXACT = { group: 'exact', apart: null, relation: 'exact', decidedBy: 'rules' };
const OTHER = { group: 'substitute', apart: null, relation: 'other_model', decidedBy: 'model' };
export const shown = (exact: boolean) => ({
  ...(exact ? EXACT : OTHER),
  condition: 'new',
  availability: exact ? 'in' : null,
});
export const listing = (id: string, offers = [offer(`${id}-o`)], exact = true) => ({
  id,
  store: 'a.example',
  url: `https://a.example/p/${id}`,
  title: `Example ${id}`,
  readMethod: 'jsonld',
  shown: shown(exact),
  inIdentitySample: exact,
  label: { relation: null as string | null, note: null as string | null },
  offers,
});
export const pair = (id: string, listings = [listing(`${id}-l1`), listing(`${id}-l2`)]) => ({
  id,
  category: 'example',
  query: 'Example EX-100',
  market: { country: 'CA', currency: 'CAD', language: 'en' },
  identity: {
    brand: 'Example',
    model: 'EX-100',
    mustHave: { capacity: '1 TB', colour: 'black' } as Record<string, string>,
    condition: 'new',
    packQuantity: 1,
  },
  leftOpen: ['colour'],
  firstTrialCompleted: true,
  headline: { store: 'a.example', url: `https://a.example/p/${id}`, price: cad(10_000) } as {
    store: string;
    url: string;
    price: ReturnType<typeof cad>;
  } | null,
  listings,
  label: {
    headlineRight: null as string | null,
    bestOffer: null as unknown,
    note: null as string | null,
  },
});
export const reviewFile = (products = [pair('p1'), pair('p2')], seed = 'run-1') => ({
  formatVersion: 5,
  kind: 'search_review',
  id: 'run-1',
  samples: { identity: 50, price: 50 } as Record<string, unknown>,
  state: sha(`state ${seed}`),
  fingerprint: sha(seed),
  run: {
    startedAt: '2026-12-01T10:00:00.000Z',
    finishedAt: '2026-12-01T12:00:00.000Z',
    split: 'dev',
    productList: 'evals/gold/sets/search-v1/queries.json',
  },
  review: {
    reviewerId: null as string | null,
    reviewedAt: null as string | null,
    rule: 'Open the page.',
    unlistedStores: 'unreviewed',
  },
  products,
});
export type SyntheticFile = ReturnType<typeof reviewFile>;

/** What version 6 says beside a price, whole: every text a shop could have written holds `words`. */
export const readFrom = (words: string) => ({
  kept: true,
  file: `pages/${words}.json.gz`,
  reproduced: true,
  variant: `variant ${words}` as string | null,
  priceFrom: 'shown',
  answers: [
    {
      place: 3,
      url: `https://a.example/${words}`,
      status: 200,
      contentType: 'text/x-kept',
      at: '2026-12-01T10:00:04.444Z',
      cartCurrency: 'CAD' as string | null,
    },
  ],
  excerpts: [{ answer: 0, kind: 'source', text: `"price":"100.00" ${words}` }],
  inVisibleText: true as boolean | null,
});
/**
 * The file as version 6 writes it, changed in place: each price says whether it was drawn for the
 * price sample, and it and the headline say what they were read from.
 */
export function asVersion6(
  file: SyntheticFile,
  drawn: (id: string) => boolean,
  words: (id: string) => string = (id) => id,
): SyntheticFile {
  file.formatVersion = 6;
  // Counts of an earlier labelling: 777 stands nowhere else in a file.
  const counts = { relationsChanged: 777, bestOffersChanged: null, relationsAfterExport: 777 };
  Object.assign(file.review, counts);
  for (const p of file.products) {
    if (p.headline !== null) Object.assign(p.headline, { read: readFrom(words(p.id)) });
    for (const o of p.listings.flatMap((l) => l.offers)) {
      Object.assign(o, { inPriceSample: drawn(o.id), read: readFrom(words(o.id)) });
    }
  }
  return file;
}

export const best = (decimal = '99.50', currency = 'CAD') =>
  ({ found: true, url: 'https://z.example/p', decimal, currency }) as Extract<
    ReviewAnswer,
    { question: 'best' }
  >['value'];
/** A save, `was` blank unless given. */
export const save = (question: string, id: string, value: unknown, was: unknown = null) =>
  ({ question, id, value, was }) as SaveReviewAnswer;

/** A store in a folder of its own, whose clock moves one second at each reading. */
export function tempStore() {
  const dataDir = mkdtempSync(join(tmpdir(), 'dasher-review-'));
  let ticks = 0;
  const now = () => T0 + 1_000 * ticks++;
  const open = () => new ReviewStore({ dataDir, now });
  const dirOf = (id: string) => join(dataDir, 'review', id);
  return {
    dataDir,
    open,
    dirOf,
    log: (id: string) => join(dirOf(id), 'labels.jsonl'),
    close: () => rmSync(dataDir, { recursive: true, force: true }),
  };
}
