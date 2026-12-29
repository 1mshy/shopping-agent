import { describe, expect, it } from 'vitest';
import { toShow } from './look.ts';

describe('what the window is moved to when another question is up', () => {
  const phone = 844;

  it('is the question when its answers are below the edge, or it is above the window', () => {
    expect(toShow({ top: 700, bottom: 1_500 }, phone, false)).toBe('question');
    expect(toShow({ top: -200, bottom: 500 }, phone, false)).toBe('question');
  });

  it('is the product when it is another one: it is read before its first question', () => {
    expect(toShow({ top: 700, bottom: 1_500 }, phone, true)).toBe('product');
  });

  it('is nothing when the whole question is in sight already', () => {
    expect(toShow({ top: 100, bottom: 800 }, phone, false)).toBe(null);
    expect(toShow({ top: 0, bottom: phone }, phone, true)).toBe(null);
  });
});
