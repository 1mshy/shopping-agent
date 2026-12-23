import { describe, expect, it } from 'vitest';
import { type Check, check, checkLines, gateOf, verdictOf } from '../lib/checks.ts';

const made = (n: number, violations: string[] = []): Check => ({
  name: 'c',
  of: 'things',
  n,
  violations,
});

describe('a check', () => {
  it('passes only when something was looked at and nothing broke it', () => {
    expect(verdictOf(made(1))).toBe('pass');
    expect(verdictOf(made(0))).toBe('not_measured');
    expect(verdictOf(made(3, ['one']))).toBe('fail');
    expect(verdictOf(made(0, ['one']))).toBe('fail');
    // A clause that names its least n is not measured below it.
    expect(verdictOf({ ...made(9), needs: 10 })).toBe('not_measured');
    expect(verdictOf({ ...made(10), needs: 10 })).toBe('pass');
  });

  it('counts its items and names what broke', () => {
    const c = check('c', 'things', [
      { where: 'a', broke: null },
      { where: 'b', broke: 'is wrong' },
    ]);
    expect(c).toEqual({ name: 'c', of: 'things', n: 2, violations: ['b: is wrong'] });
    expect(checkLines([c])).toEqual(['  c: FAIL (n = 2 things)', '    - b: is wrong']);
    expect(checkLines([{ ...made(0), note: 'why' }])).toEqual([
      '  c: not measured (n = 0 things) [why]',
    ]);
  });
});

describe('a gate', () => {
  it('fails on one failure, and never passes with a clause not measured or none at all', () => {
    expect(gateOf([made(1), made(2)])).toBe('pass');
    expect(gateOf([made(1), made(0)])).toBe('not_measured');
    expect(gateOf([made(0), made(1, ['x'])])).toBe('fail');
    expect(gateOf([])).toBe('not_measured');
  });
});
