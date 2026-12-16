// P2-H2, PR 77's low 1: a bracket group starting with a digit (`[2m]`) is decided by a JSON-number
// expression, with no thrown JSON.parse. The decision is the old one exactly: a differential test
// against the function as it was, on the named groups and 100,000 random ones.
import { describe, expect, it } from 'vitest';
import { inertGroup } from '../../src/structured/extract.ts';

/** Rule R as it stood before P2-H2: a group that starts like a number is parsed to decide. */
const NUMBER_START = /^[ \t]*-?[0-9]/;
function parses(group: string): boolean {
  try {
    JSON.parse(group);
    return true;
  } catch {
    return false;
  }
}
const before = (inner: string): boolean =>
  /\p{L}/u.test(inner) &&
  !/^(?:true|false|null|none|nan)$/i.test(inner.trim()) &&
  !(NUMBER_START.test(inner) && parses(`[${inner}]`));

/** mulberry32: a small seeded generator. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NAMED = [
  '1e5',
  '2m',
  '01',
  '-0',
  '1.',
  '.5',
  '1e',
  '1e+',
  '1E-5',
  '-1.5e10',
  ' 1e5 ',
  '\t1e5',
  '1e5x',
  '0e0',
  '00e1',
  '-e5',
  '1.e5',
  '1.5E+3',
  'e5',
  'E',
  '1 e5',
  '1e5 m',
  'true',
  ' TRUE ',
  'null',
  'nan',
  'none',
  'x',
  '2 m',
  '10m',
  ' 1e5',
  '1e5 ',
  'Ⅰe5',
  '١e5',
];

describe('rule R: a bracket group that may be a JSON number', () => {
  it('the named groups decide as before', () => {
    for (const inner of NAMED) expect(inertGroup(inner), JSON.stringify(inner)).toBe(before(inner));
    expect(inertGroup('1e5')).toBe(false);
    expect(inertGroup('2m')).toBe(true);
  });

  it('100,000 random groups decide as before', () => {
    const next = rng(20261216);
    const alphabet = '0123456789eE+-.  \tmxk';
    const rare = [' ', 'é', 'Ⅰ', 'a', 'Z'];
    let differ = 0;
    for (let n = 0; n < 100_000; n++) {
      const length = 1 + Math.floor(next() ** 2 * 40);
      let inner = '';
      for (let i = 0; i < length; i++) {
        inner +=
          next() < 0.03
            ? (rare[Math.floor(next() * rare.length)] as string)
            : alphabet[Math.floor(next() * alphabet.length)];
      }
      if (inertGroup(inner) !== before(inner)) {
        differ += 1;
        expect.soft(inertGroup(inner), JSON.stringify(inner)).toBe(before(inner));
      }
    }
    expect(differ).toBe(0);
  });
});
