// Bounded descriptions: every cut on a code-point boundary, and well-formed.
import { describe, expect, it } from 'vitest';
import { clip } from '../../src/structured/describe.ts';

describe('clip', () => {
  it('never cuts a surrogate pair', () => {
    for (let n = 290; n <= 302; n++) {
      const out = clip(`${'a'.repeat(n)}😀b${'c'.repeat(20)}`, 300);
      expect(out.isWellFormed()).toBe(true);
      expect(out.length).toBeLessThanOrEqual(300);
    }
  });

  it('leaves short text alone, and makes a lone surrogate in it well-formed', () => {
    expect(clip('abc', 300)).toBe('abc');
    expect(clip('a\uD83Db', 300).isWellFormed()).toBe(true);
  });
});
