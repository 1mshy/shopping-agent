// The text extractor (S§5.7 text rung): one JSON value out of free text, fenced or bare, with
// prose around it; never evaluated; bounded in size and depth.
import { describe, expect, it } from 'vitest';
import { EXTRACT_LIMITS, extractJson } from '../../src/index.ts';

const value = (text: string) => {
  const out = extractJson(text);
  if (!out.ok) throw new Error(`no value: ${out.reason}`);
  return out.value;
};
const reason = (text: string) => {
  const out = extractJson(text);
  if (out.ok) throw new Error('expected no value');
  return out.reason;
};

describe('extractJson', () => {
  it('reads a bare object, a bare array and a bare scalar', () => {
    expect(value('{"a": 1}')).toEqual({ a: 1 });
    expect(value('  [1, 2]\n')).toEqual([1, 2]);
    expect(value('42')).toBe(42);
    expect(value('"x"')).toBe('x');
  });

  it('reads a fenced value, with or without a language tag', () => {
    expect(value('```json\n{"a": 1}\n```')).toEqual({ a: 1 });
    expect(value('```\n[{"a": 1}]\n```')).toEqual([{ a: 1 }]);
    expect(value('```JSON\n{"a": 1}```')).toEqual({ a: 1 });
  });

  it('reads the value with prose before and after', () => {
    expect(value('Here you go:\n{"a": 1}\nHope that helps.')).toEqual({ a: 1 });
    expect(value('Sure! ```json\n{"a": [1, {"b": 2}]}\n``` Anything else?')).toEqual({
      a: [1, { b: 2 }],
    });
  });

  it('prefers the fenced value to braces in the prose before it', () => {
    expect(value('Use {curly} braces:\n```json\n{"a": 1}\n```')).toEqual({ a: 1 });
  });

  it('skips braces in prose that are not JSON', () => {
    expect(value('I {think} this is it: {"a": 1}')).toEqual({ a: 1 });
    expect(value('See [1] and [the note]: ["x"]')).toEqual([1]);
  });

  it('takes the first of two complete values', () => {
    expect(value('{"a": 1} and also {"b": 2}')).toEqual({ a: 1 });
    expect(value('[1]\n[2]')).toEqual([1]);
  });

  it('is not fooled by braces and brackets inside strings', () => {
    expect(value('{"a": "}{][", "b": "{"}')).toEqual({ a: '}{][', b: '{' });
    expect(value('note: {"t": "a } b"} end')).toEqual({ t: 'a } b' });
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

  it('stays fast on a large input full of openers', () => {
    const started = Date.now();
    expect(reason('{'.repeat(EXTRACT_LIMITS.maxChars - 1))).not.toBe('too_large');
    expect(reason(`["${'x['.repeat(EXTRACT_LIMITS.maxChars / 2 - 2)}`)).not.toBe('too_large');
    expect(reason(`${'[" '.repeat(EXTRACT_LIMITS.maxChars / 3 - 1)}`)).not.toBe('too_large');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('never takes a value from inside a broken or too-deep one', () => {
    expect(reason('{"a": {"b": 1}, oops}')).toBe('not_found');
    expect(value('{"a": {"b": 1}, oops} then {"c": 2}')).toEqual({ c: 2 });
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
