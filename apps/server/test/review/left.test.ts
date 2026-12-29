// A price or a headline left blank on purpose, as the rule of a format 6 file asks for: `left` is kept
// apart from "not answered yet" here, and is a blank label in the file that is given back.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { asVersion6, best, offer, pair, reviewFile, save, tempStore } from './synthetic.ts';

let store: ReturnType<typeof tempStore>;
beforeEach(() => {
  store = tempStore();
});
afterEach(() => store.close());

/** Every call opens the store anew, as after a restart. */
const put = (id: string, question: string, unit: string, value: unknown, was: unknown = null) => {
  const result = store.open().save(id, save(question, unit, value, was));
  return result.ok ? 'ok' : `${result.code}: ${result.message}`;
};
const imported = (file: ReturnType<typeof reviewFile>) => {
  const result = store.open().import('l1', file);
  if (!result.ok) throw new Error(result.message);
  return result.value.entry.id;
};
const sheetOf = (id: string) => {
  const sheet = store.open().sheet(id);
  if (!sheet.ok) throw new Error(sheet.message);
  return sheet.value;
};
const priceOf = (id: string, offerId: string) =>
  sheetOf(id)
    .pairs.flatMap((p) => p.listings.flatMap((l) => l.prices ?? []))
    .find((o) => o.id === offerId)?.answer;
const exported = (id: string, unfinished = true) => {
  const result = store.open().export(id, { unfinished });
  if (!result.ok) return result.code;
  return JSON.parse(result.value.json) as ReturnType<typeof reviewFile>;
};
const lines = (id: string) => readFileSync(store.log(id), 'utf8').split('\n').slice(0, -1).length;

/** One listing with two prices, answered up to those and the headline. */
const ready = (six = true) => {
  const file = reviewFile([pair('p1')]);
  const [first, second] = file.products[0]?.listings ?? [];
  if (first === undefined || second === undefined) throw new Error('no listings');
  first.offers.push(offer('p1-l1-o2', 20_000));
  second.offers = [];
  const id = imported(six ? asVersion6(file, () => true) : file);
  for (const l of ['p1-l1', 'p1-l2']) put(id, 'relation', l, 'exact');
  put(id, 'best', 'p1', best());
  return id;
};
const PRICE_NOTE =
  'invalid: The rule asks for a note where a price is left blank. Write one on this listing first.';
const HEADLINE_NOTE =
  'invalid: The rule asks for a note where a first offer is left blank. Write one on this product first.';

describe('a price that is left blank', () => {
  it('needs a note on its listing, is told from an open one, and goes out as a blank label', () => {
    const id = ready();
    const before = lines(id);
    expect(put(id, 'price', 'p1-l1-o', 'left')).toBe(PRICE_NOTE);
    expect([lines(id), priceOf(id, 'p1-l1-o')]).toEqual([before, null]);
    expect(put(id, 'listing_note', 'p1-l1', 'only product data was read')).toBe('ok');
    expect(put(id, 'price', 'p1-l1-o', 'left')).toBe('ok');
    // The second price of the listing has its note already.
    expect(put(id, 'price', 'p1-l1-o2', 'left')).toBe('ok');
    expect(lines(id)).toBe(before + 3);
    expect(priceOf(id, 'p1-l1-o')).toBe('left');
    expect(sheetOf(id).progress.prices).toEqual({ answered: 0, left: 2, shown: 2 });
    const file = exported(id);
    expect(file).toMatchObject({
      products: [
        {
          listings: [
            {
              label: { note: 'only product data was read' },
              offers: [{ label: { priceCorrect: null } }, { label: { priceCorrect: null } }],
            },
            {},
          ],
        },
      ],
    });
    expect(JSON.stringify(file)).not.toContain('"left"');
  });

  it('keeps the file unfinished, with every other question answered', () => {
    const id = ready();
    put(id, 'listing_note', 'p1-l1', 'why');
    put(id, 'price', 'p1-l1-o', 'left');
    put(id, 'price', 'p1-l1-o2', 'yes');
    put(id, 'headline', 'p1', 'yes');
    expect(exported(id, false)).toBe('unfinished');
    expect(sheetOf(id).unfinishedExportAt).toBeNull();
    exported(id);
    expect(sheetOf(id).unfinishedExportAt).not.toBeNull();
    expect(put(id, 'price', 'p1-l1-o', 'no', 'left')).toBe('ok');
    expect(exported(id, false)).toMatchObject({ id: 'run-1' });
  });

  it('can be answered later, and an answer can be taken back', () => {
    const id = ready();
    put(id, 'listing_note', 'p1-l1', 'why');
    put(id, 'price', 'p1-l1-o', 'left');
    expect(put(id, 'price', 'p1-l1-o', 'yes', 'left')).toBe('ok');
    expect(put(id, 'price', 'p1-l1-o', null, 'yes')).toBe('ok');
    expect(priceOf(id, 'p1-l1-o')).toBeNull();
    expect(put(id, 'price', 'p1-l1-o', 'yes', null)).toBe('ok');
    expect(sheetOf(id).progress.prices).toEqual({ answered: 1, left: 0, shown: 2 });
    // Of a price nothing is counted: it opens nothing.
    expect(sheetOf(id).progress.relations.changed).toBe(0);
  });

  it('is another answer than the one another tab saw', () => {
    const id = ready();
    put(id, 'listing_note', 'p1-l1', 'why');
    put(id, 'price', 'p1-l1-o', 'left');
    expect(put(id, 'price', 'p1-l1-o', 'yes', null)).toMatch(/^conflict/);
    expect(priceOf(id, 'p1-l1-o')).toBe('left');
  });

  it('keeps its listing’s note, also while its relation is taken back', () => {
    const id = ready();
    put(id, 'listing_note', 'p1-l1', 'why');
    put(id, 'price', 'p1-l1-o', 'left');
    const kept =
      'invalid: A price here is left blank, and the rule asks for a note. Answer it or take it back first.';
    for (const blank of [null, '  \n']) {
      expect(put(id, 'listing_note', 'p1-l1', blank, 'why')).toBe(kept);
    }
    expect(put(id, 'listing_note', 'p1-l1', 'another why', 'why')).toBe('ok');
    put(id, 'relation', 'p1-l1', null, 'exact');
    expect(priceOf(id, 'p1-l1-o')).toBeUndefined();
    expect(put(id, 'listing_note', 'p1-l1', null, 'another why')).toBe(kept);
    put(id, 'relation', 'p1-l1', 'variant', null);
    expect(priceOf(id, 'p1-l1-o')).toBe('left');
    // Another listing's note is its own, and this one's goes with its last blank.
    put(id, 'listing_note', 'p1-l2', 'x');
    expect(put(id, 'listing_note', 'p1-l2', null, 'x')).toBe('ok');
    put(id, 'price', 'p1-l1-o', 'yes', 'left');
    expect(put(id, 'listing_note', 'p1-l1', null, 'another why')).toBe('ok');
  });

  it('keeps it for the second price of the listing as for the first', () => {
    const id = ready();
    put(id, 'listing_note', 'p1-l1', 'why');
    put(id, 'price', 'p1-l1-o', 'yes');
    put(id, 'price', 'p1-l1-o2', 'left');
    expect(put(id, 'listing_note', 'p1-l1', null, 'why')).toMatch(/^invalid: A price here is left/);
  });

  it('is no answer in a file of format 5, whose rule leaves none blank', () => {
    const id = ready(false);
    put(id, 'listing_note', 'p1-l1', 'why');
    put(id, 'pair_note', 'p1', 'why');
    const refused =
      'invalid: The rule of this file leaves nothing blank. “Unclear” is the answer for what cannot be told.';
    expect(put(id, 'price', 'p1-l1-o', 'left')).toBe(refused);
    expect(put(id, 'headline', 'p1', 'left')).toBe(refused);
    expect(priceOf(id, 'p1-l1-o')).toBeNull();
  });

  it('is not an answer to another question', () => {
    const id = ready();
    expect(put(id, 'relation', 'p1-l1', 'left', 'exact')).toMatch(/^invalid/);
    expect(put(id, 'best', 'p1', 'left', best())).toMatch(/^invalid/);
  });

  it('is of the answers alone: a note that says just that goes out as it is', () => {
    const id = ready();
    put(id, 'listing_note', 'p1-l1', 'left');
    put(id, 'pair_note', 'p1', 'left');
    put(id, 'price', 'p1-l1-o', 'left');
    expect(exported(id)).toMatchObject({
      products: [
        {
          label: { note: 'left' },
          listings: [
            { label: { note: 'left' }, offers: [{ label: { priceCorrect: null } }, {}] },
            {},
          ],
        },
      ],
    });
    expect(store.open().import('l1', exported(id))).toMatchObject({ ok: true });
  });

  it('lets the labeller’s own unfinished file in again, as the file that is here', () => {
    const id = ready();
    put(id, 'listing_note', 'p1-l1', 'why');
    put(id, 'price', 'p1-l1-o', 'left');
    put(id, 'price', 'p1-l1-o2', 'yes');
    const again = store.open().import('l1', exported(id));
    expect(again).toMatchObject({ ok: true, value: { created: false, entry: { id } } });
    expect(priceOf(id, 'p1-l1-o')).toBe('left');
    // One with an answer there is another file's.
    const other = exported(id);
    if (typeof other === 'string') throw new Error(other);
    for (const l of other.products[0]?.listings ?? []) {
      for (const o of l.offers) o.label.priceCorrect = 'yes';
    }
    expect(store.open().import('l1', other)).toMatchObject({ ok: false, code: 'conflict' });
  });
});

describe('a question that is not asked yet', () => {
  it('is answered as one that does not exist when it is left blank, with a note and without', () => {
    // Asked for a note first, the labeller would learn which listing has a price question.
    const id = imported(asVersion6(reviewFile([pair('p1')]), () => true));
    const left = (question: string, unit: string) => put(id, question, unit, 'left');
    const early = () => [
      left('price', 'p1-l1-o'),
      left('price', 'p1-l2-o'),
      left('headline', 'p1'),
    ];
    const none = left('price', 'no-such-price');
    expect(none).toMatch(/^not_found/);
    expect(left('headline', 'no-such-pair')).toBe(none);
    expect(early()).toEqual([none, none, none]);
    for (const l of ['p1-l1', 'p1-l2']) put(id, 'listing_note', l, 'why');
    put(id, 'pair_note', 'p1', 'why');
    expect(early()).toEqual([none, none, none]);
    // They are there: each is asked once what comes before it is answered.
    for (const l of ['p1-l1', 'p1-l2']) put(id, 'relation', l, 'exact');
    put(id, 'best', 'p1', best());
    expect(early()).toEqual(['ok', 'ok', 'ok']);
  });
});

describe('a headline that is left blank', () => {
  it('needs a note on its product, which then stays', () => {
    const id = ready();
    put(id, 'listing_note', 'p1-l1', 'of the listing');
    expect(put(id, 'headline', 'p1', 'left')).toBe(HEADLINE_NOTE);
    put(id, 'pair_note', 'p1', 'why');
    expect(put(id, 'headline', 'p1', 'left')).toBe('ok');
    const sheet = sheetOf(id);
    expect(sheet.pairs[0]?.headline).toMatchObject({ state: 'shown', answer: 'left' });
    expect(sheet.progress.headlines).toEqual({ answered: 0, left: 1, shown: 1 });
    expect(put(id, 'pair_note', 'p1', null, 'why')).toBe(
      'invalid: This first offer is left blank, and the rule asks for a note. Answer it or take it back first.',
    );
    expect(exported(id)).toMatchObject({
      products: [{ label: { headlineRight: null, note: 'why' } }],
    });
  });
});
