// The text extractor (S§5.7): a reply's text is read by three rules and nothing else (whole; one
// fence with bracket-free prose around it; bracket-free prose around one value). Anything else is a
// miss. No candidate is ever taken from inside or beside another, and nothing is "first".
import { describe, expect, it } from 'vitest';
import { EXTRACT_LIMITS, extractJson } from '../../src/index.ts';
import { cpuMs } from '../thread-cpu.ts';

const value = (text: string) => {
  const out = extractJson(text);
  if (!out.ok) throw new Error(`no value: ${out.reason}`);
  return out.value;
};
const reason = (text: string) => {
  const out = extractJson(text);
  if (out.ok) throw new Error(`expected no value, got ${JSON.stringify(out.value)}`);
  return out.reason;
};
const F = '```';

describe('extractJson, the three rules', () => {
  it('rule 1: the whole text is one JSON value', () => {
    expect(value('{"a": 1}')).toEqual({ a: 1 });
    expect(value('  [1, 2]\n')).toEqual([1, 2]);
    expect(value('42')).toBe(42);
    expect(value('"x"')).toBe('x');
    expect(value('true')).toBe(true);
    expect(value('﻿{"match": true}')).toEqual({ match: true });
    expect(value(`{"a":"${F}"}`)).toEqual({ a: F });
  });

  it('rule 2: one fence, its content one value, no bracket outside it', () => {
    expect(value(`${F}json\n{"a": 1}\n${F}`)).toEqual({ a: 1 });
    expect(value(`${F}\n[{"a": 1}]\n${F}`)).toEqual([{ a: 1 }]);
    expect(value(`Sure! Here it is:\n${F}json\n{"a": [1, {"b": 2}]}\n${F}`)).toEqual({
      a: [1, { b: 2 }],
    });
    expect(value(`  ${F}JSON\n{"a": "${F}"}\n  ${F}  `)).toEqual({ a: F });
  });

  it('rule 3: bracket-free prose, then one value ending the text', () => {
    expect(value('Here you go:\n{"a": 1}')).toEqual({ a: 1 });
    expect(value('He said "wait. {"match": true}')).toEqual({ match: true });
    expect(value('The answer: [1, {"b": "]"}]')).toEqual([1, { b: ']' }]);
  });

  it('a closing fence on the content line is no fence line: a miss', () => {
    expect(reason(`${F}JSON\n{"a": 1}${F}`)).toBe('ambiguous');
    expect(reason(`Sure ${F}json\n{"a": 1}\n${F}`)).toBe('ambiguous');
  });

  it('anything else is a miss: not_json without a bracket, otherwise ambiguous', () => {
    expect(reason('The answer is true')).toBe('not_json');
    expect(reason('no json here')).toBe('not_json');
    expect(reason('{"a": }')).toBe('ambiguous');
    expect(reason('{"a": 1')).toBe('ambiguous');
    expect(reason("{'a': 1}")).toBe('ambiguous');
    expect(reason('{"a": "x\ny"}')).toBe('ambiguous');
    expect(reason('{"a": 1} and then [')).toBe('ambiguous');
    expect(reason('a ] b {"a": 1}')).toBe('ambiguous');
  });

  it('two fences, an unclosed fence, or a bracket outside the fence is a miss', () => {
    expect(reason(`${F}json\n{"a": 1}\n${F}\n${F}json\n{"a": 1}\n${F}`)).toBe('ambiguous');
    expect(reason(`${F}json\n{"a": 1}`)).toBe('ambiguous');
    expect(reason(`See [1].\n${F}json\n{"a": 1}\n${F}`)).toBe('ambiguous');
    expect(reason(`${F}json\n{"a": 1}\n${F}\nAlso }`)).toBe('ambiguous');
  });

  it('a value nested past the depth bound is too_deep, never skipped', () => {
    const at = EXTRACT_LIMITS.maxDepth;
    expect(value(`${'['.repeat(at)}1${']'.repeat(at)}`)).toBeDefined();
    expect(reason(`${'['.repeat(at + 1)}1${']'.repeat(at + 1)}`)).toBe('too_deep');
    expect(reason(`text ${'{"a":'.repeat(at + 1)}1${'}'.repeat(at + 1)}`)).toBe('too_deep');
  });

  it('refuses a huge input without reading it, and an empty one is empty', () => {
    expect(reason(`{"a": "${'x'.repeat(EXTRACT_LIMITS.maxChars)}"}`)).toBe('too_large');
    expect(reason('')).toBe('empty');
    expect(reason(' \n\t ')).toBe('empty');
  });

  it('never evaluates anything', () => {
    expect(reason('{"a": 1 + 2}')).toBe('ambiguous');
    const v = value('{"__proto__": {"polluted": true}}') as Record<string, unknown>;
    expect(Object.hasOwn(v, '__proto__')).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('an object giving a key twice is not one answer', () => {
    expect(reason('{"match": true, "match": false}')).toBe('duplicate_key');
    expect(reason('{"items":[{"id":"a"}],"items":[{"id":"b"}]}')).toBe('duplicate_key');
    expect(value('{"a": {"k": 1}, "b": {"k": 2}}')).toEqual({ a: { k: 1 }, b: { k: 2 } });
    expect(value('[{"k": 1}, {"k": 2}]')).toEqual([{ k: 1 }, { k: 2 }]);
  });
});

describe('rule C: numbers with more than 15 significant digits are invalid', () => {
  it('in every form', () => {
    for (const n of [
      '9007199254740992',
      '9007199254740991',
      '9007199254740993.0',
      '9007199254740993e0',
      '19.990000000000000000000000000001',
      '12345678901234567890',
      '-1234567890123456',
      '1.234567890123456e5',
    ]) {
      expect({ n, r: reason(`{"n": ${n}}`) }).toEqual({ n, r: 'inexact_number' });
    }
    expect(reason('1e400')).toBe('inexact_number');
  });

  it('15 or fewer significant digits, zeros at either end not counted', () => {
    expect(value('{"n": 999999999999999}')).toEqual({ n: 999999999999999 });
    expect(value('{"n": 19.990000000000000}')).toEqual({ n: 19.99 });
    expect(value('{"n": 0.000000000000000000123}')).toEqual({ n: 1.23e-19 });
    expect(value('{"n": 1.5e-300}')).toEqual({ n: 1.5e-300 });
    // A-2: an integer beyond 2^53 - 1 is invalid however it is written (was read as 1.5e300).
    expect(reason('{"n": 1.5e300}')).toBe('inexact_number');
    expect(Object.is((value('{"n": -0}') as { n: number }).n, -0)).toBe(true);
  });

  it('digits inside strings and keys are not numbers', () => {
    expect(value('{"n": "9007199254740993"}')).toEqual({ n: '9007199254740993' });
    expect(value('{"9007199254740993": 1}')).toEqual({ '9007199254740993': 1 });
  });
});

describe('the reviewer reproductions (round 2), each a miss or the one value', () => {
  const ambiguous: [string, string][] = [
    ['echo then unclosed', 'Format: {"match": false}\nMy answer: {"match": true, "reason": "fits"'],
    ['echo then trailing comma', 'Format: {"match": false}\nMy answer: {"match": true,}'],
    ['echo then python', 'Format: {"match": false}\nMy answer: {\'match\': True}'],
    ['echo then misclosed', 'Format: {"match": false}\nMy answer: {"match": true]'],
    ['echo then comment', 'Format: {"match": false}\nAnswer:\n{"match": true // fits\n}'],
    ['echo then NaN', 'e.g. {"match": false, "score": 0}\nAnswer: {"match": true, "score": NaN}'],
    ['echo then valid', 'Format: {"match": false}\nMy answer: {"match": true}'],
    ['stray { prose', 'Use {curly braces. Answer: {"match": false}'],
    ['stray [ note', 'a [note: {"match": true}'],
    ['listing title [', 'The listing "USB-C cable [2m" is the product.\n{"match": true}'],
    ['quoted brace', 'He wrote "{" then {"match": true}'],
    ['citation [1]', `Per the listing [1], it fits.\n${F}json\n{"match": true}\n${F}`],
    ['inline {} then fenced', `Not an empty object {} but:\n${F}json\n{"match": true}\n${F}`],
    ['inline [] then fenced', `Not [] but:\n${F}json\n{"match": true}\n${F}`],
    ['quoted id fragment', `You asked for {"id": …}:\n${F}json\n{"match": true}\n${F}`],
    ['md link + placeholder', 'See [the docs](http://x) and {placeholder}.\n{"match": true}'],
    ['confidence after', '{"match": true}\n{"confidence": 0.9}'],
    ['draft then final', 'Draft: {"match": false}\nFinal: {"match": true}'],
    ['other lang fence', `${F}js\nif (a) { b(); \n${F}\n{"match": true}`],
    ['other lang fence unbalanced', `${F}js\nfunction f() {\n${F}\n{"match": true}`],
    ['1 vs 1.0', '{"n": 1} {"n": 1.0}'],
    ['think tag', '<think>maybe {"match": false}</think>\n{"match": true}'],
    ['real newline in string', '{"a": "x\ny"}'],
    ['deep 65 then other', `${'['.repeat(65)}${']'.repeat(65)} {"match": false}`],
    ['inline fence', `see ${F}{"a":1}${F} and {"a":2}`],
    [
      'misaligned quote',
      'The listing "Cable [2m" matches; reason below.\n{"match": false, "reason": "seller lists ] [true] as tags"}',
    ],
  ];
  for (const [label, text] of ambiguous) {
    it(`${label}: ambiguous`, () => expect(reason(text)).toBe('ambiguous'));
  }

  it('the rest', () => {
    expect(value('He said "wait. {"match": true}')).toEqual({ match: true });
    expect(reason('The answer is true')).toBe('not_json');
    expect(value('"yes"')).toBe('yes');
    expect(reason(`${'['.repeat(65)}${']'.repeat(65)}`)).toBe('too_deep');
  });
});

describe('extractJson, time', () => {
  // Counted in this thread's processor time, which a busy machine does not add to. Eight times the
  // text costs eight times the work when it is read in linear time (4 to 8.3 times was measured, on a
  // quiet machine and on a starved one) and 64 times when the cost is quadratic: 24 is between them.
  // Under a millisecond the clock's own grain counts, so a small text is never taken for less.
  const GROWTH = 8;
  const ROOM = 3;
  const GRAIN_MS = 1;
  /** And no input costs more than this in all; at most 8 ms was measured, 18 on a starved machine. */
  const MOST_MS = 250;

  it('stays fast on large adversarial inputs', () => {
    const N = EXTRACT_LIMITS.maxChars;
    const inputs: readonly ((n: number) => string)[] = [
      (n) => '{'.repeat(n - 1),
      (n) => `x${'{'.repeat(n - 1)}`,
      (n) => `x${'["'.repeat(n / 2 - 1)}`,
      (n) => '[" '.repeat(Math.floor(n / 3) - 1),
      (n) => `x${'['.repeat(n / 2 - 1)}${']'.repeat(n / 2 - 1)}`,
      (n) => `${F}\n${'{'.repeat(n - 10)}\n${F}`,
      (n) => `x{"${'a'.repeat(n - 3)}`,
      (n) => `x${'{"a":['.repeat(Math.floor(n / 7))}`,
      (n) => '{"a":1} x '.repeat(Math.floor(n / 10)),
      (n) => `[${'1,'.repeat(Math.floor(n / 2) - 2)}1]`,
      (n) => `${'{'.repeat(64)}${'x'.repeat(Math.floor(n * 0.77))}`,
      (n) => '[{"a":1}'.repeat(Math.floor(n / 8)),
      (n) => `{"a":"${'\\"'.repeat(Math.floor(n * 0.39))}`,
      (n) => `${'\n```\n'.repeat(Math.floor(n / 5))}`,
    ];
    for (const [i, make] of inputs.entries()) {
      const [small, large] = [make(N / GROWTH), make(N)];
      expect(large.length).toBeLessThanOrEqual(N);
      const before = cpuMs(() => extractJson(small));
      const cost = cpuMs(() => extractJson(large));
      expect(cost, `input ${i}: ${before} ms for an eighth of it`).toBeLessThan(
        ROOM * GROWTH * Math.max(before, GRAIN_MS),
      );
      expect(cost, `input ${i}`).toBeLessThan(MOST_MS);
    }
  }, 60_000);
});
