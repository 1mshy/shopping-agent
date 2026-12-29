// A sign of a shop's text that cannot be seen is drawn as its code, and every other stays as it is.
import { describe, expect, it } from 'vitest';
import { marked } from './marked.ts';
import { w } from './words.ts';

const code = (n: number) => `[U+${n.toString(16).toUpperCase().padStart(4, '0')}]`;
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

describe('a sign that cannot be seen', () => {
  const unseen: Readonly<Record<string, readonly number[]>> = {
    'a control': [
      ...range(0x00, 0x08),
      0x0b,
      0x0c,
      0x0d,
      ...range(0x0e, 0x1f),
      ...range(0x7f, 0x9f),
    ],
    'of a direction': [0x061c, 0x200e, 0x200f, ...range(0x202a, 0x202e), ...range(0x2066, 0x2069)],
    'the end of a line or a paragraph': [0x2028, 0x2029],
    'of no width': [0x00ad, 0x200b, 0x2060, 0xfeff],
    'a tag': [0xe0001, ...range(0xe0020, 0xe007f)],
  };
  for (const [what, codes] of Object.entries(unseen)) {
    it(`is shown by its code: ${what}`, () => {
      for (const n of codes) {
        expect(marked(`$1${String.fromCodePoint(n)}5.00`)).toBe(`$1${code(n)}5.00`);
      }
    });
  }

  it('is shown by its code whichever it is, but for those the page and its papers name', () => {
    const unseen = /[\p{Cc}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u;
    const left = range(0, 0x10ffff).filter((n) => {
      const sign = String.fromCodePoint(n);
      return unseen.test(sign) && marked(sign) === sign;
    });
    // A tab, a line’s end, the two joiners, and what chooses a variant of the sign before it.
    expect(left).toEqual([0x09, 0x0a, 0x200c, 0x200d, ...range(0xfe00, 0xfe0f)]);
    expect(w.readFrom.pieces(2)).toContain('but for one that joins or varies the sign beside it');
  });

  it('is shown each time it stands there', () => {
    expect(marked('\u202e1\u202e\u202c')).toBe('[U+202E]1[U+202E][U+202C]');
  });
});

describe('any other sign', () => {
  it('stays: a tab, a line, a letter of any script, a price in any currency', () => {
    for (const text of [
      '\t"price": "15\u00a0999,00\u00a0\u20ac"\n',
      '\u202f1\u2009299',
      '價格 ¥22,880 (税込)',
      'שקל 1,299 ₪ السعر',
      '<script>alert(1)</script> &amp; &#x202e;',
    ]) {
      expect(marked(text)).toBe(text);
    }
  });

  it('stays where it joins or changes the one beside it', () => {
    for (const text of ['👨\u200d👩\u200d👧', 'می\u200cخواهم', '❤\ufe0f', 'e\u0301']) {
      expect(marked(text)).toBe(text);
    }
  });

  it('is one line’s end where the shop ends its lines with two', () => {
    expect(marked('a\r\nb\r\n')).toBe('a\nb\n');
    expect(marked('a\rb')).toBe('a[U+000D]b');
  });
});
