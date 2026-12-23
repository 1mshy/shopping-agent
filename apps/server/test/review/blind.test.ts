// The reason the queue exists: a person who labels must not be able to tell which listings the engine
// called exact. Held as one property over two files that differ in nothing else (twins.ts says in
// what): whatever is asked of the store, in whatever order, both give the same text back, byte for
// byte. blind-http.test.ts holds the same of what the routes answer.
import { describe, expect, it, vi } from 'vitest';
import type { ReviewStore } from '../../src/review/store.ts';
import { listing, pair, reviewFile, type SyntheticFile, save, tempStore } from './synthetic.ts';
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
    const seen = { differed: 0, prices: 0, headlines: 0, refused: 0 };
    for (let seed = 0; seed < 80; seed++) {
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
      } finally {
        a.close();
        b.close();
      }
    }
    // The walks reach what is held back, on both sides of it.
    expect(seen.differed).toBeGreaterThan(30);
    expect(seen.prices).toBeGreaterThan(50);
    expect(seen.headlines).toBeGreaterThan(10);
    expect(seen.refused).toBeGreaterThan(100);
  });

  it('names no field of the engine, and no size of a sample', () => {
    const store = tempStore();
    try {
      const file = reviewFile();
      store.open().import('l1', file);
      const text = JSON.stringify([
        store.open().list(),
        store.open().sheet(file.fingerprint.slice(0, 16)),
      ]);
      for (const word of [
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
