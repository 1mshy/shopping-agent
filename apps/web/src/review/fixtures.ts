// Test data for the review queue: a sheet of invented pairs, and what the server would answer to a save.
import type {
  ReviewListing,
  ReviewPair,
  ReviewRead,
  ReviewSaved,
  ReviewSheet,
  SaveReviewAnswer,
} from '@agentic-dasher/shared';
import { FakeServer } from '../chat/fixtures.ts';
import type { ReviewDeps } from './deps.ts';

export const FILE = '0123456789abcdef';
export const READ_AT = '2026-12-22T10:00:00.000Z';

type Read = Extract<ReviewRead, { state: 'kept' }>;
/** A page of the shop that states its price once, where a buyer sees it too. */
export const read = (over: Partial<Read> = {}): Read => ({
  state: 'kept',
  file: 'pages/example-p001.ca.1.json.gz',
  reproduced: true,
  variant: '256 GB / Black',
  priceFrom: 'shown',
  answers: [{ place: 0, url: 'https://a.example/p', status: 200, cartCurrency: null }],
  excerpts: [
    { answer: 0, kind: 'source', text: '"sku":"C-1","price":"1299.00"' },
    { answer: 0, kind: 'currency', text: '"priceCurrency":"CAD"' },
    { answer: 0, kind: 'visible', text: 'Example C-1 $1,299.00 In stock' },
  ],
  inVisibleText: true,
  ...over,
});
type Price = NonNullable<ReviewListing['prices']>[number];
export const price = (id: string, over: Partial<Price> = {}): Price => ({
  id,
  price: { amountMinor: 129_900, currency: 'CAD' },
  observedAt: READ_AT,
  read: read(),
  answer: null,
  ...over,
});
export const listing = (id: string, over: Partial<ReviewListing> = {}): ReviewListing => ({
  id,
  store: `${id}.example`,
  url: `https://${id}.example/p`,
  title: `Example ${id}`,
  relation: null,
  note: null,
  prices: null,
  ...over,
});
export const pair = (id: string, over: Partial<ReviewPair> = {}): ReviewPair => ({
  id,
  query: 'example ex-100',
  market: { country: 'CA', currency: 'CAD', language: 'en' },
  identity: {
    brand: 'Example',
    model: 'EX-100',
    mpn: null,
    gtin: null,
    mustHave: [
      { name: 'colour', value: 'black', anyValue: true },
      { name: 'capacity', value: '256 GB', anyValue: false },
    ],
    condition: 'new',
    packQuantity: 1,
  },
  listings: [listing(`${id}-a`), listing(`${id}-b`)],
  bestOffer: null,
  note: null,
  headline: { state: 'later' },
  ...over,
});

/** The counts of these pairs, as the server makes them. */
export function progressOf(pairs: readonly ReviewPair[], changed = 0): ReviewSheet['progress'] {
  const listings = pairs.flatMap((p) => p.listings);
  const prices = listings.flatMap((l) => l.prices ?? []);
  const headlines = pairs.flatMap((p) => (p.headline.state === 'shown' ? [p.headline] : []));
  const given = (values: readonly unknown[]) => values.filter((v) => v !== null).length;
  const verdicts = (units: readonly { readonly answer: string | null }[]) => {
    const left = units.filter((u) => u.answer === 'left').length;
    return { answered: given(units.map((u) => u.answer)) - left, left, shown: units.length };
  };
  return {
    relations: {
      answered: given(listings.map((l) => l.relation)),
      total: listings.length,
      changed,
    },
    bestOffers: { answered: given(pairs.map((p) => p.bestOffer)), total: pairs.length, changed: 0 },
    prices: verdicts(prices),
    headlines: verdicts(headlines),
  };
}

export const sheet = (
  pairs: readonly ReviewPair[] = [pair('p1')],
  over: Partial<ReviewSheet> = {},
): ReviewSheet => ({
  id: FILE,
  formatVersion: 6,
  run: { id: 'dev-1', split: 'dev', startedAt: READ_AT, finishedAt: READ_AT },
  reviewerId: 'l1',
  importedAt: READ_AT,
  reviewedAt: null,
  unfinishedExportAt: null,
  progress: progressOf(pairs),
  rule: { text: 'Open the page.', known: true },
  pairs: [...pairs],
  ...over,
});

/** The prices and the headline a file holds, which its sheet tells only once they are due. */
export interface Behind {
  readonly prices?: Readonly<Record<string, readonly string[]>>;
  readonly headlines?: Readonly<Record<string, boolean>>;
}

/** What the server keeps of a sheet, and how it answers a save (apps/server/src/review). */
export class Queue {
  pairs: ReviewPair[];
  readonly #behind: Behind;

  constructor(pairs: readonly ReviewPair[], behind: Behind = {}) {
    this.pairs = structuredClone([...pairs]);
    this.#behind = behind;
  }

  sheet = (over: Partial<ReviewSheet> = {}): ReviewSheet =>
    structuredClone(sheet(this.pairs, over));

  /** Stores it whatever `was` says, and answers the pair as it then is. */
  store({ question, id, value }: SaveReviewAnswer): ReviewSaved {
    for (const p of this.pairs) {
      for (const l of p.listings) {
        if (question === 'relation' && l.id === id) {
          l.relation = value;
          const held = this.#behind.prices?.[id] ?? [];
          l.prices = value === null ? null : (l.prices ?? held.map((o) => price(o)));
        }
        if (question === 'listing_note' && l.id === id) l.note = value;
        for (const o of l.prices ?? []) if (question === 'price' && o.id === id) o.answer = value;
      }
      if (p.id === id) {
        if (question === 'best') p.bestOffer = value;
        if (question === 'pair_note') p.note = value;
        if (question === 'headline' && p.headline.state === 'shown') p.headline.answer = value;
      }
      const due = p.bestOffer !== null && p.listings.every((l) => l.relation !== null);
      if (!due) p.headline = { state: 'later' };
      else if (p.headline.state === 'later') {
        p.headline = this.#behind.headlines?.[p.id]
          ? {
              state: 'shown',
              store: 'head.example',
              url: 'https://head.example/p',
              price: { amountMinor: 99_900, currency: 'CAD' },
              read: read(),
              answer: null,
            }
          : { state: 'none' };
      }
    }
    return this.saved(id);
  }

  /** The pair that holds this question, as it is. */
  saved(id: string): ReviewSaved {
    const holds = (p: ReviewPair) =>
      p.id === id ||
      p.listings.some((l) => l.id === id || (l.prices ?? []).some((o) => o.id === id));
    const found = this.pairs.find(holds);
    if (found === undefined) throw new Error(`no pair holds ${id}`);
    return structuredClone({
      pair: found,
      progress: progressOf(this.pairs),
      reviewedAt: READ_AT,
    });
  }
}

export function fakeDeps() {
  const server = new FakeServer();
  const files: { name: string; text: string }[] = [];
  const opened: string[] = [];
  const clock = { nowMs: Date.parse('2026-12-23T00:00:00.000Z'), stepMs: 1_000 };
  /** Whether the focus is in the note. */
  const note = { hasFocus: false };
  const deps: ReviewDeps = {
    request: server.deps.request,
    ask: server.deps.ask,
    // Every look at the clock is a second later, unless a test holds it.
    now: () => {
      clock.nowMs += clock.stepMs;
      return clock.nowMs;
    },
    saveFile: (name, text) => files.push({ name, text }),
    openPage: (url) => opened.push(url),
    isWriting: () => note.hasFocus,
  };
  return { server, deps, files, opened, clock, note };
}
