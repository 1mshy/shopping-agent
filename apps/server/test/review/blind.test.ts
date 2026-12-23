// The reason the queue exists: a person who labels must not be able to tell which listings the engine
// called exact. Held as one property over two files that differ in nothing else: whatever is asked of
// the store, in whatever order, both give the same text back, byte for byte.
//
// What differs between the twins is all the format says of the engine's decision: `shown`,
// `inIdentitySample`, the order of the listings, whether a listing has a price question (one
// without is there because it was called exact) and what the headline is, if there is one. The last
// two are shown in the end, so the walk leaves open, in every pair where they differ, an answer that
// they wait for. Every second pair of twins is of format version 6: which prices were drawn for the
// price sample differs, and what each was read from does too, since the sheet shows neither.
import { describe, expect, it, vi } from 'vitest';
import type { ReviewStore } from '../../src/review/store.ts';
import {
  asVersion6,
  best,
  cad,
  listing,
  offer,
  pair,
  type Random,
  reviewFile,
  type SyntheticFile,
  save,
  seeded,
  shown,
  tempStore,
} from './synthetic.ts';

// These walks save thousands of answers, and waiting for the disk is most of their time.
// apps/server/test/review/store.test.ts runs with the real one.
vi.mock('node:fs', async (original) => ({
  ...(await original<typeof import('node:fs')>()),
  fsyncSync: () => {},
}));

const RELATIONS = ['exact', 'variant', 'other_model', 'unknown', null];
const VERDICTS = ['yes', 'no', 'unclear', null];
const NOTES = ['a note', 'another', null];

type Ask = { question: string; id: string; values: readonly unknown[] };

/** Two files, the questions a walk may answer, and those it must leave open. */
function twins(random: Random, version: 5 | 6) {
  const products = Array.from({ length: 1 + random.int(4) }, (_, p) =>
    pair(
      `p${p}`,
      Array.from({ length: random.int(6) }, (_, l) =>
        listing(
          `p${p}-l${l}`,
          Array.from({ length: random.int(3) }, (_, o) => offer(`p${p}-l${l}-o${o}`, 10_000 + o)),
        ),
      ),
    ),
  );
  const one = reviewFile(products);
  const two = structuredClone(one);
  const open = new Set<string>();
  for (const [i, p] of one.products.entries()) {
    const other = two.products[i] as (typeof two.products)[number];
    if (random.chance(0.6)) {
      // Something shown later differs: which listings have a price question, and the headline.
      const keep = random.pick([`best ${p.id}`, ...p.listings.map((l) => `relation ${l.id}`)]);
      open.add(keep);
      for (const [j, l] of p.listings.entries()) {
        if (`relation ${l.id}` !== keep && random.chance(0.6)) continue;
        open.add(`relation ${l.id}`);
        const twin = other.listings[j] as (typeof other.listings)[number];
        const side = random.pick([l, twin]);
        side.offers = side.offers.length > 0 ? [] : [offer(`${l.id}-new`, 12_345)];
      }
      const heads = [null, { store: 'b.example', url: 'https://b.example/', price: cad(5) }];
      if (random.chance(0.7)) random.pick([p, other]).headline = random.pick(heads);
    } else if (random.chance(0.3)) {
      p.headline = null;
      other.headline = null;
    }
    for (const side of [p, other]) {
      for (const l of side.listings) {
        const exact = random.chance(0.5);
        l.shown = shown(exact);
        l.inIdentitySample = exact;
      }
      const first = (l: { inIdentitySample: boolean }) => (l.inIdentitySample ? 0 : 1);
      side.listings = random.shuffle(side.listings).sort((a, b) => first(a) - first(b));
    }
  }
  if (version === 6) {
    for (const [side, name] of [one, two].map((file, i) => [file, `twin${i}`] as const)) {
      asVersion6(
        side,
        () => random.chance(0.5),
        (id) => `${name} ${id}`,
      );
    }
  }
  return { one, two, open };
}

const asksOf = (file: SyntheticFile): Ask[] =>
  file.products.flatMap((p) => [
    { question: 'best', id: p.id, values: [best(), best('80.00'), { found: false }, null] },
    { question: 'headline', id: p.id, values: VERDICTS },
    { question: 'pair_note', id: p.id, values: NOTES },
    ...p.listings.flatMap((l) => [
      { question: 'relation', id: l.id, values: RELATIONS },
      { question: 'listing_note', id: l.id, values: NOTES },
      ...l.offers.map((o) => ({ question: 'price', id: o.id, values: VERDICTS })),
    ]),
  ]);

const sheetOf = (store: ReviewStore, id: string) => {
  const sheet = store.sheet(id);
  if (!sheet.ok) throw new Error(sheet.message);
  return sheet.value;
};

describe('the blind view', () => {
  it('says the same of two files that differ only in what the engine called exact', {
    timeout: 60_000,
  }, () => {
    const seen = { differed: 0, prices: 0, headlines: 0, refused: 0, reads: 0 };
    for (let seed = 0; seed < 120; seed++) {
      const random = seeded(seed);
      const { one, two, open } = twins(random, seed % 2 === 0 ? 5 : 6);
      const [a, b] = [tempStore(), tempStore()];
      try {
        const id = one.fingerprint.slice(0, 16);
        const same = <T>(what: string, ask: (store: ReviewStore, file: SyntheticFile) => T): T => {
          const [x, y] = [ask(a.open(), one), ask(b.open(), two)];
          expect(JSON.stringify(y), `seed ${seed}: ${what}`).toBe(JSON.stringify(x));
          return x;
        };
        expect(same('import', (s, file) => s.import('l1', file)).ok).toBe(true);
        same('list', (s) => s.list());
        same('sheet', (s) => s.sheet(id));
        const known = [...asksOf(one), ...asksOf(two)].map((x) => [`${x.question} ${x.id}`, x]);
        const all = [...new Map(known as [string, Ask][]).entries()];
        const allowed = all.filter(([key]) => !open.has(key)).map(([, ask]) => ask);
        const held = new Map<string, unknown>();
        for (let step = 0; step < 40; step++) {
          if (allowed.length === 0) break;
          const { question, id: unit, values } = random.pick(allowed);
          // Mostly an answer, so that a walk gets to what is shown last.
          const value = random.chance(0.8) ? values[0] : random.pick(values);
          const key = `${question} ${unit}`;
          const was = random.chance(0.9) ? (held.get(key) ?? null) : random.pick(values);
          const body = save(question, unit, value, was);
          const after = same(`${key} at step ${step}`, (s) => s.save(id, body));
          if (after.ok) held.set(key, value);
          else seen.refused += 1;
          if (step % 8 === 0) same('sheet', (s) => s.sheet(id));
        }
        same('list', (s) => s.list());
        same('sheet', (s) => s.sheet(id));
        if (open.size > 0) seen.differed += 1;
        const { prices, headlines } = sheetOf(a.open(), id).progress;
        seen.prices += prices.shown;
        seen.headlines += headlines.shown;
        if (one.formatVersion === 6) seen.reads += prices.shown;
      } finally {
        a.close();
        b.close();
      }
    }
    // The walks reach what is held back, on both sides of it.
    expect(seen.differed).toBeGreaterThan(30);
    expect(seen.prices).toBeGreaterThan(50);
    expect(seen.reads).toBeGreaterThan(20);
    expect(seen.headlines).toBeGreaterThan(10);
    expect(seen.refused).toBeGreaterThan(100);
  });

  it('names no field of the engine, no size of a sample, and nothing a price was read from', () => {
    const store = tempStore();
    try {
      const file = asVersion6(reviewFile(), (id) => id === 'p1-l1-o');
      const id = file.fingerprint.slice(0, 16);
      const said: unknown[] = [store.open().import('l1', file), store.open().list()];
      const answer = (question: string, unit: string, value: unknown) =>
        said.push(store.open().save(id, save(question, unit, value)), store.open().sheet(id));
      // To the end, so that every price and headline is shown.
      for (const p of file.products) {
        answer('best', p.id, best());
        for (const l of p.listings) {
          answer('relation', l.id, 'exact');
          for (const o of l.offers) answer('price', o.id, 'yes');
        }
        answer('headline', p.id, 'yes');
      }
      expect(sheetOf(store.open(), id).progress).toMatchObject({
        prices: { answered: 4, shown: 4 },
        headlines: { answered: 2, shown: 2 },
      });
      const text = JSON.stringify(said);
      for (const word of [
        'inPriceSample',
        '"read"',
        'excerpts',
        'reproduced',
        'pages/',
        '100.00',
        'variant p',
        'shown":{',
        'inIdentitySample',
        'decidedBy',
        'readMethod',
        'firstTrialCompleted',
        'samples',
        'rule',
        'jsonld',
        file.state,
      ]) {
        expect(text).not.toContain(word);
      }
    } finally {
      store.close();
    }
  });

  it('shows a price with its relation, and the headline with the last answer it waits for', () => {
    const store = tempStore();
    try {
      const file = reviewFile([pair('p1', [listing('l1', []), listing('l2')])]);
      const id = file.fingerprint.slice(0, 16);
      store.open().import('l1', file);
      const now = () => {
        const { pairs, progress } = sheetOf(store.open(), id);
        const p = pairs[0];
        const prices = ['l1', 'l2'].map((l) => p?.listings.find((x) => x.id === l)?.prices?.length);
        return [...prices, p?.headline.state, progress.prices.shown, progress.headlines.shown];
      };
      const answer = (question: string, unit: string, value: unknown, was: unknown = null) =>
        store.open().save(id, save(question, unit, value, was)).ok;
      expect(now()).toEqual([undefined, undefined, 'later', 0, 0]);
      expect(answer('price', 'l2-o', 'yes')).toBe(false);
      expect(answer('relation', 'l1', 'exact')).toBe(true);
      expect(now()).toEqual([0, undefined, 'later', 0, 0]);
      expect(answer('best', 'p1', { found: false })).toBe(true);
      expect(now()).toEqual([0, undefined, 'later', 0, 0]);
      expect(answer('headline', 'p1', 'yes')).toBe(false);
      expect(answer('relation', 'l2', 'unknown')).toBe(true);
      expect(now()).toEqual([0, 1, 'shown', 1, 1]);
      expect(answer('price', 'l2-o', 'yes')).toBe(true);
      expect(answer('headline', 'p1', 'yes')).toBe(true);
      // An undo holds them back again; the answers under them are kept.
      expect(answer('relation', 'l2', null, 'unknown')).toBe(true);
      expect(now()).toEqual([0, undefined, 'later', 0, 0]);
      expect(answer('relation', 'l2', 'exact')).toBe(true);
      const p = sheetOf(store.open(), id).pairs[0];
      expect(p?.headline).toMatchObject({ state: 'shown', answer: 'yes' });
      expect(p?.listings.find((l) => l.id === 'l2')?.prices).toMatchObject([{ answer: 'yes' }]);
    } finally {
      store.close();
    }
  });

  it('refuses a question held back in the words of one that does not exist', () => {
    const store = tempStore();
    try {
      const file = reviewFile();
      const id = file.fingerprint.slice(0, 16);
      store.open().import('l1', file);
      const ask = (question: string, unit: string) =>
        store.open().save(id, save(question, unit, 'yes'));
      expect(ask('price', 'p1-l1-o')).toEqual(ask('price', 'nothing'));
      expect(ask('headline', 'p1')).toEqual(ask('headline', 'nothing'));
    } finally {
      store.close();
    }
  });
});
