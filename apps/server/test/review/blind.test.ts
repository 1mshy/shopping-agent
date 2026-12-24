// The reason the queue exists: a person who labels must not be able to tell which listings the engine
// called exact. Held as one property over two files that differ in nothing else (twins.ts says in
// what): whatever is asked of the store, in whatever order, both give the same text back, byte for
// byte. blind-http.test.ts holds the same of what the routes answer.
import { describe, expect, it, vi } from 'vitest';
import type { ReviewStore } from '../../src/review/store.ts';
import {
  asVersion6,
  best,
  listing,
  offer,
  pair,
  reviewFile,
  type SyntheticFile,
  save,
  seeded,
  tempStore,
} from './synthetic.ts';
import { walkOf } from './twins.ts';

// These walks save thousands of answers, and waiting for the disk is most of their time.
// apps/server/test/review/store.test.ts runs with the real one.
vi.mock('node:fs', async (original) => ({
  ...(await original<typeof import('node:fs')>()),
  fsyncSync: () => {},
}));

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
      const { one, two, differs, next } = walkOf(seed);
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
        for (let step = 0; step < 40; step++) {
          const asked = next();
          if (asked === null) break;
          const after = same(`${asked.key} at step ${step}`, (s) => s.save(id, asked.body));
          if (after.ok) asked.taken();
          else seen.refused += 1;
          if (step % 8 === 0) same('sheet', (s) => s.sheet(id));
        }
        same('list', (s) => s.list());
        same('sheet', (s) => s.sheet(id));
        if (differs) seen.differed += 1;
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

  it('says what a price was read from with that price, and what the headline was with it', () => {
    const seen = { withheld: 0, hidden: 0, headlines: 0 };
    for (let seed = 0; seed < 40; seed++) {
      const random = seeded(1_000 + seed);
      const listings = (p: string) =>
        [1, 2, 3].map((l) =>
          listing(
            `${p}-l${l}`,
            Array.from({ length: random.int(3) }, (_, o) => offer(`${p}-l${l}-o${o}`)),
          ),
        );
      // Every text of a read holds its unit's own mark, and no other text of the file does.
      const mark = (id: string) => `mark.${id}.`;
      const file = asVersion6(
        reviewFile(['p1', 'p2'].map((p) => pair(p, listings(p)))),
        () => random.chance(0.5),
        mark,
      );
      const units = file.products.flatMap((p) => [
        p.id,
        ...p.listings.flatMap((l) => l.offers.map((o) => o.id)),
      ]);
      const marksIn = (said: unknown) => {
        const text = JSON.stringify(said);
        return units.filter((id) => text.includes(mark(id)));
      };
      const store = tempStore();
      try {
        const id = file.fingerprint.slice(0, 16);
        expect(marksIn([store.open().import('l1', file), store.open().list()])).toEqual([]);
        expect(marksIn(store.open().sheet(id))).toEqual([]);
        const given = new Map<string, unknown>();
        const due = (p: (typeof file.products)[number]) => [
          ...(given.has(p.id) && p.listings.every((l) => given.has(l.id)) ? [p.id] : []),
          ...p.listings.flatMap((l) => (given.has(l.id) ? l.offers.map((o) => o.id) : [])),
        ];
        for (let step = 0; step < 24; step++) {
          const p = random.pick(file.products);
          const unit = random.pick([p.id, ...p.listings.map((l) => l.id)]);
          const was = given.get(unit) ?? null;
          // Now and then taken back: then what it opened is held back again.
          const value =
            was !== null && random.chance(0.3) ? null : unit === p.id ? { found: false } : 'exact';
          const question = unit === p.id ? 'best' : 'relation';
          const saved = store.open().save(id, save(question, unit, value, was));
          if (value === null) given.delete(unit);
          else given.set(unit, value);
          expect(marksIn(saved), `seed ${seed} step ${step}`).toEqual(due(p));
          const all = file.products.flatMap(due);
          expect(marksIn(store.open().sheet(id))).toEqual(all);
          expect(marksIn(store.open().list())).toEqual([]);
          // One held back is refused without a word of it.
          for (const offer of p.listings.flatMap((l) => (given.has(l.id) ? [] : l.offers))) {
            expect(marksIn(store.open().save(id, save('price', offer.id, 'yes')))).toEqual([]);
            seen.withheld += 1;
          }
          if (value === null) seen.hidden += 1;
          if (due(p).includes(p.id)) seen.headlines += 1;
        }
      } finally {
        store.close();
      }
    }
    for (const [what, times] of Object.entries(seen))
      expect([what, times > 30]).toEqual([what, true]);
  });

  it('gives of a read what a person judges by, for a price that was not drawn as for one that was', () => {
    const store = tempStore();
    try {
      const file = asVersion6(reviewFile([pair('p1')]), (id) => id === 'p1-l1-o');
      const id = file.fingerprint.slice(0, 16);
      store.open().import('l1', file);
      for (const l of ['p1-l1', 'p1-l2']) store.open().save(id, save('relation', l, 'exact'));
      store.open().save(id, save('best', 'p1', best()));
      const read = (words: string) => ({
        state: 'kept',
        file: `pages/${words}.json.gz`,
        reproduced: true,
        variant: `variant ${words}`,
        priceFrom: 'shown',
        answers: [
          { place: 3, url: `https://a.example/${words}`, status: 200, cartCurrency: 'CAD' },
        ],
        excerpts: [{ answer: 0, kind: 'source', text: `"price":"100.00" ${words}` }],
        inVisibleText: true,
      });
      const [p] = sheetOf(store.open(), id).pairs;
      expect(p?.headline).toMatchObject({ read: read('p1') });
      const reads = p?.listings.flatMap((l) => (l.prices ?? []).map((o) => [o.id, o.read]));
      expect(new Map(reads as [string, unknown][])).toEqual(
        new Map(['p1-l1-o', 'p1-l2-o'].map((o) => [o, read(o)])),
      );
    } finally {
      store.close();
    }
  });

  it('names no field of the engine, no size of a sample and no part of a read it does not show', () => {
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
        'contentType',
        'text/x-kept',
        '04.444Z',
        'shown":{',
        'inIdentitySample',
        'decidedBy',
        'readMethod',
        'firstTrialCompleted',
        'samples',
        '777',
        'jsonld',
        file.state,
      ]) {
        expect(text).not.toContain(word);
      }
      // The rule is the file's, the same for every listing: said once, with the sheet.
      const { rule, pairs, ...entry } = sheetOf(store.open(), id);
      expect(rule).toEqual({ text: file.review.rule, known: false });
      expect(JSON.stringify([entry, pairs, store.open().list()])).not.toContain('rule');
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
