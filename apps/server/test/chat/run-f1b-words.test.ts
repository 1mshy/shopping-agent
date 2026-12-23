// P2-8b2a-f1b: messages that show nothing (L3), and fixed sentences true of every case they are shown
// for (L7).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SENTENCES } from '../../src/chat/sentences.ts';
import { asks, says, Talk, wordsOf } from './run-harness.ts';

let t: Talk;
let id: number;
beforeEach(async () => {
  t = new Talk();
  id = await t.open();
});
afterEach(() => t.dispose());

describe('L3: a message with no visible character', () => {
  /** The 38 the review tried, less U+2800: see the last test. */
  const BLANK = [
    ...[9, 10, 11, 12, 13, 32, 0x85, 0xa0, 0x1680, 0x2000, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f],
    ...[0x3000, 0xfeff, 0x200b, 0x200c, 0x200d, 0x2060, 0xad, 0x34f, 0x115f, 0x1160, 0x3164],
    ...[0xffa0, 0x180e, 1, 0x1b, 0x1c, 0x1f, 0x7f, 0x301, 0x202e, 0xfe0f, 0xe0020],
  ].map((cp) => String.fromCodePoint(cp));
  const post = async (text: string) =>
    (await t.request('POST', `/${id}/messages`, { text })).status;

  it('is refused, alone, repeated and mixed: nothing stored, nothing sent', async () => {
    expect(BLANK).toHaveLength(37);
    for (const c of [...BLANK, BLANK.join(''), ` ${BLANK.join(' ')}\n`]) {
      for (const text of [c, c.repeat(2), c.repeat(50)]) {
        expect(await post(text), JSON.stringify(text.slice(0, 40))).toBe(400);
      }
    }
    const res = await t.request('POST', `/${id}/messages`, { text: '\u200B' });
    expect(await res.json()).toMatchObject({ error: { code: 'invalid' } });
    expect(t.texts(id)).toEqual([]);
    expect(t.requests).toEqual([]);
    expect(t.runRows()).toEqual([]);
  });

  it('is told from one with a single visible character, which is stored as typed', async () => {
    const shown = ['a\u200B', '\u200Ba', '?', '-', '.', "'", '{', '5', 'e', 'n', 'é', 'e\u0301'];
    for (const text of [...shown, '。', '하', '👍\uFE0F', '👨\u200D👩', '\u200B\n…']) {
      t.steps.push(says('Hi.'));
      expect(await post(text), JSON.stringify(text)).toBe(201);
      await t.settle();
      expect(t.texts(id).at(-2)).toBe(text);
    }
    // Words that hold what the check asks with, and the longest message there is.
    for (const text of ['nine', 'ni ne', '\u200B'.repeat(7_999).concat('x')]) {
      t.steps.push(says('Hi.'));
      expect(await post(text)).toBe(201);
      await t.settle();
    }
  });

  it('the blank Braille cell is refused like the others: nothing stored, nothing sent', async () => {
    for (const text of ['\u2800', '\u2800'.repeat(50), ' \u2800\n']) {
      expect(await post(text), JSON.stringify(text)).toBe(400);
    }
    expect(t.texts(id)).toEqual([]);
    expect(t.requests).toEqual([]);
    expect(t.runRows()).toEqual([]);
  });
});

describe('L7: what is said of a reply that was left out', () => {
  it('against a price: not that a figure could not be checked', async () => {
    const listing = await t.found({ sticker: 9_500 });
    const look = asks([['get_listing', { listing_id: listing }]]);
    for (const text of [`-{price:${listing}}`, `It costs {price:${listing}}K.`]) {
      const view = await t.ask(id, 'price?', look, says(text));
      expect(wordsOf(view), text).toBe(SENTENCES.price_touched);
      expect(t.runRows().at(-1)).toMatchObject({ detail: { reply_left_out: 'price_touched' } });
    }
    expect(SENTENCES.price_touched).not.toMatch(/could not be checked|figure/);
  });

  it('for one watch named 65 times: how often, not how many things', async () => {
    const watch = t.watches.create(1, { input: 'Widget' }).watch.id;
    const list = asks([['list_watches', {}]]);
    const view = await t.ask(id, 'hm', list, says(`{watch:${watch}}`.repeat(65)));
    expect(wordsOf(view)).toBe(SENTENCES.too_many);
    expect(SENTENCES.too_many).toContain('more often');
    expect(SENTENCES.too_many).not.toContain('things');
  });

  it('a lone sign or word is not called a figure, only something that may be one', async () => {
    for (const text of ['The prices are in $.', 'The oven is a four.', '{listing:999}']) {
      expect(wordsOf(await t.ask(id, 'hm', says(text))), text).toBe(SENTENCES.figures);
    }
    expect(SENTENCES.figures).toContain('may be a figure or a reference');
  });
});
