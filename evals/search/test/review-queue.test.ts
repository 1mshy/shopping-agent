// The contract between this eval's review file and the app's review queue (apps/server/src/review).
// The server cannot import the eval's schema, because its image holds no evals, so a change of the
// format has to fail here and not after a person's hours of work.
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SaveReviewAnswer } from '@agentic-dasher/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REVIEW_FILE_VERSIONS } from '../../../apps/server/src/review/file.ts';
import { ReviewStore } from '../../../apps/server/src/review/store.ts';
import { call, harness, setUp } from '../../../apps/server/test/auth/harness.ts';
import { reviewApp } from '../../../apps/server/test/review/http.ts';
import { seededRandom } from '../../gold/lib/seeded.ts';
import { EXCERPT_KINDS, PRICE_FROM } from '../lib/excerpt.ts';
import { readReview } from '../lib/files.ts';
import type { ShownRow } from '../lib/record.ts';
import {
  buildReview,
  type PriceRead,
  REVIEW_RULE,
  REVIEW_VERSION,
  rescoreReview,
  type SampleSizes,
  type SearchReviewFile,
  sampleOf,
  UNREAD_VERSION,
} from '../lib/review.ts';
import type { SearchQuery } from '../lib/set.ts';
import { keptRun } from './kept-run.ts';
import { RULE_5 } from './rule-5.ts';
import { record, row } from './synthetic.ts';

// These walks save thousands of answers, and waiting for the disk is most of their time.
// apps/server/test/review/store.test.ts runs with the real one.
vi.mock('node:fs', async (original) => ({
  ...(await original<typeof import('node:fs')>()),
  fsyncSync: () => {},
}));

const PRODUCTS = ['example-p001', 'example-p002', 'example-p003'];
const queries: SearchQuery[] = PRODUCTS.map((productId) => ({
  id: `${productId}.ca`,
  productId,
  identityFrom: productId,
  category: 'example',
  split: 'dev',
  market: { country: 'CA', currency: 'CAD', language: 'en' },
  home: true,
  query: 'Example EX-100',
  identity: {
    brand: 'Example',
    model: 'EX-100',
    mustHave: { colour: 'black' },
    condition: 'new',
    packQuantity: 1,
  },
  leftOpen: ['colour'],
}));

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'review-queue-test-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

let ticks = 0;
const now = () => Date.parse('2026-12-02T10:00:00.000Z') + 1_000 * ticks++;
const open = (dataDir = dir) => new ReviewStore({ dataDir, now });

/** A run of three pairs; `exact` says which rows the engine calls exact, `priced` which have a price. */
function runOf(
  exact: (product: number, listing: number) => boolean,
  sizes?: SampleSizes,
  priced: (product: number, listing: number) => boolean = () => true,
) {
  const other = { relation: 'other_model', group: 'substitute' } as const;
  const searches = PRODUCTS.map((query, p) =>
    record({
      query,
      headline: p === 2 ? null : 1,
      rows: Array.from({ length: 5 }, (_, l) =>
        row(l + 1, `s${l}.example`, priced(p, l) ? 10_000 + l : null, {
          ...(exact(p, l) ? {} : other),
          ...(priced(p, l) ? {} : { section: 'unpriced' }),
        } as Partial<ShownRow>),
      ),
    }),
  );
  const sample = sampleOf({ searches, unrecordable: [] }, queries, sizes);
  if (sample === null) throw new Error('no sample');
  return { sample, file: buildReview(sample) };
}

/** The file as the eval wrote it in version 5: without what 6 added, and with the rule of then. */
function asUnread(file: SearchReviewFile, rule: string): unknown {
  const old = JSON.parse(JSON.stringify(file));
  Object.assign(old, { formatVersion: UNREAD_VERSION });
  const { reviewerId, reviewedAt, unlistedStores } = file.review;
  old.review = { reviewerId, reviewedAt, rule, unlistedStores };
  for (const p of old.products) {
    if (p.headline !== null) delete p.headline.read;
    for (const o of p.listings.flatMap((l: { offers: object[] }) => l.offers)) {
      delete o.read;
      delete o.inPriceSample;
    }
  }
  return old;
}

const value = <T>(result: { ok: true; value: T } | { ok: false; message: string }): T => {
  if (!result.ok) throw new Error(result.message);
  return result.value;
};
/** What the eval reads of the app's download. */
const readBack = (id: string): SearchReviewFile => {
  const path = join(dir, 'review.json');
  writeFileSync(path, value(open().export(id, { unfinished: true })).json);
  return readReview(path);
};
/** Every label of a file, by the question the app asks for it. */
const labelsOf = (file: SearchReviewFile) =>
  new Map<string, unknown>(
    file.products.flatMap((p) => [
      [`best ${p.id}`, p.label.bestOffer] as const,
      [`headline ${p.id}`, p.label.headlineRight] as const,
      [`pair_note ${p.id}`, p.label.note] as const,
      ...p.listings.flatMap((l) => [
        [`relation ${l.id}`, l.label.relation] as const,
        [`listing_note ${l.id}`, l.label.note] as const,
        ...l.offers.map((o) => [`price ${o.id}`, o.label.priceCorrect] as const),
      ]),
    ]),
  );
const VALUES: Record<string, readonly unknown[]> = {
  relation: [
    'exact',
    'variant',
    'bundle',
    'accessory_or_part',
    'other_model',
    'other_line',
    'unknown',
  ],
  price: ['yes', 'no', 'unclear'],
  headline: ['yes', 'no', 'unclear'],
  best: [
    { found: false },
    { found: true, url: 'https://z.example/p', decimal: '99.5', currency: 'CAD' },
    { found: true, url: 'https://z.example/q', decimal: '120', currency: 'CAD' },
  ],
  listing_note: ['a note', 'another'],
  pair_note: ['a "note"\nof two lines \u2028 é'],
};
/** An answer as the file writes it. */
const inFile = (answer: unknown) => {
  if (typeof answer !== 'object' || answer === null || !('decimal' in answer)) return answer;
  const { url, decimal, currency } = answer as { url: string; decimal: string; currency: string };
  const amountMinor = decimal === '120' ? 12_000 : 9_950;
  return { found: true, url, price: { decimal, currency, amountMinor, refusal: null } };
};
const saveOf = (key: string, answer: unknown, was: unknown) => {
  const [question, id] = key.split(' ');
  return { question, id, value: answer, was } as SaveReviewAnswer;
};
/** What the app shows of a price's `read`: all of it but when an answer came and its type. */
const shownOf = (read: PriceRead) => {
  if (!read.kept) return { state: 'not_kept', why: read.why };
  const { kept: _, answers, ...rest } = read;
  const seen = answers.map(({ at: _at, contentType: _type, ...answer }) => answer);
  return { state: 'kept', ...rest, answers: seen };
};
const offersOf = (file: SearchReviewFile) =>
  file.products.flatMap((p) => p.listings.flatMap((l) => l.offers));

const GATES = ['price_correctness', 'identity_precision', 'best_offer_recall'];

describe('what a price was read from', () => {
  it('is taken in every shape this eval writes, and shown as the file says it', {
    timeout: 60_000,
  }, async () => {
    const { made } = await keptRun(dir);
    const seen = new Set<string>();
    for (const sizes of [
      { identity: 1, price: 1 },
      { identity: 3, price: 5 },
      { identity: 'all', price: 'all' },
    ] as const) {
      const file = made(sizes);
      rmSync(join(dir, 'review'), { recursive: true, force: true });
      const { id } = value(open().import('l1', JSON.parse(JSON.stringify(file)))).entry;
      const put = (key: string, answer: unknown) =>
        value(open().save(id, saveOf(key, answer, null)));
      for (const p of file.products) {
        put(`best ${p.id}`, { found: false });
        for (const l of p.listings) put(`relation ${l.id}`, 'exact');
      }
      const { pairs } = value(open().sheet(id));
      const shown = new Map<string, unknown>(
        pairs.flatMap((p) => [
          [p.id, p.headline.state === 'shown' ? p.headline.read : p.headline.state] as const,
          ...p.listings.flatMap((l) => (l.prices ?? []).map((o) => [o.id, o.read] as const)),
        ]),
      );
      const reads = [
        ...file.products.map((p) => [p.id, p.headline?.read] as const),
        ...offersOf(file).map((o) => [o.id, o.read] as const),
      ];
      expect(shown).toEqual(
        new Map(reads.map(([unit, read]) => [unit, read === undefined ? 'none' : shownOf(read)])),
      );
      // The file goes back as it came, but for its labels.
      const back = readBack(id);
      expect(offersOf(back).map((o) => o.read)).toEqual(offersOf(file).map((o) => o.read));
      expect(back.products.map((p) => p.headline)).toEqual(file.products.map((p) => p.headline));

      for (const o of offersOf(file)) if (!o.inPriceSample) seen.add('a price never drawn');
      for (const { headline } of file.products)
        if (headline) seen.add(`headline ${headline.read.kept}`);
      for (const { read } of offersOf(file)) {
        if (!read.kept) {
          seen.add(read.why);
          continue;
        }
        seen.add(read.priceFrom).add(`visible ${read.inVisibleText}`);
        seen.add(`reproduced ${read.reproduced}`).add(`variant ${read.variant !== null}`);
        seen.add(`${Math.min(read.answers.length, 2)} answers`);
        for (const a of read.answers) seen.add(`status ${a.status}`).add(`cart ${a.cartCurrency}`);
        for (const e of read.excerpts) seen.add(e.kind);
      }
    }
    // Not vacuous: the shapes are all there. That each comes of its cause is kept-run.ts's to say.
    expect([...seen].sort()).toEqual(
      [
        ...['a price never drawn', 'headline true', 'headline false'],
        ...['the run has no answers of this search', 'no answers were kept for this price'],
        ...[...PRICE_FROM, ...EXCERPT_KINDS],
        ...['visible true', 'visible false', 'visible null'],
        ...['reproduced true', 'reproduced false', 'variant true', 'variant false'],
        ...['0 answers', '1 answers', '2 answers', 'status 200', 'status 404'],
        ...['cart CAD', 'cart null'],
      ].sort(),
    );
  });

  it('is refused at the import when the app could not show it, by the name of its price', async () => {
    const { made } = await keptRun(dir);
    const whole = made({ identity: 'all', price: 'all' });
    const first = whole.products.find((p) => p.headline?.read.kept);
    const one = offersOf(whole).find(({ read }) => read.kept && read.excerpts.length > 1);
    if (first === undefined || one === undefined) throw new Error('nothing kept');
    type Loose = Record<string, unknown>;
    const bad: [string, (read: Loose) => unknown][] = [
      ['null', () => null],
      ['a text', () => 'a page'],
      ['kept, and nothing of it', () => ({ kept: true })],
      ['not kept, without a reason', () => ({ kept: false })],
      ['another place of the price', (r) => ({ ...r, priceFrom: 'elsewhere' })],
      ['another kind of piece', (r) => ({ ...r, excerpts: [{ answer: 0, kind: 'a', text: '' }] })],
      ['a word for whether it was seen', (r) => ({ ...r, inVisibleText: 'no' })],
      [
        'a place that is none',
        (r) => ({ ...r, answers: [{ ...(r.answers as Loose[])[0], place: -1 }] }),
      ],
      // What the app does not show of an answer, but this eval always writes.
      ...['at', 'contentType', 'cartCurrency'].map((name): [string, (read: Loose) => unknown] => [
        `an answer without ${name}`,
        (r) => {
          const [{ [name]: _, ...answer } = {}, ...others] = r.answers as Loose[];
          return { ...r, answers: [answer, ...others] };
        },
      ]),
      [
        'an answer at no time',
        (r) => ({ ...r, answers: (r.answers as Loose[]).map((a) => ({ ...a, at: 'then' })) }),
      ],
      // A field more, at each level.
      ['a field more', (r) => ({ ...r, group: 'exact' })],
      ['not kept, with a field more', () => ({ kept: false, why: 'lost', file: 'x' })],
      ...['answers', 'excerpts'].map((name): [string, (read: Loose) => unknown] => [
        `a field more in the ${name}`,
        (r) => ({ ...r, [name]: (r[name] as Loose[]).map((x) => ({ ...x, more: 1 })) }),
      ]),
      ...['file', 'reproduced', 'variant', 'priceFrom', 'answers', 'excerpts', 'inVisibleText'].map(
        (name): [string, (read: Loose) => unknown] => [
          `without ${name}`,
          (r) => Object.fromEntries(Object.entries(r).filter(([key]) => key !== name)),
        ],
      ),
    ];
    const path = join(dir, 'made.json');
    for (const [name, change] of bad) {
      for (const where of ['headline', 'price'] as const) {
        const file = structuredClone(whole);
        const of =
          where === 'headline'
            ? file.products.find((p) => p.id === first.id)?.headline
            : offersOf(file).find((o) => o.id === one.id);
        if (!of) throw new Error('not there');
        Object.assign(of, { read: change(of.read as Loose) });
        const got = open().import('l1', JSON.parse(JSON.stringify(file)));
        expect([name, where, got.ok ? 'taken' : got.code]).toEqual([name, where, 'invalid']);
        expect(got.ok ? '' : got.message, name).toContain(
          `${where === 'headline' ? `the headline of ${first.id}` : `the price ${one.id}`} is without a valid read`,
        );
        // This eval would refuse its labels too.
        writeFileSync(path, JSON.stringify(file));
        expect(() => readReview(path), name).toThrow('not valid');
      }
    }
    // Which answer a piece is from is not the eval's to check, and the page could not say.
    const astray = structuredClone(whole);
    for (const { read } of offersOf(astray))
      if (read.kept) for (const e of read.excerpts) e.answer = 99;
    expect(open().import('l1', astray).ok).toBe(false);
    for (const count of [-1, 1.5, 'one']) {
      const file = { ...whole, review: { ...whole.review, relationsChanged: count } };
      writeFileSync(path, JSON.stringify(file));
      expect(() => readReview(path)).toThrow('not valid');
      const got = open().import('l1', file);
      expect(got.ok ? 'taken' : got.message).toContain('without a valid relationsChanged');
    }
    expect(open().list()).toEqual({ entries: [], damaged: [], unreadable: [] });
  });

  it('tells nothing of the engine: every reply is the same for two runs that decided otherwise', {
    timeout: 120_000,
  }, async () => {
    const h = harness();
    try {
      const cookie = await setUp(h);
      // The second run calls exact what the first does not, and the other way round.
      const side = async (odd: number) => {
        const folder = join(dir, String(odd));
        const { made } = await keptRun(folder, (i) => i % 2 === odd);
        const file = made({ identity: 'all', price: 'all' });
        let tick = 0;
        const now = () => Date.parse('2026-12-02T10:00:00.000Z') + 1_000 * tick++;
        const app = reviewApp(h, new ReviewStore({ dataDir: folder, now }));
        return { file, app, id: file.fingerprint.slice(0, 16) };
      };
      const [one, two] = [await side(0), await side(1)];
      const order = (file: SearchReviewFile) =>
        file.products.map((p) => p.listings.map((l) => l.id));
      expect(order(two.file)).not.toEqual(order(one.file));
      const same = async (
        method: string,
        path: string,
        body: (file: SearchReviewFile) => unknown = () => undefined,
      ) => {
        const said = [];
        for (const { app, id, file } of [one, two]) {
          const url = `/api/review/files${path.replace('ID', id)}`;
          const res = await call(app, url, { method, body: body(file), cookie });
          // The fingerprint is a hash of the run's whole state, and so is another one.
          const text = (await res.text()).replaceAll(id, 'the id');
          said.push({ status: res.status, headers: [...res.headers].sort(), text });
        }
        expect(said[1], `${method} ${path}`).toEqual(said[0]);
        return said[0]?.text ?? '';
      };
      await same('POST', '', (file) => ({ reviewerId: 'l1', file }));
      const reads = async () => (await same('GET', '/ID')).split('"state":"kept"').length - 1;
      expect(await reads()).toBe(0);
      const kept = (file: SearchReviewFile) => offersOf(file).filter((o) => o.read.kept).length;
      for (const p of one.file.products) {
        const asks: [string, unknown][] = [
          ...p.listings.map((l): [string, unknown] => [`relation ${l.id}`, 'exact']),
          [`best ${p.id}`, { found: false }],
          ...p.listings.flatMap((l) =>
            l.offers.map((o): [string, unknown] => [`price ${o.id}`, 'yes']),
          ),
          [`headline ${p.id}`, 'yes'],
        ];
        for (const [key, answer] of asks) {
          await same('PUT', '/ID/labels', () => saveOf(key, answer, null));
          await reads();
          await same('GET', '');
        }
      }
      // Every one was shown in the end, and that of the one headline that has it.
      expect(await reads()).toBe(kept(one.file) + 1);
    } finally {
      h.dispose();
    }
  });
});

describe('the review queue', () => {
  it('knows the format versions this eval grades, the one it writes among them', () => {
    expect(REVIEW_FILE_VERSIONS).toEqual([UNREAD_VERSION, REVIEW_VERSION]);
  });

  it('has words for the rule of each format', () => {
    // When this fails for the rule in force, the owner or an agent changed it: read the words of
    // apps/web/src/review/words.ts against it first, and only then set the new hash in file.ts.
    const { file } = runOf(() => true);
    const ruleOf = (made: unknown) => {
      rmSync(join(dir, 'review'), { recursive: true, force: true });
      const { id, formatVersion } = value(open().import('l1', made)).entry;
      return [formatVersion, value(open().sheet(id)).rule];
    };
    expect(ruleOf(file)).toEqual([REVIEW_VERSION, { text: REVIEW_RULE, known: true }]);
    expect(ruleOf(asUnread(file, RULE_5))).toEqual([UNREAD_VERSION, { text: RULE_5, known: true }]);
    const changed = REVIEW_RULE.replace('no when', 'unclear when');
    expect(changed).not.toBe(REVIEW_RULE);
    for (const text of [changed, `${REVIEW_RULE} `, RULE_5]) {
      const other = { ...file, review: { ...file.review, rule: text } };
      expect(ruleOf(other)).toEqual([REVIEW_VERSION, { text, known: false }]);
    }
  });

  it('takes a file when this eval grades it: both formats as written, and no mix of the two', () => {
    type Loose = Record<string, unknown>;
    const counts = ['relationsChanged', 'bestOffersChanged', 'relationsAfterExport'];
    const v6 = () => JSON.parse(JSON.stringify(runOf(() => true).file));
    const headlines = (f: { products: { headline: Loose | null }[] }) =>
      f.products.flatMap((p) => (p.headline === null ? [] : [p.headline]));
    const offers = (f: { products: { listings: { offers: Loose[] }[] }[] }) =>
      f.products.flatMap((p) => p.listings).flatMap((l) => l.offers);
    const without = (all: Loose[], ...names: string[]) => {
      for (const one of all) for (const name of names) delete one[name];
    };
    const change = (file: ReturnType<typeof v6>, how: (file: ReturnType<typeof v6>) => void) => {
      how(file);
      return file;
    };
    const v5 = () =>
      change({ ...v6(), formatVersion: UNREAD_VERSION }, (f) => {
        without([f.review], ...counts);
        without(headlines(f), 'read');
        without(offers(f), 'read', 'inPriceSample');
      });
    /** Each with what the refusal names; null for one that is taken. */
    const cases: [string, unknown, RegExp | null][] = [
      ['5 as written', v5(), null],
      ['6 as written', v6(), null],
      ['6 without the counts', change(v6(), (f) => without([f.review], ...counts)), null],
      ['6 called 5', { ...v6(), formatVersion: 5 }, /version 5, but .* has /],
      ['5 called 6', { ...v5(), formatVersion: 6 }, /version 6, but .* without /],
      [
        '5 with inPriceSample alone',
        change(v5(), (f) => {
          for (const o of offers(f)) o.inPriceSample = false;
        }),
        /version 5, but the price l\w+ has inPriceSample/,
      ],
      [
        '6 without read',
        change(v6(), (f) => without(offers(f), 'read')),
        /version 6, but the price l\w+ is without a valid read/,
      ],
      [
        '6 without inPriceSample',
        change(v6(), (f) => without(offers(f), 'inPriceSample')),
        /version 6, but the price l\w+ is without a valid inPriceSample/,
      ],
      // One place alone: the last price, a headline, the counts.
      [
        '6 without inPriceSample on one price',
        change(v6(), (f) => without(offers(f).slice(-1), 'inPriceSample')),
        /without a valid inPriceSample/,
      ],
      [
        '6 with a headline without read',
        change(v6(), (f) => without(headlines(f), 'read')),
        /version 6, but the headline of \S+ is without a valid read/,
      ],
      [
        '5 with a headline with read',
        change(v5(), (f) => {
          for (const h of headlines(f)) h.read = { kept: false, why: 'x' };
        }),
        /version 5, but the headline of \S+ has read/,
      ],
      [
        '5 with a count of the queue',
        change(v5(), (f) => Object.assign(f.review, { relationsChanged: 1 })),
        /version 5, but its review has relationsChanged/,
      ],
      ['5 without its rule', change(v5(), (f) => without([f.review], 'rule')), /has no rule/],
      ['6 without its rule', change(v6(), (f) => without([f.review], 'rule')), /has no rule/],
      [
        '6 with an empty rule',
        change(v6(), (f) => Object.assign(f.review, { rule: '' })),
        /no rule/,
      ],
      [
        '6 with a rule of no text',
        change(v6(), (f) => Object.assign(f.review, { rule: 3 })),
        /no rule/,
      ],
    ];
    for (const [name, file, words] of cases) {
      rmSync(join(dir, 'review'), { recursive: true, force: true });
      const path = join(dir, 'made.json');
      writeFileSync(path, JSON.stringify(file));
      let graded = true;
      try {
        readReview(path);
      } catch {
        graded = false;
      }
      const got = open().import('l1', file);
      expect([name, got.ok, graded]).toEqual([name, words === null, words === null]);
      if (words !== null) expect(got.ok ? '' : got.message, name).toMatch(words);
      if (got.ok) expect(readBack(got.value.entry.id).id).toBe((file as { id: string }).id);
    }
  });

  it('gives each unit the last answer a person gave it, whatever happened between', {
    timeout: 60_000,
  }, () => {
    const seen = { torn: 0, late: 0, undone: 0, heldBack: 0, labelled: 0 };
    for (let seed = 0; seed < 30; seed++) {
      rmSync(join(dir, 'review'), { recursive: true, force: true });
      const random = seededRandom(`queue ${seed}`);
      const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)] as T;
      const sizes = { identity: pick([3, 7, 'all'] as const), price: pick([4, 'all'] as const) };
      const { file, sample } = runOf(
        (p, l) => (p + l + seed) % 2 === 0,
        sizes,
        (p, l) => l === 0 || (p * 3 + l + seed) % 4 !== 0,
      );
      const { id } = value(open().import('l1', JSON.parse(JSON.stringify(file)))).entry;
      const keys = [...labelsOf(file).keys()];
      /** What the person last gave, and each answer before it. */
      const given = new Map<string, unknown[]>();
      const last = (key: string) => given.get(key)?.at(-1) ?? null;
      let tab = open();
      for (let step = 0; step < 80; step++) {
        const key = pick(keys);
        const history = given.get(key) ?? [];
        const event = random();
        if (event < 0.1) {
          // The process died inside a write: what a person was told is stored is before it.
          const line = JSON.stringify({ seq: 1, at: 'x', ...saveOf(key, 'exact', null) });
          appendFileSync(join(dir, 'review', id, 'labels.jsonl'), line.slice(0, 1 + step));
          tab = open();
          seen.torn += 1;
        } else if (event < 0.2) {
          // A second tab that has not seen the last answer.
          const stale = history.at(-2) ?? null;
          const answer = pick(VALUES[key.split(' ')[0] as string] as unknown[]);
          if (stale === last(key) || answer === last(key)) continue;
          expect(open().save(id, saveOf(key, answer, stale)).ok).toBe(false);
          seen.late += 1;
        } else {
          const undo = event < 0.35 && history.length > 0;
          const answer = undo
            ? (history.at(-2) ?? null)
            : pick(VALUES[key.split(' ')[0] as string] as unknown[]);
          const result = tab.save(id, saveOf(key, answer, last(key)));
          if (!result.ok) {
            expect(result.code).toBe('not_found');
            seen.heldBack += 1;
            continue;
          }
          if (undo) seen.undone += 1;
          given.set(key, [...history, answer]);
        }
      }
      const back = readBack(id);
      const want = new Map(keys.map((key) => [key, inFile(last(key))]));
      expect(labelsOf(back), `seed ${seed}`).toEqual(want);
      seen.labelled += [...want.values()].filter((v) => v !== null).length;
      // Nothing but the labels and who made them has changed.
      const cleared = structuredClone(back);
      Object.assign(cleared.review, { reviewerId: null, reviewedAt: null });
      for (const p of cleared.products) {
        p.label = { headlineRight: null, bestOffer: null, note: null };
        for (const l of p.listings) {
          l.label = { relation: null, note: null };
          for (const o of l.offers) o.label.priceCorrect = null;
        }
      }
      expect(cleared).toEqual(file);
      expect(rescoreReview(back, sample).map((f) => f.name)).toEqual(GATES);
    }
    for (const [what, times] of Object.entries(seen)) {
      expect([what, times > 20]).toEqual([what, true]);
    }
  });

  it('labels a file to its end by the sheet alone, and every gate is computed', () => {
    const { file, sample } = runOf((p, l) => l < 2 + p, { identity: 4, price: 6 });
    const { id } = value(open().import('l1', file)).entry;
    const answer = (key: string, given: unknown) =>
      value(open().save(id, saveOf(key, given, null)));
    for (const { id: pair } of value(open().sheet(id)).pairs) {
      const p = () => value(open().sheet(id)).pairs.find((x) => x.id === pair);
      for (const l of p()?.listings ?? []) {
        answer(`relation ${l.id}`, l.store === 's0.example' ? 'exact' : 'variant');
        const now = p()?.listings.find((x) => x.id === l.id);
        for (const o of now?.prices ?? []) answer(`price ${o.id}`, 'yes');
      }
      answer(`best ${pair}`, {
        found: true,
        url: 'https://z.example/',
        decimal: '100',
        currency: 'CAD',
      });
      if (p()?.headline.state === 'shown') answer(`headline ${pair}`, 'yes');
    }
    const { progress } = value(open().sheet(id));
    for (const of of Object.values(progress)) {
      expect(of.answered).toBe('total' in of ? of.total : of.shown);
    }
    const figures = rescoreReview(readBack(id), sample);
    expect(figures.map((f) => [f.name, f.why])).toEqual(GATES.map((name) => [name, undefined]));
    expect(figures.map((f) => f.value ?? f.estimate?.share)).toEqual([
      1,
      sample.identity.chosen.filter((l) => l.row.host === 's0.example').length / 4,
      2 / 3,
    ]);
  });

  it('asks the price of every listing that has one, so that asking says nothing of the engine', () => {
    // As P2-9b's review found: listings in the file for their relation alone are all exact.
    const { file, sample } = runOf(
      (_, l) => l < 3,
      { identity: 9, price: 4 },
      (p, l) => p !== 1 || l !== 1,
    );
    const alone = sample.identity.chosen.filter(
      (l) => !sample.price.chosen.some((o) => o.listing === l),
    );
    expect(alone.length).toBeGreaterThan(2);
    const { id } = value(open().import('l1', file)).entry;
    for (const l of file.products.flatMap((p) => p.listings)) {
      value(open().save(id, saveOf(`relation ${l.id}`, 'exact', null)));
    }
    const asked = value(open().sheet(id)).pairs.flatMap((p) =>
      p.listings.map((l) => [l.store, l.prices?.length]),
    );
    // The one page without a price is all that is told.
    expect(asked.filter(([, prices]) => prices === 0)).toEqual([['s1.example', 0]]);
    expect(asked.filter(([, prices]) => prices === 1)).toHaveLength(asked.length - 1);
  });

  it('shows the same sheet of two runs that differ in which listings are exact', () => {
    const first = (l: number) => l < 1;
    const later = (l: number) => l > 1;
    const sheets = [first, later].map((exact, i) => {
      const { file } = runOf((_, l) => exact(l), { identity: 'all', price: 'all' });
      ticks = 0;
      const store = open(join(dir, String(i)));
      const { id } = value(store.import('l1', file)).entry;
      // The fingerprint is a hash of the run's whole state: another one, and nothing to read in it.
      const text = JSON.stringify(value(store.sheet(id))).replaceAll(id, 'the id');
      return { order: file.products.map((p) => p.listings.map((l) => l.id)), text };
    });
    expect(sheets[0]?.order).not.toEqual(sheets[1]?.order);
    expect(sheets[0]?.text).toBe(sheets[1]?.text);
  });
});
