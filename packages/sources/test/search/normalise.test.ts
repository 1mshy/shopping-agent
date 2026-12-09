// The cache key of a query (S§5.3 "24 h cache per normalised query") and the market it is asked
// under.
import { describe, expect, it } from 'vitest';
import { MAX_QUERY_CHARS, normaliseMarket, normaliseQuery } from '../../src/index.ts';

describe('normaliseQuery', () => {
  it('folds case, collapses whitespace and trims', () => {
    expect(normaliseQuery('  Bambu Lab   P1S\tCombo \n')).toBe('bambu lab p1s combo');
    expect(normaliseQuery('SONY WH-1000XM5')).toBe(normaliseQuery('sony wh-1000xm5'));
  });

  it('applies Unicode compatibility composition (NFKC)', () => {
    // Full-width letters and digits, a ligature, and a decomposed é all meet their plain form.
    expect(normaliseQuery('ＲＴＸ　４０９０')).toBe('rtx 4090');
    expect(normaliseQuery('ﬁlament')).toBe('filament');
    expect(normaliseQuery('café')).toBe('café');
    expect(normaliseQuery('café')).toBe('café');
  });

  it('turns control and invisible format characters into spaces', () => {
    expect(normaliseQuery('pi\u00005​8gb')).toBe('pi 5 8gb');
    expect(normaliseQuery('a b c')).toBe('a b c');
  });

  it('is idempotent', () => {
    for (const q of ['İstanbul Kebab', 'ＲＴＸ　４０９０', 'Straße  Rad', 'ǅemal', 'ﬃ']) {
      const once = normaliseQuery(q);
      expect(once).not.toBeNull();
      expect(normaliseQuery(once as string)).toBe(once);
    }
  });

  it('is idempotent for every code point of the Basic Multilingual Plane', () => {
    const unstable: string[] = [];
    for (let cp = 0x20; cp < 0x10000; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const once = normaliseQuery(`a${String.fromCodePoint(cp)}b`);
      if (once !== null && normaliseQuery(once) !== once) unstable.push(cp.toString(16));
    }
    expect(unstable).toEqual([]);
  });

  it('refuses an empty query and one longer than the limit', () => {
    expect(normaliseQuery('')).toBeNull();
    expect(normaliseQuery(' \t​ ')).toBeNull();
    expect(normaliseQuery('a'.repeat(MAX_QUERY_CHARS))).toHaveLength(MAX_QUERY_CHARS);
    expect(normaliseQuery('a'.repeat(MAX_QUERY_CHARS + 1))).toBeNull();
    // Counted in code points, as SQLite's length() counts the stored key.
    expect(normaliseQuery('😀'.repeat(MAX_QUERY_CHARS))).not.toBeNull();
    expect(normaliseQuery(42 as unknown as string)).toBeNull();
  });
});

describe('normaliseMarket', () => {
  it('keeps an upper-case country and a canonical BCP 47 language', () => {
    expect(normaliseMarket({ country: 'CA', language: 'fr-ca' })).toEqual({
      country: 'CA',
      language: 'fr-CA',
    });
    expect(normaliseMarket({ country: 'GB', language: 'en' })).toEqual({
      country: 'GB',
      language: 'en',
    });
  });

  it('refuses a country that is not two upper-case letters and a malformed language', () => {
    expect(normaliseMarket({ country: 'ca', language: 'en' })).toBeNull();
    expect(normaliseMarket({ country: 'CAN', language: 'en' })).toBeNull();
    expect(normaliseMarket({ country: 'CA', language: 'und' })).toBeNull();
    expect(normaliseMarket({ country: 'CA', language: 'not a tag' })).toBeNull();
    expect(normaliseMarket({ country: 'CA', language: 'x'.repeat(40) })).toBeNull();
  });
});
