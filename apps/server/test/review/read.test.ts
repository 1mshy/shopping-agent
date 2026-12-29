// What a price was read from, on its way from the file to the sheet: the fields named here and no
// other, and nothing that the page could not draw.
import { describe, expect, it } from 'vitest';
import { canTake, readView } from '../../src/review/read.ts';

const kept = {
  file: 'pages/example-p001.ca.1.json.gz',
  reproduced: true,
  variant: null,
  priceFrom: 'shown',
  answers: [{ place: 2, url: 'https://a.example/p', status: 200, cartCurrency: null }],
  excerpts: [{ answer: 0, kind: 'source', text: '"price":"10.00"' }],
  inVisibleText: true,
};

describe('what a price was read from', () => {
  it('goes out without a field this app does not name, at every level of it', () => {
    const more = { group: 'exact', inPriceSample: true };
    const read = {
      ...{ ...kept, ...more, kept: true },
      answers: kept.answers.map((a) => ({ ...a, ...more, at: 'then', contentType: 'text/html' })),
      excerpts: kept.excerpts.map((e) => ({ ...e, ...more })),
    };
    expect(readView(read)).toEqual({ state: 'kept', ...kept });
    expect(readView({ kept: false, why: 'lost', ...more })).toEqual({
      state: 'not_kept',
      why: 'lost',
    });
    expect(readView({ kept: true, ...more })).toEqual({ state: 'unreadable' });
    // One like that is not taken any more: this is of a file that is stored already.
    expect(canTake(read)).toBe(false);
  });

  it('is shown only when every piece is of an answer that is there', () => {
    const at = (answer: number) => ({
      ...{ ...kept, kept: true },
      answers: kept.answers.map((a) => ({
        ...a,
        at: '2026-12-01T10:00:00.000Z',
        contentType: null,
      })),
      excerpts: [...kept.excerpts, { answer, kind: 'source', text: 'x' }],
    });
    expect([0, 1, 2, -1].map((n) => canTake(at(n)))).toEqual([true, false, false, false]);
    expect([0, 1].map((n) => readView(at(n)).state)).toEqual(['kept', 'unreadable']);
  });
});
