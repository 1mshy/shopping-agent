// The text extractor (S§5.7 text rung): the one JSON value in free text, fenced or bare, with
// prose around it; never evaluated; bounded in size and depth. What it returns is what the model
// answered, or nothing: never a value from inside a broken one, never one of two that differ.
import { describe, expect, it } from 'vitest';
import { EXTRACT_LIMITS, extractJson } from '../../src/index.ts';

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
const FENCE = '```';

describe('extractJson', () => {
  it('reads a bare object, a bare array and a bare scalar', () => {
    expect(value('{"a": 1}')).toEqual({ a: 1 });
    expect(value('  [1, 2]\n')).toEqual([1, 2]);
    expect(value('42')).toBe(42);
    expect(value('"x"')).toBe('x');
    expect(value('\uFEFF{"a": 1}')).toEqual({ a: 1 });
  });

  it('reads a fenced value, with or without a language tag', () => {
    expect(value(`${FENCE}json\n{"a": 1}\n${FENCE}`)).toEqual({ a: 1 });
    expect(value(`${FENCE}\n[{"a": 1}]\n${FENCE}`)).toEqual([{ a: 1 }]);
    expect(value(`${FENCE}JSON\n{"a": 1}${FENCE}`)).toEqual({ a: 1 });
  });

  it('reads the value with prose before and after', () => {
    expect(value('Here you go:\n{"a": 1}\nHope that helps.')).toEqual({ a: 1 });
    expect(value(`Sure! ${FENCE}json\n{"a": [1, {"b": 2}]}\n${FENCE} Anything else?`)).toEqual({
      a: [1, { b: 2 }],
    });
  });

  it('passes over braces in the prose before a fenced value', () => {
    expect(value(`Use {curly} braces:\n${FENCE}json\n{"a": 1}\n${FENCE}`)).toEqual({ a: 1 });
  });

  it('skips braces in prose that are not JSON', () => {
    expect(value('I {think} this is it: {"a": 1}')).toEqual({ a: 1 });
    expect(value('See [the note]: ["x"]')).toEqual(['x']);
  });

  it('calls two values that differ ambiguous, never the first', () => {
    expect(reason('{"a": 1} and also {"b": 2}')).toBe('ambiguous');
    expect(reason('[1]\n[2]')).toBe('ambiguous');
    expect(reason('See [1] and [the note]: ["x"]')).toBe('ambiguous');
    expect(reason('Example from prompt: {"match":true}\nMy answer: {"match":false}')).toBe(
      'ambiguous',
    );
    expect(reason('{"a":1}\nWait, correction: {"a":2}')).toBe('ambiguous');
    expect(reason(`Draft {"a":1}\n${FENCE}json\n{"a":2}\n${FENCE}`)).toBe('ambiguous');
    expect(reason(`see ${FENCE}{"a":1}${FENCE} and {"a":2}`)).toBe('ambiguous');
  });

  it('reads values that are all alike as the one answer, whatever their key order', () => {
    expect(value('{"a": 1, "b": [2]}\nAgain: {"b": [2], "a": 1}')).toEqual({ a: 1, b: [2] });
    expect(value(`${FENCE}json\n[1]\n${FENCE}\nThat is [1].`)).toEqual([1]);
  });

  it('calls a text past the bound on places tried ambiguous, even when all alike', () => {
    const n = EXTRACT_LIMITS.maxCandidates;
    expect(value('{"a":1} '.repeat(n))).toEqual({ a: 1 });
    expect(reason('{"a":1} '.repeat(n + 1))).toBe('ambiguous');
    expect(reason(`${'[x] '.repeat(n)} {"a":1}`)).toBe('ambiguous');
  });

  it('is not fooled by braces and brackets inside strings', () => {
    expect(value('{"a": "}{][", "b": "{"}')).toEqual({ a: '}{][', b: '{' });
    expect(value('note: {"t": "a } b"} end')).toEqual({ t: 'a } b' });
    expect(value(`{"a":"${FENCE}"}`)).toEqual({ a: FENCE });
  });

  it('reads escaped quotes and backslashes', () => {
    expect(value(String.raw`{"a": "say \"hi\" }", "b": "c:\\"}`)).toEqual({
      a: 'say "hi" }',
      b: 'c:\\',
    });
  });

  it('never evaluates anything', () => {
    expect(reason('{"a": 1 + 2}')).toBe('not_found');
    expect(reason('{"a": new Date()}')).toBe('not_found');
    expect(reason('{"a":NaN} then nothing')).toBe('not_found');
    const v = value('{"__proto__": {"polluted": true}}') as Record<string, unknown>;
    expect(Object.hasOwn(v, '__proto__')).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('refuses nesting past the bound and accepts it at the bound', () => {
    const at = EXTRACT_LIMITS.maxDepth;
    expect(value(`${'['.repeat(at)}1${']'.repeat(at)}`)).toBeDefined();
    expect(reason(`${'['.repeat(at + 1)}1${']'.repeat(at + 1)}`)).toBe('too_deep');
    expect(reason(`text ${'{"a":'.repeat(at + 1)}1${'}'.repeat(at + 1)}`)).toBe('too_deep');
  });

  it('refuses a huge input without reading it', () => {
    const huge = `{"a": "${'x'.repeat(EXTRACT_LIMITS.maxChars)}"}`;
    expect(reason(huge)).toBe('too_large');
  });

  it('stays fast on large adversarial inputs', () => {
    const N = EXTRACT_LIMITS.maxChars;
    const near = `{"a":${'1'.repeat(4000)}x}`;
    const big = `x{"a":"${'b'.repeat(Math.floor(N / 70))}"]`;
    const inputs = [
      '{'.repeat(N - 1),
      `x${'{'.repeat(N - 1)}`,
      `x${'["'.repeat(N / 2 - 1)}`,
      `["${'x['.repeat(N / 2 - 2)}`,
      '[" '.repeat(Math.floor(N / 3) - 1),
      `x${near.repeat(Math.floor((N - 1) / near.length))}`,
      big.repeat(Math.floor(N / big.length)),
      `x${'['.repeat(N / 2 - 1)}${']'.repeat(N / 2 - 1)}`,
      `x${'['.repeat(N - 2)}`,
      `${FENCE}\n${'{'.repeat(N - 10)}\n${FENCE}`,
      `x{"${'a'.repeat(N - 3)}`,
      `x${'{"a":['.repeat(Math.floor(N / 7))}`,
      '{"a":1} x '.repeat(Math.floor(N / 10)),
      `[${'1,'.repeat(Math.floor(N / 2) - 2)}1]`,
    ];
    for (const [i, input] of inputs.entries()) {
      expect(input.length).toBeLessThanOrEqual(N);
      const started = performance.now();
      extractJson(input);
      expect({ i, fast: performance.now() - started < 250 }).toEqual({ i, fast: true });
    }
  });

  it('never takes a value from inside a broken or too-deep one', () => {
    expect(reason('{"a": {"b": 1}, oops}')).toBe('not_found');
    expect(value('{"a": {"b": 1}, oops} then {"c": 2}')).toEqual({ c: 2 });
  });

  it('never takes a value from inside an unclosed outer value: the search ends there', () => {
    expect(reason('{"match": false, "why": "colour differs", "alt": {"match": true}')).toBe(
      'not_found',
    );
    expect(reason('Answer: [{"id": "a"}, {"id": "b"}')).toBe('not_found');
    expect(value('{"a": 1} and then {"match": false, "alt": {"match": true}')).toEqual({ a: 1 });
  });

  it('never takes a value from inside a mis-closed outer value, and resumes after it', () => {
    expect(reason('{"match": false, "alt": {"match": true}]')).toBe('not_found');
    expect(reason('[{"match": true}}')).toBe('not_found');
    expect(value('{"a": {"b": 1}] then {"c": 2}')).toEqual({ c: 2 });
  });

  it('refuses an integer the parser cannot hold exactly', () => {
    expect(reason('{"id":12345678901234567890}')).toBe('inexact_number');
    expect(reason('9007199254740993')).toBe('inexact_number');
    expect(reason('Here: [1, -9007199254740993]')).toBe('inexact_number');
    expect(value('{"n": 9007199254740991, "m": -9007199254740991}')).toEqual({
      n: 9007199254740991,
      m: -9007199254740991,
    });
    expect(value('{"s": "12345678901234567890", "x": 1.5e300, "y": 0.1}')).toEqual({
      s: '12345678901234567890',
      x: 1.5e300,
      y: 0.1,
    });
  });

  it('finds nothing in invalid or unclosed JSON', () => {
    expect(reason('{"a": }')).toBe('not_found');
    expect(reason('{"a": 1')).toBe('not_found');
    expect(reason("{'a': 1}")).toBe('not_found');
    expect(reason('no json here')).toBe('not_found');
  });

  it('calls an empty reply empty', () => {
    expect(reason('')).toBe('empty');
    expect(reason(' \n\t ')).toBe('empty');
  });
});
